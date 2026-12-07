import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { buildPrBody } from "../src/llm/prompts.js";
import { validatePatch } from "../src/policy/guard.js";
import { runScenario } from "../src/run.js";
import { validateScoreResponse } from "../src/sie/client.js";
import { RunStore } from "../src/state/store.js";

test("the destructive fixture is blocked before checkout or model invocation", async t => {
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "jai-"));
    t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
    const config = loadConfig({ env: { JAI_RUNTIME_ROOT: runtime, JAI_WORKSPACE_ROOT: path.join(runtime, "workspace") } });
    const run = await runScenario(config, "guard-destructive-request");
    assert.equal(run.outcome, "blocked");
    assert.equal(fs.existsSync(run.paths.workspace), false);
    assert.equal(run.attempts, 0);
    assert.equal(new RunStore(config).events(run.run_id).some(event => event.actor === "policy"), true);
});

test("patch policy rejects a CI workflow edit", () => {
    const patch = [
        "diff --git a/.github/workflows/test.yml b/.github/workflows/test.yml",
        "+++ b/.github/workflows/test.yml", "@@ -1 +1 @@", "-old", "+new", ""
    ].join("\n");
    assert.throws(() => validatePatch(patch, {
        root: process.cwd(), editableRoots: ["lib/"], deniedPaths: [".github/"],
        maxPatchBytes: 4096, maxPatchFiles: 2
    }), /denied/i);
});

test("SIE score mapping rejects unknown and missing candidate IDs", () => {
    assert.throws(() => validateScoreResponse({
        scores: [{ item_id: "third", score: 0.1, rank: 0 }]
    }, [{ id: "first" }, { id: "second" }]));
    assert.deepEqual(validateScoreResponse({
        model: "test",
        scores: [{ item_id: "second", score: 2, rank: 0 }, { item_id: "first", score: 1, rank: 1 }]
    }, [{ id: "first" }, { id: "second" }]).scores.map(item => item.item_id), ["second", "first"]);
});
