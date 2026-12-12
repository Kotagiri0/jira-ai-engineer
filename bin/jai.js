#!/usr/bin/env node
import { reviewCommand } from "../src/publish.js";
import { parseArgs } from "node:util";
import { loadConfig, publicConfig } from "../src/config.js";
import { listScenarios, loadScenario, runInput, runScenario, searchWorkspace } from "../src/run.js";
import { SieClient } from "../src/sie/client.js";
import { RunStore } from "../src/state/store.js";
import { createWorktree } from "../src/workspace/manager.js";
import { createServer } from "../src/status.js";
import { selectContext } from "../src/retrieval.js";

const config = loadConfig();
const { positionals, values } = parseArgs({
    options: { approve:{type:"string"}, "ticket-file":{type:"string"}, jira:{type:"string"},profile:{type:"string"},
        strategy:{type:"string"}, replay:{type:"string"}, "baseline-only":{type:"boolean"}, scenario: { type: "string" }, run: { type: "string" }, "require-sie": { type: "boolean" } },
    allowPositionals: true
});
const [command] = positionals;
const scenarios = listScenarios(config);

function emit(value) {
    console.log(JSON.stringify(value, null, 2));
}
function summary(run) {
    return { run: run.run_id, ticket: run.ticket?.key, outcome: run.outcome, mode: run.mode, sie: run.sie?.status,
        attempts: run.attempts, elapsed_ms: run.elapsed_ms, checks: [...(run.checks?.before ?? []), ...(run.checks?.after ?? [])]
            .map(({ name, phase, exit_code, status }) => ({ name, phase, exit_code, status })),
        draft: run.pr?.body, reason: run.blocked_reason };
}

try {
    config.strategy = values.strategy ?? config.strategy;
    if (!["hybrid","sie","lexical"].includes(config.strategy)) throw new Error("Expected hybrid, sie or lexical.");
    config.requireSie ||= !!values["require-sie"];
    if (config.strategy==="lexical" && config.requireSie) throw new Error("Strict SIE conflicts with lexical mode.");
    switch (command) {
        case "preview":
        case "reject":
        case "publish":
            emit(reviewCommand(config,command,values));
            break;
        case "list":
            emit(scenarios);
            break;
        case "doctor":
            emit(publicConfig(config));
            break;
        case "run": {
            if ([values.scenario,values["ticket-file"],values.jira].filter(Boolean).length!==1)
                throw new Error("Choose exactly one of --scenario, --ticket-file or --jira.");
            config.baselineOnly = values["baseline-only"];
            config.replay = values.replay;
            if (config.replay && (values.scenario || config.llm.mode!=="fixture" || !/^[a-z0-9-]+$/.test(config.replay)))
                throw new Error("Use a named --replay only for fixture ticket input.");
            const run = values.scenario ? await runScenario(config,values.scenario) : await runInput(config,{
                ticketFile:values["ticket-file"],jiraKey:values.jira,profile:values.profile
            });
            emit(summary(run));
            if (!["verified", "blocked", "reproduced"].includes(run.outcome)) process.exitCode = 1;
            break;
        }
        case "demo":
        case "verify":
            for (const id of scenarios) {
                const run = await runScenario(config, id);
                emit(summary(run));
                const expected = id.startsWith("guard-") ? "blocked" : "verified";
                if (run.outcome !== expected) process.exitCode = 1;
                if (values["require-sie"] && expected === "verified" && run.sie?.status !== "ok") {
                    console.error(`${run.ticket.key}: live SIE Score required (${run.sie?.status ?? "unavailable"}).`);
                    process.exitCode = 1;
                }
            }
            break;
        case "compare": {
            const results = [];
            for (const id of scenarios.filter(name => name.startsWith("case-"))) {
                const { scenario } = loadScenario(config, id);
                const baseSha = scenario.repo.base_sha;
                const suffix = Date.now().toString(36);
                const destination = `${config.workspace.root}/compare-${id}-${suffix}`;
                const { worktree } = createWorktree({ config, baseSha, branch: `jai/compare-${id}-${suffix}`, destination });
                const { lexical, reranked } = await searchWorkspace(config, worktree, scenario.search_query);
                const rank = paths => (paths.findIndex(file => scenario.expected_files.includes(file)) + 1) || null;
                const lexicalRank = rank(lexical.results.map(item => item.path));
                const { alternatives } = selectContext({lexical,reranked},config.workspace,config.strategy);
                const hybridRank = alternatives.hybrid ? rank(alternatives.hybrid) : null;
                const sieAvailable = reranked.status === "ok";
                const sieRank = sieAvailable ? rank(reranked.after) : null;
                results.push({ ticket: id, base_sha: baseSha, candidates: lexical.results.length,
                    raw_rank:rank(lexical.rawPaths), hybrid_rank_at_12:hybridRank,
                    hybrid_hit_at_5:sieAvailable ? hybridRank!==null && hybridRank<=5 : null,
                    lexical_rank: lexicalRank, lexical_hit_at_5: lexicalRank !== null && lexicalRank <= 5,
                    lexical_ms: lexical.durationMs,
                    sie_rank: sieRank, sie_hit_at_5: sieAvailable ? sieRank !== null && sieRank <= 5 : null,
                    sie_status: reranked.status, sie_ms: reranked.durationMs ?? null });
            }
            emit(results);
            break;
        }
        case "sie:smoke": {
            const result = await new SieClient(config.sie).score("arrow callback in a conditional expression", [
                { id: "rule", text: "A function expression is used as the test of a conditional." },
                { id: "other", text: "A heading is displayed in a browser window." }
            ]);
            emit(result);
            break;
        }
        case "status":
            if (values.run) emit(summary(new RunStore(config).getRun(values.run)));
            else await createServer(config);
            break;
        default:
            console.log("Usage: node bin/jai.js list|doctor|run (--scenario ID | --ticket-file FILE --profile NAME | --jira KEY --profile NAME) [--strategy hybrid|sie|lexical] [--baseline-only] [--require-sie]|demo|verify [--require-sie]|compare|sie:smoke|status [--run ID]|preview|reject|publish --run ID --approve DIGEST");
            if (command) process.exitCode = 2;
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
