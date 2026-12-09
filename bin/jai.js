#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadConfig, publicConfig } from "../src/config.js";
import { listScenarios, loadScenario, runScenario, searchWorkspace } from "../src/run.js";
import { SieClient } from "../src/sie/client.js";
import { RunStore } from "../src/state/store.js";
import { createWorktree } from "../src/workspace/manager.js";
import { createServer } from "../src/status.js";

const config = loadConfig();
const { positionals, values } = parseArgs({
    options: { scenario: { type: "string" }, run: { type: "string" }, "require-sie": { type: "boolean" } },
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
    if (values["require-sie"] && command !== "verify") {
        throw new Error("Use --require-sie with verify.");
    }
    switch (command) {
        case "list":
            emit(scenarios);
            break;
        case "doctor":
            emit(publicConfig(config));
            break;
        case "run": {
            const run = await runScenario(config, values.scenario);
            emit(summary(run));
            if (!["verified", "blocked"].includes(run.outcome)) process.exitCode = 1;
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
                const sieAvailable = reranked.status === "ok";
                const sieRank = sieAvailable ? rank(reranked.after) : null;
                results.push({ ticket: id, base_sha: baseSha, candidates: lexical.results.length,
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
            console.log("Usage: node bin/jai.js list|doctor|run --scenario ID|demo|verify [--require-sie]|compare|sie:smoke|status [--run ID]");
            if (command) process.exitCode = 2;
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
