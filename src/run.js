import fs from "node:fs";
import path from "node:path";
import { githubRepository } from "./config.js";
import { loadTicketFixture, ticketSummary, validateTicket } from "./jira/ticket.js";
import { buildPatchMessages, buildPlanMessages, buildPrBody } from "./llm/prompts.js";
import { createLlmProvider, LlmError, validatePlan } from "./llm/provider.js";
import { assertTicketAllowed, PolicyError, validateCheckCommand, validatePatch } from "./policy/guard.js";
import { rerankCandidates, SieClient } from "./sie/client.js";
import { RunStore } from "./state/store.js";
import { readJson } from "./util/fsx.js";
import { redact, scrubbedEnv } from "./util/secrets.js";
import { LexicalIndex } from "./workspace/indexer.js";
import {
    applyPatch, collectDiff, commitChanges, createWorktree, ensureDependencies,
    git, installHarnessFiles, patchFromEdits, runProcess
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
    const index = new LexicalIndex({
        worktree, maxFileBytes: config.workspace.max_file_read_bytes, editableRoots: config.workspace.editable_roots
    });
    const stats = index.build();
    const lexical = index.search(query, config.sie.max_candidates);
    const reranked = config.sie.enabled
        ? await rerankCandidates({ client: new SieClient(config.sie), query, candidates: lexical.results, fallback: config.sie.fallback })
        : { status: "disabled", candidates: lexical.results, before: lexical.results.map(item => item.path) };
    return { stats, lexical, reranked };
}

function checkResults(config, scenario, worktree, phase) {
    return scenario.checks.flatMap(check => {
        const expected = phase === "before" ? check.expect_before : check.expect_after;
        if (!expected) return [];
        validateCheckCommand({ cmd: check.cmd, args: check.args, cwd: worktree, workspaceRoot: worktree });
        const env = scrubbedEnv();
        delete env.HOME;
        env.HOME = worktree;
        const observed = runProcess(check.cmd, check.args, {
            cwd: worktree,
            env,
            timeoutMs: check.timeout_ms ?? config.checks.timeout_ms
        });
        const actualRegression = observed.code === 1 && /^FAIL /m.test(observed.stdout)
            && !/eslint did not return JSON|Failed to spawn eslint/i.test(observed.stdout);
        const ok = expected === "fail" ? actualRegression : observed.code === 0;
        return [{
            name: check.name, phase, command: [check.cmd, ...check.args].join(" "),
            expected, exit_code: observed.code, status: ok ? "verified" : "unexpected",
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
    installHarnessFiles(worktree, files);
}

function repairCheckOutput(output) {
    if (output.length <= 1600) return output;
    return `${output.slice(0, 800)}\n[output truncated]\n${output.slice(-800)}`;
}

export async function runScenario(config, id, options = {}) {
    const source = loadScenario(config, id);
    const { scenario } = source;
    const repository = githubRepository(config.repo.upstream_url);
    const ticket = { ...(options.ticket ?? source.ticket) };
    if (repository && scenario.repo) {
        ticket.repo = { upstream: `https://github.com/${repository}`, base_sha: scenario.repo.base_sha };
    }
    const store = new RunStore(config);
    let run = store.createRun({ scenario_id: id, ticket: ticketSummary(ticket), mode: config.llm.mode });
    const runId = run.run_id;
    const stage = (name, actor, summary, data) => {
        run = store.updateRun(runId, { stage: name });
        store.event(runId, { stage: name, actor, outcome: "completed", summary, data });
    };
    const stop = (outcome, reason) => {
        store.event(runId, { stage: run.stage, actor: "agent", outcome, summary: reason });
        return store.finishRun(runId, { stage: run.stage, outcome, reason });
    };
    const record = (name, value) => store.writeArtifact(runId, name, JSON.stringify(value, null, 2) + "\n");

    try {
        options.onProgress?.("ticket");
        assertTicketAllowed(ticket, repository);
        const validation = validateTicket(ticket);
        if (!validation.ok) return stop("needs_clarification", validation.question);
        if (scenario.kind === "guardrail") return stop("failed", "Expected policy denial.");
        stage("ticket", "integration", "Ticket accepted");
        const branch = `${scenario.branch_prefix}-${runId.split("-").at(-1)}`;
        const baseSha = scenario.repo.base_sha;
        options.onProgress?.("worktree");
        const { worktree } = createWorktree({ config, baseSha, runId, branch, destination: run.paths.workspace });
        const sample = options.sampleSource;
        if (sample && (sample.file !== scenario.expected_files?.[0] || sample.content !== git(worktree, ["show", `HEAD:${sample.file}`]).stdout)) {
            return stop("failed", "The demo rule differs from the pinned ESLint baseline. Check the demo repository revision.");
        }
        run = store.updateRun(runId, { source_repository: repository, base_sha: baseSha, branch });
        stage("worktree", "environment", "Checked out the pinned base revision");
        ensureDependencies(config, worktree);
        installScenarioHarness(worktree, source);

        options.onProgress?.("baseline");
        const before = checkResults(config, scenario, worktree, "before");
        run = store.updateRun(runId, { checks: { before } });
        record("checks/baseline.json", before);
        stage("baseline", "environment", "Verified baseline expectations", before.map(({ name, status, exit_code }) => ({ name, status, exit_code })));
        if (!before.length || before.some(check => check.status !== "verified")) {
            return stop("failed", "Baseline did not reproduce the expected regression and controls.");
        }

        options.onProgress?.("retrieval");
        const { stats, lexical, reranked } = await searchWorkspace(config, worktree, scenario.search_query);
        const { candidates, ...sie } = reranked;
        record("artifacts/retrieval.json", { stats, lexical, sie, selected: candidates.slice(0, 8) });
        run = store.updateRun(runId, { sie, candidates: candidates.slice(0, 8).map(({ path, rank, line_start }) => ({ path, rank, line_start })) });
        stage("retrieval", "integration", `Retrieved code using SIE status ${sie.status}`, { stats, sie });

        const provider = options.provider ?? createLlmProvider(config, { scenarioId: id, fixtureDir: path.join(config.root, "fixtures") });
        const editable = candidates.filter(item => config.workspace.editable_roots.some(root => item.path.startsWith(root)));
        const shortlist = sample ? editable.filter(item => item.path === sample.file) : editable.slice(0, 12);
        options.onProgress?.("plan");
        const plan = validatePlan(await provider.plan(buildPlanMessages({
            ticket, candidates: shortlist, snippets: [],
            tools: ["search", "read", "apply_patch", "run_check"],
            maxFiles: config.workspace.max_patch_files
        })));
        if (plan.files.length > config.workspace.max_patch_files
            || new Set(plan.files).size !== plan.files.length
            || plan.files.some(file => !shortlist.some(item => item.path === file))) {
            throw new PolicyError("The plan selected files outside the retrieved editable candidates.", "PLAN_DENIED");
        }
        run = store.updateRun(runId, { llm: { provider: provider.provider, model: provider.model } });
        record("artifacts/plan.json", plan);
        stage("plan", "model", plan.summary);

        const policy = {
            root: worktree, editableRoots: config.workspace.editable_roots, deniedPaths: config.workspace.denied_paths,
            maxPatchBytes: config.workspace.max_patch_bytes, maxPatchFiles: config.workspace.max_patch_files
        };
        const files = plan.files.map(file => {
            const content = sample?.content ?? git(worktree, ["show", `HEAD:${file}`]).stdout;
            const candidate = shortlist.find(item => item.path === file);
            const lines = content.split("\n");
            if (content.length <= 13500) return { path: file, content, truncated: false };
            const start = Math.max(0, candidate.line_start - 65);
            return { path: file, content: lines.slice(start, start + 210).join("\n"), truncated: true };
        });
        const exactEdits = config.llm.mode === "live" && config.llm.patch_format === "edits";
        let failure = null;
        for (let attempt = 1; attempt <= 1 + config.llm.max_repair_cycles; attempt += 1) {
            run = store.updateRun(runId, { attempts: attempt });
            let expectedFiles;
            try {
                options.onProgress?.("patch", attempt);
                const proposal = await provider.proposePatch({
                    ...buildPatchMessages({ ticket, plan, files, failure, maxBytes: policy.maxPatchBytes, exactEdits }),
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
                const malformed = error instanceof LlmError && error.kind === "invalid_json";
                if (!malformed && (!(error instanceof PolicyError) || error.code !== "PATCH_APPLY_FAILED")) throw error;
                failure = { kind: error.code ?? error.kind, detail: error.message };
                record(`checks/attempt-${attempt}.json`, failure);
                if (attempt > config.llm.max_repair_cycles) return stop("failed", error.message);
                continue;
            }

            const patch = collectDiff(worktree);
            if (patch.files.length !== expectedFiles.length || patch.files.some(file => !expectedFiles.includes(file))) {
                throw new PolicyError("Applied diff differs from the validated targets.", "DIFF_DENIED");
            }
            options.onProgress?.("verification", attempt);
            const after = checkResults(config, scenario, worktree, "after");
            run = store.updateRun(runId, { checks: { before, after } });
            record(`checks/attempt-${attempt}.json`, after);
            stage("verification", "environment", "Ran pinned regression and adjacent checks",
                after.map(({ name, status, exit_code }) => ({ name, status, exit_code })));
            if (!after.length || after.some(check => check.status !== "verified")) {
                failure = after.filter(check => check.status !== "verified").map(check => ({
                    name: check.name,
                    exit_code: check.exit_code,
                    stdout: repairCheckOutput(check.stdout),
                    stderr: repairCheckOutput(check.stderr)
                }));
                git(worktree, ["restore", "--worktree", "--", ...expectedFiles]);
                continue;
            }

            options.onProgress?.("draft");
            const commit = commitChanges(worktree, `${ticket.key}: ${ticket.title}`, expectedFiles);
            const approval = { required: true, status: "pending", run_id: runId, base_sha: baseSha, patch_digest: patch.digest };
            const pr = { mode: "local", state: "draft", branch, commit: commit.sha, body: "artifacts/draft-pr.md" };
            store.writeArtifact(runId, "artifacts/change.patch", patch.patch);
            store.writeArtifact(runId, pr.body, buildPrBody({ ticket, plan, run, checks: [...before, ...after], patch, modes: { llm: config.llm.mode }, sie, approval }));
            record("artifacts/draft-pr.json", { ...pr, approval });
            run = store.updateRun(runId, { pr, approval, patch: { digest: patch.digest, files: patch.files }, checks: { before, after } });
            stage("draft", "agent", "Prepared a local verified draft for human review");
            return store.finishRun(runId, { stage: "draft", outcome: "verified" });
        }
        return stop("failed", "The model exhausted the allowed patch attempts.");
    } catch (error) {
        const blocked = error instanceof PolicyError;
        if (blocked) {
            store.event(runId, { stage: run.stage, actor: "policy", outcome: "blocked", summary: error.message,
                data: { code: error.code, details: error.details } });
        }
        return stop(blocked ? "blocked" : "failed", redact(error.message));
    }
}
