import path from "node:path";
import { loadTicket } from "./jira/ticket.js";
import { readFileLimited } from "./util/fsx.js";
import { PolicyError } from "./policy/guard.js";

// Profiles are operator-owned data. No command, test path or Git remote comes from a ticket.
export function compileProfile(profile, ticket) {
    const { base_sha, rule, cases, project } = profile;
    if (!project || project !== ticket.project || !/^[0-9a-f]{40}$/.test(base_sha)
        || !/^[a-z][a-z0-9-]+$/.test(rule) || !Array.isArray(cases) || cases.length > 32) {
        throw new PolicyError("Invalid ESLint profile or project mismatch.", "PROFILE_DENIED");
    }
    // AC numbers alone cannot establish that these examples cover this ticket.
    const normalize = value => String(value).trim().replace(/\s+/g," ");
    const approved = profile.acceptance_criteria;
    if (!Array.isArray(approved) || approved.length !== ticket.acceptance_criteria.length ||
        approved.some((text,i)=>normalize(text)!==normalize(ticket.acceptance_criteria[i]))) return null;
    const ids = ticket.acceptance_criteria.map((_, i) => "AC" + (i + 1));
    for (const c of cases) {
        if (!ids.includes(c.criterion) || !["regression","adjacent"].includes(c.kind)
            || typeof c.code !== "string" || !c.code.trim() || c.code.length > 16000
            || !Number.isInteger(c.reports) || c.reports < 0
            || (c.options !== undefined && !Array.isArray(c.options))
            || (c.output !== undefined && typeof c.output !== "string")) {
            throw new PolicyError("Invalid profile test case.", "PROFILE_DENIED");
        }
    }
    if (ids.some(id => !cases.some(c => c.criterion === id))
        || !["regression","adjacent"].every(kind => cases.some(c => c.kind === kind))) return null;
    return {
        repo: { base_sha }, branch_prefix: "jai/input",
        search_query: [ticket.title, ticket.description, ...ticket.acceptance_criteria].join("\n"),
        harness_files: {
            ".jai/eslint-harness.mjs": "_shared/eslint-harness.mjs",
            ".jai/profile.mjs": "_shared/profile.mjs"
        },
        checks: [...cases.map((c,i) => ({
            name: c.criterion + "-" + (i+1), criterion: c.criterion, kind: c.kind,
            cmd: "node", args: [".jai/profile.mjs", String(i)],
            expect_before: c.kind === "regression" ? "fail" : "pass", expect_after: "pass"
        })), { name: "upstream-rule-tests", cmd: "node_modules/.bin/mocha",
            args: ["tests/lib/rules/" + rule + ".js","--reporter","dot"], expect_before:"pass", expect_after:"pass" }],
        examples: { rule, cases }
    };
}

export async function ticketSource(config, { ticketFile, jiraKey, profile }) {
    const {ticket} = await loadTicket({ ticketFile, jiraKey, env: config.env });
    const root = path.join(config.root, "scenarios");
    return { ticket, root, adapter: jiraKey ? "jira" : "json", directory:root,
        prepare() {
            if (!profile || !ticket.project) return null;
            if (!/^[a-z0-9-]{1,60}$/.test(profile)) throw new PolicyError("Invalid profile ID.", "PROFILE_DENIED");
            const data = JSON.parse(readFileLimited(path.join(config.root, "profiles", profile + ".json"), 131072));
            return compileProfile(data,ticket);
        }
    };
}
