import fs from "node:fs";
import path from "node:path";
import { ensureMirror, git } from "../src/workspace/manager.js";

export function installScenario({config,batch,batchName,dataset}, ticket, id) {
    const mirror = ensureMirror(config, ticket.fix);
    if (git(mirror, ["rev-parse", `${ticket.fix}^`]).stdout.trim() !== ticket.base) {
        throw new Error(`Incorrect base for #${ticket.pr}.`);
    }
    const directory = path.join(batch, "scenarios", id);
    fs.mkdirSync(directory, { recursive: true });
    const write = (filename, value) => fs.writeFileSync(path.join(directory, filename), value);
    const example = dataset.indexOf(ticket) + 1;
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
            ".jai/test-source.cjs": "test-source.cjs",
            ".jai/expected-error.json": "expected-error.json"
        },
        checks: [
            { name: "historical-regression", cmd: "node", args: [".jai/holdout-regression.cjs"], expect_before: "fail", expect_after: "pass" },
            { name: "original-rule-suite", cmd: "node_modules/.bin/mocha", args: [ticket.test, "--reporter", "dot"], expect_before: "pass", expect_after: "pass" }
        ]
    }));
    fs.copyFileSync(path.join(config.root, "scripts/holdout-regression.cjs"), path.join(directory, "holdout-regression.cjs"));
    write("test-path.txt", ticket.test);
    write("expected-error.json", JSON.stringify(ticket.expected_error ?? null));
    write("test-source.cjs", git(mirror, ["show", `${ticket.fix}:${ticket.test}`]).stdout);
}
