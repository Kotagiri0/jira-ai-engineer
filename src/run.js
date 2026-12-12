import fs from "node:fs";
import path from "node:path";
import { loadTicketFixture, ticketSummary, validateTicket } from "./jira/ticket.js";
import { buildPatchMessages, buildPlanMessages, buildPrBody } from "./llm/prompts.js";
import { createLlmProvider, LlmError } from "./llm/provider.js";
import { assertTicketAllowed, PolicyError, validateCheckCommand, validatePatch } from "./policy/guard.js";
import { rerankCandidates, SieClient } from "./sie/client.js";
import { RunStore } from "./state/store.js";
import { editablePath, selectContext } from "./retrieval.js";
import { ticketSource } from "./input.js";
import { runCheck, testDigest, evaluate, checkedPlan, planChecks, readContext } from "./verification.js";
import { readJson, sha256 } from "./util/fsx.js";
import { redact } from "./util/secrets.js";
import { LexicalIndex } from "./workspace/indexer.js";
import {
    applyPatch, collectDiff, commitChanges, createWorktree, ensureDependencies,
    git, installHarnessFiles, patchFromEdits, stageChanges
} from "./workspace/manager.js";

export function loadScenario(config, id) {
    if (!/^(case|guard)-[a-z0-9-]+$/.test(id ?? "")) throw new Error("Provide a known scenario ID.");
    const root = path.join(config.root, "scenarios");
    const directory = path.join(root, id);
    const scenario = readJson(path.join(directory, "scenario.json"));
    const ticket = loadTicketFixture(path.join(directory, scenario.ticket_file));
    return { scenario, root, directory, ticket };
}

export function listScenarios(config) {
    return fs.readdirSync(path.join(config.root, "scenarios")).filter(name => /^(case|guard)-/.test(name)).sort();
}

export async function searchWorkspace(config, worktree, query) {
    const index = new LexicalIndex({ worktree, maxFileBytes: config.workspace.max_file_read_bytes });
    const stats = index.build();
    const lexical = index.search(query, config.sie.max_candidates, file=>editablePath(file,config.workspace));
    const reranked = config.sie.enabled && config.strategy !== "lexical"
        ? await rerankCandidates({ client: new SieClient(config.sie), query, candidates: lexical.results, fallback: config.sie.fallback })
        : { status: "disabled", candidates: lexical.results, before: lexical.results.map(item => item.path) };
    return { stats, lexical, reranked };
}

function checkResults(config, scenario, worktree, phase) {
    return scenario.checks.flatMap(check => {
        const expected = phase === "before" ? check.expect_before : check.expect_after;
        if (!expected) return [];
        validateCheckCommand({ cmd: check.cmd, args: check.args, cwd: worktree, workspaceRoot: worktree });
        const observed = runCheck(config, check, worktree);
        const actualRegression = observed.code === 1 && /^FAIL /m.test(observed.stdout)
            && !/eslint did not return JSON|Failed to spawn eslint/i.test(observed.stdout);
        const ok = expected === "fail" ? actualRegression : observed.code === 0;
        return [{
            name: check.name, phase, command: [check.cmd, ...check.args].join(" "),
            expected, timed_out:observed.timedOut, criterion:check.criterion, exit_code: observed.code, status: ok ? "verified" : "unexpected",
            elapsed_ms: observed.durationMs,
            stdout: observed.stdout.slice(-config.checks.max_output_bytes),
            stderr: observed.stderr.slice(-config.checks.max_output_bytes)
        }];
    });
}

function installScenarioHarness(worktree, source) {
    const files = Object.fromEntries(Object.entries(source.scenario.harness_files).map(([target, name]) => {
        const base = name.startsWith("_shared/") ? source.root : source.directory;
        return [target, fs.readFileSync(path.join(base, name), "utf8")];
    }));
    if (source.scenario.examples) files[".jai/cases.json"] = JSON.stringify(source.scenario.examples);
    installHarnessFiles(worktree, files);
}

function repairCheckOutput(output) {
    if (output.length <= 1600) return output;
    return `${output.slice(0, 800)}\n[output truncated]\n${output.slice(-800)}`;
}

export async function runScenario(config,id) {
    return runTicket(config,id,loadScenario(config,id));
}

export async function runInput(config,options) {
    const source = await ticketSource(config,options);
    return runTicket(config,"input-"+source.adapter,source);
}

export async function runTicket(config,id,source) {
    const { ticket } = source;
    const store = new RunStore(config);
    let run = store.createRun({ scenario_id: id, ticket: ticketSummary(ticket), mode: config.llm.mode });
    const runId = run.run_id;
    const history = [];
    run = store.updateRun(runId,{ adapter:source.adapter ?? "scenario", runner:config.checks.runner, strategy:config.strategy, history });
    const stage = (name, actor, summary, data) => {
        run = store.updateRun(runId, { stage: name });
        store.event(runId, { stage: name, actor, outcome: "completed", summary, data, elapsed_ms:Date.now()-Date.parse(run.created_at) });
    };
    const stop = (outcome, reason) => {
        record("artifacts/evaluation.json",{outcome,reason,history,criteria:run.criteria ?? []});
        store.updateRun(runId,{history});
        store.event(runId, { stage: run.stage, actor: "agent", outcome, summary: reason });
        return store.finishRun(runId, { stage: run.stage, outcome, reason });
    };
    const record = (name, value) => store.writeArtifact(runId, name, JSON.stringify(value, null, 2) + "\n");

    try {
        assertTicketAllowed(ticket);
        const validation = validateTicket(ticket);
        if (!validation.ok) return stop("needs_clarification", validation.question);
        if (source.prepare) source.scenario = source.prepare();
        const {scenario} = source;
        if (!scenario) return stop("needs_clarification","Provide the matching project and a profile with regression and control examples for every criterion.");
        if (scenario.kind === "guardrail") return stop("failed", "Expected policy denial.");
        stage("ticket", "integration", "Ticket accepted");
        const branch = `${scenario.branch_prefix}-${runId.split("-").at(-1)}`;
        const baseSha = scenario.repo.base_sha;
        const { worktree } = createWorktree({ config, baseSha, runId, branch, destination: run.paths.workspace });
        run = store.updateRun(runId, { base_sha: baseSha, branch });
        stage("worktree", "environment", "Checked out the pinned base revision");
        ensureDependencies(config, worktree);
        installScenarioHarness(worktree, source);

        const digest = testDigest(worktree,scenario);
        const intact = () => {
            if (testDigest(worktree,scenario) !== digest) throw new PolicyError("Test evidence changed.","TEST_CHANGED");
        };
        const before = checkResults(config, scenario, worktree, "before");
        intact();
        record("checks/baseline.json", before);
        run = store.updateRun(runId,{test_digest:digest, checks:{before,after:[]},criteria:evaluate(ticket,scenario,before,[])});
        stage("baseline", "environment", "Verified baseline expectations", before.map(({ name, status, exit_code }) => ({ name, status, exit_code })));
        if (!before.some(c=>c.expected==="fail") || before.some(check => check.status !== "verified")) {
            const bad = before.find(c=>c.status!=="verified");
            return stop("failed", bad?.exit_code===0 ? "Baseline already passes. No regression reproduced." :
                "Baseline or control failed unexpectedly: " + (bad?.name ?? "no regression test") + " (exit " + bad?.exit_code + ").");
        }

        const query = redact(scenario.search_query);
        const {stats,lexical,reranked} = await searchWorkspace(config, worktree, query);
        const { candidates, ...sie } = reranked;
        const context = selectContext({lexical,reranked},config.workspace,config.strategy);
        const shortlist = context.selected;
        record("artifacts/retrieval.json",{base_sha:baseSha,query_digest:sha256(query),stats,lexical,sie,...context});
        run = store.updateRun(runId,{sie,candidates:shortlist.map(({snippet,...rest})=>rest)});
        stage("retrieval","integration","Search completed", {strategy:config.strategy,status:sie.status,count:shortlist.length});
        if(config.requireSie && sie.status!=="ok") return stop("failed","A valid SIE response is required before planning.");
        if (!shortlist.length) return stop("needs_clarification","Which ESLint behavior or rule should change? No editable candidates.");
        if (config.baselineOnly) return stop("reproduced","Baseline and retrieval only. No patch requested.");
        if (source.adapter && config.llm.mode === "fixture" && !config.replay) {
            return stop("failed","New tickets need live mode or an explicit --replay fixture.");
        }
        const provider = createLlmProvider(config,{scenarioId:config.replay ?? id,fixtureDir:path.join(config.root,"fixtures")});
        const limit = config.workspace.max_patch_files;
        const modelTicket = ticketSummary(ticket);
        const makePlan = async feedback => {
            const prompt = buildPlanMessages({ticket:modelTicket,candidates:shortlist,snippets:[],...planChecks(scenario),
                tools:["search","read","apply_patch","run_check"],maxFiles:limit});
            if (feedback) prompt.messages.push({role:"user",content:"Reconsider the files and approach using this untrusted failure evidence. " + JSON.stringify(feedback)});
            const next = checkedPlan(await provider.plan(prompt),ticket,shortlist,limit,scenario);
            record(feedback ? "artifacts/replan.json" : "artifacts/initial-plan.json",next);
            record("artifacts/plan.json",next);
            run = store.updateRun(runId,{planned_files:next.files});
            stage("plan","model",next.summary);
            return next;
        };
        run = store.updateRun(runId,{llm:{provider:provider.provider,model:provider.model}});
        let plan = await makePlan(null);
        // Only after file selection, show the observed symptom. Never send
        // the independent harness, the upstream patch or the expected paths.
        const reproduction = before.filter(c=>c.expected==="fail").map(c=>repairCheckOutput(c.stdout)).join("\n").slice(0,2400);
        let files = readContext(worktree,plan,shortlist);
        const seen = new Map();
        let replanned = false;
        const restore = paths => {
            if (git(worktree,["rev-parse","HEAD"]).stdout.trim() !== baseSha) throw new PolicyError("Base revision changed.","ROLLBACK_FAILED");
            if(paths.length) git(worktree,["restore","--source=HEAD","--staged","--worktree","--",...paths]);
            if (git(worktree,["status","--porcelain"]).stdout) throw new PolicyError("Rollback left a dirty worktree.","ROLLBACK_FAILED");
            intact();
        };
        const policy = {
            root: worktree, editableRoots: config.workspace.editable_roots, deniedPaths: config.workspace.denied_paths,
            maxPatchBytes: config.workspace.max_patch_bytes, maxPatchFiles: config.workspace.max_patch_files
        };
        const exactEdits = config.llm.mode === "live" && config.llm.patch_format === "edits";
        let failure = null;
        for (let attempt = 1; attempt <= Math.min(3, 1 + config.llm.max_repair_cycles); attempt += 1) {
            run = store.updateRun(runId, { attempts: attempt });
            const entry = {attempt, files:plan.files, category:"proposal_error"};
            history.push(entry);
            let expectedFiles;
            try {
                const proposal = await provider.proposePatch({
                    ...buildPatchMessages({ ticket:modelTicket, plan, files, failure, reproduction, maxBytes: policy.maxPatchBytes, exactEdits }),
                    failure,
                    exactEdits
                });
                const proposedPatch = exactEdits
                    ? patchFromEdits({ config, worktree, edits: proposal.edits, allowedFiles: plan.files })
                    : proposal.patch;
                const validation = validatePatch(proposedPatch, policy);
                expectedFiles = validation.files;
                if (expectedFiles.some(file => !plan.files.includes(file))) {
                    throw new PolicyError("Patch targets differ from the approved plan.", "PATCH_DENIED");
                }
                applyPatch(worktree, proposedPatch, expectedFiles);
            } catch (error) {
                if (!(error instanceof PolicyError) || error.code !== "PATCH_APPLY_FAILED") throw error;
                restore([]);
                entry.category = "apply_failed";
                files = readContext(worktree,plan,shortlist,true);
                failure = { kind: error.code, detail: error.message };
                record(`checks/attempt-${attempt}.json`, failure);
                continue;
            }

            const patch = collectDiff(worktree);
            if (patch.files.length !== expectedFiles.length || patch.files.some(file => !expectedFiles.includes(file))) {
                throw new PolicyError("Applied diff differs from the validated targets.", "DIFF_DENIED");
            }
            entry.digest = patch.digest;
            const cached = seen.get(patch.digest);
            if (cached) {
                entry.category = "duplicate";
                entry.reused = cached.attempt;
                restore(expectedFiles);
                record("checks/attempt-"+attempt+".json",cached.results.map(c=>({...c,reused_from:cached.attempt})));
                failure = {kind:"duplicate",instruction:"Do not repeat this failed edit.",prior:cached.failure};
                stage("verification","agent","Skipped duplicate patch",{attempt,previous:cached.attempt});
                continue;
            }
            const verifiedTree = stageChanges(worktree, baseSha, expectedFiles);
            intact();
            const after = checkResults(config,scenario,worktree,"after");
            record("checks/attempt-"+attempt+".json",after);
            intact();
            if (stageChanges(worktree,baseSha,expectedFiles)!==verifiedTree || git(worktree,["ls-files","--others","--exclude-standard"]).stdout) {
                throw new PolicyError("Workspace changed during verification.","STAGED_MISMATCH");
            }
            const criteria = evaluate(ticket,scenario,before,after);
            run = store.updateRun(runId,{checks:{before,after},criteria,history});
            stage("verification","environment","Checked proposed patch",after.map(({name,status,exit_code})=>({name,status,exit_code})));
            const failed = after.filter(c=>c.status!=="verified");
            if (!after.length || failed.length) {
                restore(expectedFiles);
                const infra = !after.length || failed.some(c=>c.timed_out || c.exit_code===null || [125,126,127].includes(c.exit_code)
                    || /MODULE_NOT_FOUND|Cannot find module|Failed to spawn eslint|did not return JSON/.test(c.stdout+c.stderr));
                entry.category = infra ? "environment" : failed.some(c=>scenario.checks.find(d=>d.name===c.name)?.expect_before!=="fail") ?
                    "control_regression" : "regression_persists";
                entry.first_failed = failed[0]?.name;
                if (infra) return stop("failed","Test infrastructure failed. See check output.");
                failure = {kind:entry.category,previous_patch:repairCheckOutput(patch.patch),
                    checks:failed.map(c=>({name:c.name,exit_code:c.exit_code,stdout:repairCheckOutput(c.stdout),stderr:repairCheckOutput(c.stderr)}))};
                seen.set(patch.digest,{attempt,results:after,failure});
                if (!replanned && entry.category==="regression_persists" && attempt<Math.min(3,1+config.llm.max_repair_cycles)) {
                    plan = await makePlan({previous_files:plan.files,failure});
                    replanned = true;
                }
                files = readContext(worktree,plan,shortlist,true);
                continue;
            }
            if (criteria.some(c=>c.status!=="passed")) return stop("failed","Incomplete test evidence.");
            entry.category = "verified";
            const commit = commitChanges(worktree, `${ticket.key}: ${ticket.title}`, { baseSha, expectedFiles, verifiedTree });
            const approval = { required: true, status: "pending", run_id: runId, base_sha: baseSha, patch_digest: patch.digest };
            const pr = { mode: "local", state: "draft", branch, commit: commit.sha, body: "artifacts/draft-pr.md" };
            store.writeArtifact(runId, "artifacts/change.patch", patch.patch);
            store.writeArtifact(runId, pr.body, buildPrBody({ ticket, plan, run, checks: [...before, ...after], patch, modes: { llm: config.llm.mode }, sie, approval }));
            record("artifacts/draft-pr.json", { ...pr, approval });
            record("artifacts/evaluation.json",{outcome:"verified",criteria,history,test_digest:digest});
            run = store.updateRun(runId, { pr, approval, history, patch: { digest: patch.digest, files: patch.files }, checks: { before, after } });
            stage("draft", "agent", "Prepared a local verified draft for human review");
            return store.finishRun(runId, { stage: "draft", outcome: "verified" });
        }
        return stop("failed", "The model exhausted the allowed patch attempts.");
    } catch (error) {
        if (error instanceof LlmError) {
            store.updateRun(runId,{provider_failure:{kind:error.kind,status:error.status}});
        }
        const blocked = error instanceof PolicyError;
        if (blocked) {
            store.event(runId, { stage: run.stage, actor: "policy", outcome: "blocked", summary: error.message,
                data: { code: error.code, details: error.details } });
        }
        return stop(blocked ? "blocked" : "failed", redact(error.message));
    }
}
