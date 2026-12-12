import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.js";
import { runScenario } from "../run.js";
import { redact } from "../util/secrets.js";
import { CliProvider } from "./cli-provider.js";
import { generationSettings, ModelCatalog } from "./model-catalog.js";
import { OpenAICompatibleProvider } from "../llm/provider.js";

async function openRouterProvider(account) {
    const entry = await new ModelCatalog().lookup(account.model);
    const usage = { measured: false, inputTokens: 0, outputTokens: 0 };
    const provider = new OpenAICompatibleProvider({
        base_url: "https://openrouter.ai/api/v1",
        api_key: account.key,
        model: account.model,
        response_format: entry?.structured ? "strict" : entry?.json ? "json_object" : "prompt",
        generation: generationSettings(entry),
        onUsage: reported => {
            if (!reported) return;
            usage.measured = true;
            usage.inputTokens += reported.prompt_tokens ?? 0;
            usage.outputTokens += reported.completion_tokens ?? 0;
            if (typeof reported.cost === "number") usage.usd = (usage.usd ?? 0) + reported.cost;
        }
    });
    provider.provider = "openrouter";
    provider.usage = usage;
    return provider;
}

process.once("message", async ({ job, agent, account, secrets }) => {
    const env = { ...process.env, ...secrets, LLM_MODE: job.demo ? "fixture" : "live" };
    // These values are used to scrub runner artifacts, never passed to check commands.
    Object.assign(process.env, secrets, account ? { JAI_PROVIDER_API_KEY: account.key } : {});
    if (job.liveSample || agent === "opencode" || agent === "openrouter") env.LLM_PATCH_FORMAT = "edits";
    let response, provider;
    try {
        const config = loadConfig({ env, sourceRepository: job.sourceRepository });
        provider = job.demo ? undefined : agent === "openrouter" ? await openRouterProvider(account) : new CliProvider(agent, account);
        const run = await runScenario(config, job.scenarioId, {
            ticket: job.ticket, provider, sampleSource: job.sampleSource,
            onProgress: (stage, attempt) => {
                if (process.connected) process.send({ progress: { stage, attempt, at: new Date().toISOString() } });
            }
        });
        response = {
            status: run.outcome,
            reason: run.blocked_reason,
            summary: {
                runId: run.run_id, stage: run.stage, branch: run.pr?.branch, commit: run.pr?.commit,
                files: run.patch?.files, checks: [...(run.checks?.before ?? []), ...(run.checks?.after ?? [])]
                    .map(({ name, phase, status }) => ({ name, phase, status }))
            }
        };
        if (run.pr) {
            response.body = fs.readFileSync(path.join(run.paths.run_dir, run.pr.body), "utf8");
            response.patch = fs.readFileSync(path.join(run.paths.artifacts, "change.patch"), "utf8");
        }
    } catch (error) {
        response = { status: "failed", reason: redact(error.message) };
    }
    process.send({ ...response, usage: provider?.usage }, () => process.disconnect());
});
