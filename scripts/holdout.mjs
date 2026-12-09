import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { runScenario, searchWorkspace } from "../src/run.js";
import { readJson } from "../src/util/fsx.js";
import { createWorktree, ensureMirror, git, removeWorktree } from "../src/workspace/manager.js";

const { values } = parseArgs({
    options: { verify: { type: "boolean" }, concurrency: { type: "string", default: "3" } }
});
const concurrency = Number(values.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new Error("--concurrency must be an integer from 1 through 4.");
}
const config = loadConfig();
if (values.verify && config.llm.mode !== "live") {
    throw new Error("--verify requires LLM_MODE=live.");
}
const tickets = JSON.parse(fs.readFileSync(path.join(config.root, "benchmarks/eslint-holdout.json"), "utf8"));
fs.mkdirSync(config.varRoot, { recursive: true });
const batch = fs.mkdtempSync(path.join(config.varRoot, "holdout-"));
const batchName = path.basename(batch);
const workspace = { ...config.workspace, root: path.join(batch, "workspaces") };
const benchConfig = {
    ...config, root: batch, workspace, varRoot: batch, runsRoot: path.join(batch, "runs"), tmpRoot: path.join(batch, "tmp")
};
if (values.verify) {
    fs.mkdirSync(path.join(config.root, ".work"), { recursive: true });
    fs.symlinkSync(path.join(config.root, ".work"), path.join(batch, ".work"), "dir");
}

function assertNeutralDescription(ticket) {
    const description = ticket.description.toLowerCase();
    const namedFiles = [ticket.target, ticket.test].map(file => path.basename(file, ".js").toLowerCase());
    if (namedFiles.some(name => description.includes(name))) {
        throw new Error(`The query for #${ticket.pr} contains a known rule or target name.`);
    }
}

function installScenario(ticket, id) {
    const mirror = ensureMirror(config, ticket.fix);
    if (git(mirror, ["rev-parse", `${ticket.fix}^`]).stdout.trim() !== ticket.base) {
        throw new Error(`Incorrect base for #${ticket.pr}.`);
    }
    const directory = path.join(batch, "scenarios", id);
    fs.mkdirSync(directory, { recursive: true });
    const write = (filename, value) => fs.writeFileSync(path.join(directory, filename), value);
    const example = tickets.indexOf(ticket) + 1;
    write("ticket.json", JSON.stringify({
        key: `HOLDOUT-${example}`, title: "ESLint behavior regression",
        description: ticket.description, acceptance_criteria: [ticket.description], project: "ESLint",
        source_url: `https://example.test/holdout/${example}`
    }));
    write("scenario.json", JSON.stringify({
        ticket_file: "ticket.json", repo: { base_sha: ticket.base }, branch_prefix: `jai/${batchName}-${ticket.pr}`,
        search_query: ticket.description,
        harness_files: {
            ".jai/holdout-regression.cjs": "holdout-regression.cjs",
            ".jai/test-path.txt": "test-path.txt",
            ".jai/test-source.cjs": "test-source.cjs"
        },
        checks: [
            { name: "historical-regression", cmd: "node", args: [".jai/holdout-regression.cjs"], expect_before: "fail", expect_after: "pass" },
            { name: "original-rule-suite", cmd: "node_modules/.bin/mocha", args: [ticket.test, "--reporter", "dot"], expect_before: "pass", expect_after: "pass" }
        ]
    }));
    fs.copyFileSync(path.join(config.root, "scripts/holdout-regression.cjs"), path.join(directory, "holdout-regression.cjs"));
    write("test-path.txt", ticket.test);
    write("test-source.cjs", git(mirror, ["show", `${ticket.fix}:${ticket.test}`]).stdout);
}

function rank(paths, expected) {
    const index = paths.indexOf(expected);
    return index === -1 ? null : index + 1;
}

async function measure(ticket) {
    assertNeutralDescription(ticket);
    const id = `case-holdout-${ticket.pr}`;
    const branch = `jai/${batchName}-retrieve-${ticket.pr}`;
    const { worktree } = createWorktree({
        config: benchConfig, baseSha: ticket.base, branch, destination: path.join(workspace.root, `retrieve-${ticket.pr}`)
    });
    let retrieval;
    try {
        if (git(worktree, ["cat-file", "-t", `HEAD:${ticket.target}`]).stdout.trim() !== "blob") {
            throw new Error(`Target file for #${ticket.pr} was not present at the pinned base.`);
        }
        const { lexical, reranked } = await searchWorkspace(benchConfig, worktree, ticket.description);
        retrieval = {
            candidates: lexical.results.length,
            lexical_rank: rank(lexical.results.map(item => item.path), ticket.target),
            lexical_ms: lexical.durationMs,
            sie_rank: reranked.status === "ok" ? rank(reranked.after, ticket.target) : null,
            sie_status: reranked.status,
            sie_ms: reranked.durationMs ?? null
        };
    } finally {
        removeWorktree(benchConfig, worktree);
        git(config.repo.mirror_path, ["branch", "-D", branch]);
    }
    let verification = null;
    if (values.verify) {
        installScenario(ticket, id);
        const run = await runScenario(benchConfig, id);
        const baseline = readJson(path.join(run.paths.checks, "baseline.json"), []);
        verification = {
            run_id: run.run_id, outcome: run.outcome, attempts: run.attempts, sie_status: run.sie.status,
            elapsed_ms: run.elapsed_ms, draft: run.pr?.state ?? null, reason: run.blocked_reason,
            baseline_reproduced: baseline.length > 0 && baseline.every(check => check.status === "verified")
        };
    }
    return { pr: ticket.pr, base: ticket.base, target: ticket.target, ...retrieval, verification };
}

function hitAt5(results, field) {
    return results.filter(row => row[field] !== null && row[field] <= 5).length;
}

function mrr(results, field) {
    return results.length ? results.reduce((sum, row) => sum + (row[field] ? 1 / row[field] : 0), 0) / results.length : null;
}

let next = 0;
const results = new Array(tickets.length);
const workers = Array.from({ length: Math.min(concurrency, tickets.length) }, async () => {
    while (next < tickets.length) {
        const index = next++;
        const ticket = tickets[index];
        try {
            results[index] = await measure(ticket);
            const row = results[index];
            console.error(`#${ticket.pr} lexical=${row.lexical_rank ?? "-"} SIE=${row.sie_rank ?? "-"} verify=${row.verification?.outcome ?? "skipped"}`);
        } catch (error) {
            results[index] = { pr: ticket.pr, base: ticket.base, target: ticket.target, error: error.message };
            console.error(`#${ticket.pr}: ${error.message}`);
        }
    }
});
await Promise.all(workers);
const measured = results.filter(row => row.lexical_rank !== undefined);
const reranked = measured.filter(row => row.sie_status === "ok");
const verified = results.filter(row => row.verification?.outcome === "verified");
const summary = {
    benchmark_size: tickets.length,
    lexical_cases: measured.length, lexical_hit_at_5: hitAt5(measured, "lexical_rank"), lexical_mrr: mrr(measured, "lexical_rank"),
    sie_cases: reranked.length, sie_hit_at_5: hitAt5(reranked, "sie_rank"), sie_mrr: mrr(reranked, "sie_rank"),
    live_verification: Boolean(values.verify),
    baselines_reproduced: results.filter(row => row.verification?.baseline_reproduced).length,
    patches_verified: verified.length
};
console.log(JSON.stringify({ summary, results }, null, 2));
if (results.some(row => row.error) || (config.sie.enabled && reranked.length !== tickets.length)) process.exitCode = 1;
