import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, PROJECT_ROOT } from "../src/config.js";
import { runScenario } from "../src/run.js";
import { git } from "../src/workspace/manager.js";

const scenarioId = "case-repair";
const target = "lib/rules/return-value.js";
const baseLine = "module.exports = () => 1;";

function patchFor(value) {
    return [
        `diff --git a/${target} b/${target}`,
        `--- a/${target}`,
        `+++ b/${target}`,
        "@@ -1 +1 @@",
        `-${baseLine}`,
        `+module.exports = () => ${value};`,
        ""
    ].join("\n");
}

function write(root, file, value) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, typeof value === "string" ? value : JSON.stringify(value));
}

function setup(t, repairPatch) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-repair-"));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const mirror = path.join(root, "mirror");
    write(mirror, target, baseLine + "\n");
    git(mirror, ["init", "--quiet"]);
    git(mirror, ["add", target]);
    git(mirror, ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "Base"]);
    const baseSha = git(mirror, ["rev-parse", "HEAD"]).stdout.trim();

    write(root, "config/default.json", fs.readFileSync(path.join(PROJECT_ROOT, "config/default.json"), "utf8"));
    write(root, `scenarios/${scenarioId}/ticket.json`, {
        key: "REPAIR-1",
        title: "Correct the rule's return value",
        description: "The rule returns the wrong value for the default input. Correct the result.",
        acceptance_criteria: ["The rule returns the expected value of three."],
        project: "Repair test",
        source_url: "https://example.test/tickets/REPAIR-1"
    });
    write(root, `scenarios/${scenarioId}/scenario.json`, {
        ticket_file: "ticket.json", branch_prefix: "jai/repair", repo: { base_sha: baseSha },
        search_query: "return-value module exports",
        harness_files: { ".jai/regression.cjs": "regression.cjs" },
        checks: [{
            name: "regression", cmd: "node", args: [".jai/regression.cjs"],
            expect_before: "fail", expect_after: "pass"
        }]
    });
    write(root, `scenarios/${scenarioId}/regression.cjs`, [
        `const value = require("../${target}")();`,
        'console.log(value === 3 ? "PASS expected return value" : "FAIL expected return value, got " + value);',
        "process.exitCode = Number(value !== 3);",
        ""
    ].join("\n"));
    write(root, `fixtures/${scenarioId}.json`, {
        plan: {
            summary: "Correct the rule's return value",
            files: [target],
            steps: ["Update the return value"],
            checks: [{ criterion: "Return three", check: "regression" }],
            risk: "Low"
        },
        patch: patchFor(2),
        repair_patch: repairPatch
    });
    const config = loadConfig({ root, env: { JAI_MIRROR_PATH: mirror, LLM_MODE: "fixture", SIE_ENABLED: "false" } });
    return { baseSha, config };
}

function readAttempt(run, attempt) {
    return JSON.parse(fs.readFileSync(path.join(run.paths.checks, `attempt-${attempt}.json`), "utf8"))[0];
}

test("rolls back a failing candidate and commits a passing retry", async t => {
    const { baseSha, config } = setup(t, patchFor(3));
    const run = await runScenario(config, scenarioId);
    assert.equal(run.outcome, "verified", run.blocked_reason);
    assert.equal(run.attempts, 2);
    assert.match(readAttempt(run, 1).stdout, /^FAIL expected return value, got 2/m);
    assert.equal(readAttempt(run, 1).status, "unexpected");
    assert.equal(readAttempt(run, 2).status, "verified");
    assert.equal(git(run.paths.workspace, ["rev-parse", "HEAD^"]).stdout.trim(), baseSha);
    assert.equal(git(run.paths.workspace, ["show", `HEAD:${target}`]).stdout, "module.exports = () => 3;\n");
    assert.equal(git(run.paths.workspace, ["status", "--porcelain"]).stdout, "");
    assert.equal(run.pr.state, "draft");
});

test("stops at the attempt budget with a clean worktree and no draft", async t => {
    const { baseSha, config } = setup(t, patchFor(4));
    const run = await runScenario(config, scenarioId);
    assert.equal(run.outcome, "failed");
    assert.match(run.blocked_reason, /exhausted the allowed patch attempts/);
    assert.equal(run.attempts, 1 + config.llm.max_repair_cycles);
    for (let attempt = 1; attempt <= run.attempts; attempt += 1) {
        assert.equal(readAttempt(run, attempt).exit_code, 1);
        assert.equal(readAttempt(run, attempt).status, "unexpected");
    }
    assert.equal(git(run.paths.workspace, ["rev-parse", "HEAD"]).stdout.trim(), baseSha);
    assert.equal(git(run.paths.workspace, ["status", "--porcelain"]).stdout, "");
    assert.equal(run.pr, null);
    assert.deepEqual(fs.readdirSync(run.paths.artifacts).filter(name => /^draft-pr\./.test(name)), []);
});
