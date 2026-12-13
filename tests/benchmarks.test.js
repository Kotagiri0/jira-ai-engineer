import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BenchmarkStore, exportDraft, normalizeReport } from "../src/fleet/benchmarks.js";
import { digest } from "../src/fleet/state.js";

const base = "b".repeat(40);
const result = {
    instance: "sympy__sympy-20590", sha: digest("patch"), base, outcome: "resolved",
    infra: false, ambiguous: false, FAIL_TO_PASS: [1, 1], PASS_TO_PASS: [2, 2]
};
const report = {
    id: "jai-0123456789abcdef", harness: "5.0.2", dataset: "lite", kind: "gold", model: "gold",
    created: "2026-01-01T00:00:00.000Z", rows: [result]
};

test("benchmark history retains 20 unique runs across restarts without raw predictions", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-bench-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new BenchmarkStore(dir);
    for (let i = 0; i < 20; i++) store.add({ ...report, id: "jai-" + String(i).padStart(16, "0") });
    store.add({ ...report, token: "secret", rows: [{ ...result, model_patch: "private" }] });
    store.add(report);
    assert.throws(() => store.add({ ...report, created: "2026-01-02" }), { status: 409 });
    const reopened = new BenchmarkStore(dir);
    assert.equal(reopened.reports.length, 20);
    assert.deepEqual(reopened.reports[0], report);
    assert.equal(reopened.reports.at(-1).id, "jai-0000000000000001");
});

test("imports separate reference controls, model predictions and custom tasks", () => {
    const error = { instance: result.instance, base, sha: result.sha, outcome: "error", infra: true, ambiguous: false };
    const predictions = { ...report, kind: "predictions", model: "model", rows: [error] };
    assert.deepEqual(normalizeReport(predictions), predictions);
    for (const change of [
        { dataset: "fleet-eslint" }, { kind: "predictions" }, { model: "other" },
        { rows: [] }, { rows: [result, result] }, { rows: [null] },
        { rows: [{ ...result, instance: "jai__case-a" }] }, { rows: [{ ...result, infra: true }] },
        { rows: [{ ...result, FAIL_TO_PASS: [0, 0] }] }, { rows: [{ ...result, PASS_TO_PASS: [2, 3] }] },
        { rows: [{ ...result, outcome: "empty" }] }, { rows: [{ ...result, sha: "bad" }] }
    ]) assert.throws(() => normalizeReport({ ...report, ...change }), { status: 400 });
});

test("export only verified ESLint drafts with intact patch bytes and worker metadata", () => {
    const job = {
        status: "verified", sourceRepository: "eslint/eslint", scenarioId: "case-21436-eqeqeq-typeof-autofix",
        demo: true, model: "unused-model", ticket: { description: "private" },
        result: { patch: "patch", summary: { runId: "run-1", baseSha: base, patchDigest: result.sha } }
    };
    const draft = exportDraft(job);
    assert.deepEqual(draft, {
        run_id: "run-1", scenario_id: job.scenarioId, base_sha: base, mode: "fixture",
        source_repository: job.sourceRepository, outcome: "verified", patch: { digest: result.sha },
        llm: { model: "fixture" }, model_patch: "patch"
    });
    const custom = { ...report, dataset: "fleet-eslint", kind: "fixture", model: "fixture",
        rows: [{ ...result, instance: "jai__" + job.scenarioId, sourceRun: draft.run_id }] };
    assert.deepEqual(normalizeReport(custom), custom);
    assert.equal(exportDraft({ ...job, demo: false }).mode, "live");
    for (const change of [
        { status: "failed" }, { sourceRepository: "other/repo" }, { result: {} },
        { result: { ...job.result, patch: "changed" } }
    ]) assert.throws(() => exportDraft({ ...job, ...change }), { status: 409 });
});
