import { runBatch } from "../src/batch.js";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { selectContext } from "../src/retrieval.js";
import { loadConfig } from "../src/config.js";
import { loadScenario, runScenario, searchWorkspace } from "../src/run.js";
import { runCheck, testDigest } from "../src/verification.js";
import { validateCheckCommand } from "../src/policy/guard.js";
import { atomicWriteJson, readJson } from "../src/util/fsx.js";
import { createWorktree, ensureMirror, git, removeWorktree } from "../src/workspace/manager.js";

const { values } = parseArgs({
    options: { only:{type:"string"}, fresh:{type:"boolean"}, control:{type:"boolean"}, "baseline-only":{type:"boolean"}, verify: { type: "boolean" }, concurrency: { type: "string", default: "3" } }
});
const concurrency = Number(values.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new Error("--concurrency must be an integer from 1 through 4.");
}
const config = loadConfig();
config.baselineOnly = !!values["baseline-only"] || !!values.control;
if (config.baselineOnly && values.verify) throw new Error("Choose baseline-only or verify.");
const runChecks = values.verify || config.baselineOnly;
if (values.verify && config.llm.mode !== "live") {
    throw new Error("--verify requires LLM_MODE=live.");
}
const dataset = JSON.parse(fs.readFileSync(path.join(config.root, values.fresh ? "benchmarks/eslint-fresh.json" : "benchmarks/eslint-holdout.json"), "utf8"));
const subset = values.only?.split(",");
const tickets = subset ? dataset.filter(t=>subset.includes(String(t.pr))) : dataset;
if (!tickets.length || (subset && subset.length!==tickets.length)) throw new Error("Use unique PR numbers from the selected dataset.");
fs.mkdirSync(config.varRoot, { recursive: true });
const batch = fs.mkdtempSync(path.join(config.varRoot, "holdout-"));
const batchName = path.basename(batch);
const workspace = { ...config.workspace, root: path.join(batch, "workspaces") };
const benchConfig = {
    ...config, root: batch, workspace, varRoot: batch, runsRoot: path.join(batch, "runs"), tmpRoot: path.join(batch, "tmp")
};
if (runChecks) {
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

function rank(paths, expected) {
    const index = paths.indexOf(expected);
    return index === -1 ? null : index + 1;
}

// Positive control only. The model path never sees the upstream implementation.
function referenceControl(ticket, id, run) {
    if (!values.control || run.outcome!=="reproduced" || run.attempts || run.pr) {
        throw new Error("Reference checks require a successful baseline-only run.");
    }
    const cwd = run.paths.workspace;
    const {scenario} = loadScenario(benchConfig,id);
    if (git(cwd,["status","--porcelain"]).stdout ||
        git(cwd,["diff","--name-only",ticket.base,ticket.fix,"--","lib"]).stdout.trim()!==ticket.target ||
        testDigest(cwd,scenario)!==run.test_digest) {
        throw new Error("Control requires identical tests and exactly one upstream source change.");
    }
    const checks = [];
    try {
        git(cwd,["restore","--source="+ticket.fix,"--worktree","--",ticket.target]);
        for (const check of scenario.checks) {
            validateCheckCommand({...check,cwd,workspaceRoot:cwd});
            const r = runCheck(benchConfig,check,cwd);
            checks.push({name:check.name,exit_code:r.code,timed_out:r.timedOut,stdout:r.stdout.slice(-600),stderr:r.stderr.slice(-600)});
        }
        if (testDigest(cwd,scenario)!==run.test_digest) throw new Error("Control test inputs changed.");
    } finally {
        git(cwd,["restore","--source="+ticket.base,"--worktree","--",ticket.target]);
    }
    if (git(cwd,["status","--porcelain"]).stdout) throw new Error("Control workspace is dirty.");
    const control = {fix:ticket.fix,test_digest:run.test_digest,checks,
        passed:checks.length===2 && checks.every(c=>c.exit_code===0 && !c.timed_out)};
    atomicWriteJson(path.join(run.paths.checks,"upstream-control.json"),control);
    return control;
}

function retrievalMetrics({lexical,sie,alternatives}, target) {
    return {
        context_ranks:Object.fromEntries(Object.entries(alternatives).map(([strategy,paths]) =>
            [strategy,paths ? rank(paths,target) : null])),
        candidates: lexical.results.length,
        raw_rank: rank(lexical.rawPaths, target),
        lexical_rank: rank(lexical.results.map(item => item.path), target),
        lexical_ms: lexical.durationMs,
        sie_rank: sie.status === "ok" ? rank(sie.after, target) : null,
        sie_status: sie.status,
        sie_ms: sie.durationMs ?? null
    };
}

async function measure(ticket) {
    assertNeutralDescription(ticket);
    const id = `case-holdout-${ticket.pr}`;
    const info = {pr:ticket.pr,base:ticket.base,target:ticket.target};
    const mirror = ensureMirror(config,ticket.base);
    if (git(mirror, ["cat-file", "-t", ticket.base + ":" + ticket.target]).stdout.trim() !== "blob") {
        throw new Error(`Target file for #${ticket.pr} was not present at the pinned base.`);
    }
    if (runChecks) {
        installScenario(ticket, id);
        const run = await runScenario(benchConfig, id);
        const baseline = readJson(path.join(run.paths.checks, "baseline.json"), []);
        const verification = {
            run_id: run.run_id, provider_failure:run.provider_failure, outcome: run.outcome, attempts: run.attempts, sie_status: run.sie.status,
            elapsed_ms: run.elapsed_ms, draft: run.pr?.state ?? null, reason: run.blocked_reason,
            context_hit:run.candidates.some(c=>c.path===ticket.target),
            plan_hit:run.planned_files?.includes(ticket.target) ?? null,
            attempts_detail:run.history,
            failure_stage:["verified","reproduced"].includes(run.outcome) ? null : run.stage,
            baseline_reproduced: baseline.some(c=>c.expected==="fail") && baseline.every(check => check.status === "verified")
        };
        // Count exactly the retrieval seen by the planner. A second request can
        // change the ordering or fall back independently of the actual run.
        const artifact = readJson(path.join(run.paths.artifacts,"retrieval.json"),null);
        if (!artifact) return {...info,verification,error:run.blocked_reason ?? "Missing retrieval evidence"};
        if (artifact.base_sha!==ticket.base ||
            JSON.stringify(artifact.selected.map(c=>c.path))!==JSON.stringify(run.candidates.map(c=>c.path))) {
            throw new Error("Retrieval evidence does not match the run.");
        }
        const control = values.control ? referenceControl(ticket,id,run) : undefined;
        return {...info,...retrievalMetrics(artifact,ticket.target),verification,control};
    }
    const branch = `jai/${batchName}-retrieve-${ticket.pr}`;
    const {worktree} = createWorktree({
        config: benchConfig, baseSha: ticket.base, branch, destination: path.join(workspace.root, `retrieve-${ticket.pr}`)
    });
    try {
        const {lexical,reranked} = await searchWorkspace(benchConfig,worktree,ticket.description);
        const {alternatives} = selectContext({lexical,reranked},config.workspace,config.strategy);
        return {...info,...retrievalMetrics({lexical,sie:reranked,alternatives},ticket.target),verification:null};
    } finally {
        removeWorktree(benchConfig, worktree);
        git(config.repo.mirror_path, ["branch", "-D", branch]);
    }
}

function hitAt5(results, field) {
    return results.filter(row => row[field] !== null && row[field] <= 5).length;
}

function mrr(results, field) {
    return results.length ? results.reduce((sum, row) => sum + (row[field] ? 1 / row[field] : 0), 0) / results.length : null;
}

console.error("Evidence: " + batchName);
const {results,halt} = await runBatch(tickets,concurrency,measure,(row,progress)=>{
    console.error(`#${row.pr} lexical=${row.lexical_rank ?? "-"} SIE=${row.sie_rank ?? "-"} verify=${row.verification?.outcome ?? "skipped"} ${row.error ?? ""}`);
    atomicWriteJson(path.join(batch,"progress.json"),progress);
});
const providerErrors = results.filter(row=>row.verification?.provider_failure).length;
const incomplete = providerErrors > 0 || results.some(row=>row.skipped || row.error || (runChecks && !row.verification?.baseline_reproduced));
if (incomplete) process.exitCode = 1;
const measured = results.filter(row => row.lexical_rank !== undefined);
const reranked = measured.filter(row => row.sie_status === "ok");
const verified = results.filter(row => row.verification?.outcome === "verified");
const summary = {
    runner:config.checks.runner, model:values.verify ? config.llm.model : null,
    dataset:values.fresh ? "fresh" : "holdout", subset:subset ?? null, strategy:config.strategy, baseline_only:config.baselineOnly,
    context_hit_at_12:Object.fromEntries(["lexical","sie","hybrid"].map(strategy=>{
        const paired=strategy==="lexical"?measured:reranked;
        return [strategy, {hits:paired.filter(row=>row.context_ranks[strategy]!=null).length,n:paired.length}];
    })),
    paired_lexical_hit_at_5:hitAt5(reranked,"lexical_rank"),
    selected_in_plan:results.filter(row=>row.verification?.plan_hit).length,
    benchmark_size: tickets.length, provider_errors:providerErrors, halted_by:halt,
    skipped:results.filter(row=>row.skipped).length,
    raw_hit_at_5:hitAt5(measured,"raw_rank"),
    lexical_cases: measured.length, lexical_hit_at_5: hitAt5(measured, "lexical_rank"), lexical_mrr: mrr(measured, "lexical_rank"),
    sie_cases: reranked.length, sie_hit_at_5: hitAt5(reranked, "sie_rank"), sie_mrr: mrr(reranked, "sie_rank"),
    live_verification: Boolean(values.verify),
    baselines_reproduced: results.filter(row => row.verification?.baseline_reproduced).length,
    patches_verified: verified.length,
    reference_controls_passed:values.control ? results.filter(row=>row.control?.passed).length : null,
    verified_fraction:values.verify ? verified.length/tickets.length : null,
    reached_half:values.verify && !incomplete && !subset ? verified.length*2>=tickets.length : null
};
atomicWriteJson(path.join(batch,"results.json"),{summary,results});
if (values.control && summary.reference_controls_passed!==tickets.length) process.exitCode = 1;
console.log(JSON.stringify({ summary, results }, null, 2));
if (config.sie.enabled && config.strategy!=="lexical" && reranked.length !== tickets.length) process.exitCode = 1;
