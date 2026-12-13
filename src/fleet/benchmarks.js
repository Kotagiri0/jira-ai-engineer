import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "../util/fsx.js";
import { digest } from "./state.js";
import { requireThat } from "./service.js";

// Imported summaries are informational. Never accept commands, credentials or job state from them.
const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
const groups = ["FAIL_TO_PASS", "PASS_TO_PASS"];

export function normalizeReport(input) {
    const { id, harness, kind, dataset, model, created, rows } = input;
    const lite = dataset === "lite";
    requireThat(valid(id, /^jai-[a-f0-9]{16}$/) && harness === "5.0.2"
        && valid(model, /^[^\x00-\x1f]{1,160}$/) && typeof created === "string" && Number.isFinite(Date.parse(created))
        && (lite ? (kind === "gold" && model === "gold") || (kind === "predictions" && model.toLowerCase() !== "gold")
            : dataset === "fleet-eslint" && ["fixture", "live"].includes(kind))
        && Array.isArray(rows) && rows.length >= 1 && rows.length <= (lite ? 300 : 1), "Choose a Fleet SWE-bench fleet.json report.");
    const seen = new Set();
    const results = rows.map(row => {
        const { instance, sha, base, outcome, infra, ambiguous, sourceRun } = row ?? {};
        requireThat(typeof instance === "string" && instance.length <= 160 && !seen.has(instance)
            && (lite ? /^[\w.-]+__[\w.-]+-\d+$/ : /^jai__case-[a-z0-9-]+$/).test(instance)
            && valid(sha, /^[a-f0-9]{64}$/) && valid(base, /^[a-f0-9]{40}$/)
            && ["resolved", "unresolved", "empty", "error"].includes(outcome)
            && typeof infra === "boolean" && typeof ambiguous === "boolean" && !(infra && ambiguous)
            && (!(infra || ambiguous) || ["error", "unresolved"].includes(outcome)), "Invalid or duplicate benchmark instance.");
        seen.add(instance);
        const item = { instance, sha, base, outcome, infra, ambiguous };
        if (!lite) {
            requireThat(valid(sourceRun, /^[\w-]{1,120}$/), "Missing source run.");
            item.sourceRun = sourceRun;
        }
        for (const group of groups) {
            const counts = row[group];
            if (counts === undefined && outcome !== "resolved") continue;
            requireThat(Array.isArray(counts) && counts.length === 2 && counts.every(Number.isSafeInteger)
                && counts[0] >= 0 && counts[1] >= counts[0] && counts[1] <= 1e6
                && !["empty", "error"].includes(outcome)
                && (outcome !== "resolved" || (counts[0] === counts[1] && (group !== "FAIL_TO_PASS" || counts[1] > 0))),
            "Invalid test counts.");
            item[group] = counts;
        }
        return item;
    });
    return { id, harness, kind, dataset, model, created: new Date(created).toISOString(), rows: results };
}

export function exportDraft(job) {
    const { patch, summary } = job?.result ?? {};
    requireThat(job?.status === "verified" && job.sourceRepository === "eslint/eslint" &&
        valid(job.scenarioId, /^case-[a-z0-9-]+$/) && valid(summary?.runId, /^[\w-]{1,120}$/)
        && valid(summary.baseSha, /^[a-f0-9]{40}$/) && patch && Buffer.byteLength(patch) <= 65536
        && summary.patchDigest === digest(patch),
    "A full verified ESLint patch and matching worker digest are required.", 409);
    return {
        run_id: summary.runId, scenario_id: job.scenarioId, base_sha: summary.baseSha, mode: job.demo ? "fixture" : "live",
        source_repository: job.sourceRepository, outcome: "verified", patch: { digest: summary.patchDigest },
        llm: { model: job.demo ? "fixture" : job.model ?? "live" }, model_patch: patch
    };
}

export class BenchmarkStore {
    constructor(root) {
        this.file = path.join(root, "fleet", "benchmarks.json");
        this.reports = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")).map(normalizeReport) : [];
    }

    add(input) {
        const report = normalizeReport(input);
        const previous = this.reports.find(item => item.id === report.id);
        if (previous) {
            requireThat(JSON.stringify(previous) === JSON.stringify(report), "Conflicting benchmark run ID.", 409);
            return { id: report.id };
        }
        const reports = [report, ...this.reports].slice(0, 20);
        atomicWriteFile(this.file, JSON.stringify(reports) + "\n", { mode: 0o600 });
        this.reports = reports;
        return { id: report.id };
    }
}
