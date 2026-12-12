import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { OpenAICompatibleProvider } from "../src/llm/provider.js";
import { buildPlanMessages } from "../src/llm/prompts.js";
import { validatePatch } from "../src/policy/guard.js";
import { runScenario } from "../src/run.js";
import { validateScoreResponse } from "../src/sie/client.js";
import { RunStore } from "../src/state/store.js";
import { commitChanges, git, stageChanges } from "../src/workspace/manager.js";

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

test("the draft commit rejects a content change in a verified file", t => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "jai-tree-"));
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    const file = path.join(worktree, "rule.js");
    git(worktree, ["init", "--quiet"]);
    fs.writeFileSync(file, "export default 1;\n");
    git(worktree, ["add", "rule.js"]);
    git(worktree, ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "Base"]);
    const baseSha = git(worktree, ["rev-parse", "HEAD"]).stdout.trim();
    const expectedFiles = ["rule.js"];
    const tested = "export default 2;\n";
    fs.writeFileSync(file, tested);
    const verifiedTree = stageChanges(worktree, baseSha, expectedFiles);
    const proof = { baseSha, expectedFiles, verifiedTree };

    fs.writeFileSync(file, "export default 3;\n");
    assert.throws(() => commitChanges(worktree, "Draft fix", proof), { code: "STAGED_MISMATCH" });
    assert.equal(git(worktree, ["rev-parse", "HEAD"]).stdout.trim(), baseSha);

    fs.writeFileSync(file, tested);
    const { sha } = commitChanges(worktree, "Draft fix", proof);
    assert.equal(git(worktree, ["rev-parse", `${sha}^{tree}`]).stdout.trim(), verifiedTree);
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

test("Sol retries malformed plan JSON using a strict schema", async t => {
    const plan = {
        summary: "Fix the autofix",
        files: ["lib/rules/eqeqeq.js"],
        steps: ["Update the check"],
        checks: [{ criterion: "Autofix preserves behavior", check: "regression" }],
        risk: "Low"
    };
    const requests = [];
    t.mock.method(globalThis, "fetch", async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const content = requests.length === 1 ? '{"summary":' : JSON.stringify(plan);
        return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    });
    const provider = new OpenAICompatibleProvider({
        api_key: "test",
        base_url: "https://routerai.ru/api/v1",
        model: "openai/gpt-6.2-sol"
    });
    const input = buildPlanMessages({ ticket: {}, candidates: [], snippets: [], tools: [], maxFiles: 5 });

    const { _meta, ...result } = await provider.plan(input);

    assert.deepEqual(result, plan);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].response_format.type, "json_object");
    const { strict, schema } = requests[1].response_format.json_schema;
    assert.equal(strict, true);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    assert.equal(schema.properties.checks.items.additionalProperties, false);
    assert.equal(_meta.schema, true);
});

test("provider errors in successful HTTP envelopes retain the upstream status", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
        error: { code: 400, message: "Invalid schema" }
    }));
    const provider = new OpenAICompatibleProvider({
        api_key: "test",
        base_url: "https://routerai.ru/api/v1",
        model: "openai/gpt-6.2-sol"
    });

    await assert.rejects(provider.chat([], null, "maintenance_plan"), { kind: "provider_error", status: 400 });
    assert.equal(fetch.mock.callCount(), 1);
});
