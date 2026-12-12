import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LlmError, parseJsonObject, strictResponseFormat } from "../llm/provider.js";
import { scrubbedEnv } from "../util/secrets.js";
import { runProcess } from "../workspace/manager.js";
import { generationSettings, ModelCatalog } from "./model-catalog.js";

function openCodeFailure(event) {
    const status = Number(event?.error?.data?.statusCode);
    if (status === 401 || status === 403) return "OpenRouter denied access. Check the API key and model permissions in Accounts.";
    if (status === 402) return "OpenRouter reported insufficient credits. Check the provider balance.";
    if (status === 429) return "OpenRouter rate limit reached. Wait before retrying or choose another model.";
    if (status === 404 || event?.error?.name === "ModelNotFoundError") return "OpenRouter model unavailable. Choose a different model in Nodes.";
    if (status >= 500) return "OpenRouter could not reach the model. Retry later or choose another model.";
    return "OpenCode could not finish the request. Check the worker installation and selected model.";
}

export class CliProvider {
    constructor(agent, account, run = runProcess) {
        this.run = run;
        this.provider = agent;
        this.model = account.model;
        this.key = account.key;
        this.usage = { measured: false, inputTokens: 0, outputTokens: 0 };
    }

    async plan({ messages, schema }) {
        return this.complete(messages, schema, "maintenance_plan");
    }

    async proposePatch({ messages, schema }) {
        return this.complete(messages, schema, "maintenance_patch");
    }

    async complete(messages, schema, schemaName) {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "jai-agent-"));
        const input = messages.map(message => `${message.role.toUpperCase()}\n${message.content}`).join("\n\n");
        const env = { ...scrubbedEnv(), HOME: cwd, XDG_CONFIG_HOME: cwd };
        try {
            if (this.provider === "codex") {
                env.CODEX_API_KEY = this.key;
                env.CODEX_HOME = cwd;
                const result = this.run("codex", [
                    "--disable", "shell_tool", "-c", 'web_search="disabled"', "-a", "never",
                    "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--model", this.model, "-"
                ], { cwd, env, input, timeoutMs: 180_000 });
                const events = result.stdout.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
                for (const event of events.filter(item => item.type === "turn.completed")) this.addUsage(event.usage);
                if (result.code !== 0) throw new Error("Codex exited before producing a proposal. Check the node CLI and provider account.");
                const final = events.findLast(event => event.type === "item.completed" && event.item?.type === "agent_message");
                return parseJsonObject(final?.item.text ?? "");
            }
            if (this.provider === "opencode") return await this.openCode(cwd, env, input, schema, schemaName);
            env.ANTHROPIC_API_KEY = this.key;
            const result = this.run("claude", [
                "-p", "--model", this.model, "--output-format", "json", "--no-session-persistence", "--tools", "",
                "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "user"
            ], { cwd, env, input, timeoutMs: 180_000 });
            const answer = result.stdout.trim() ? JSON.parse(result.stdout) : {};
            this.addUsage(answer.usage);
            if (typeof answer.total_cost_usd === "number") {
                this.usage.usd = (this.usage.usd ?? 0) + answer.total_cost_usd;
            }
            if (result.code !== 0 || answer.is_error) throw new Error("Claude Code exited before producing a proposal. Check the node CLI and provider account.");
            return parseJsonObject(answer.result ?? "");
        } finally {
            fs.rmSync(cwd, { force: true, recursive: true });
        }
    }

    async openCode(cwd, env, input, schema, schemaName) {
        this.catalog ??= new ModelCatalog();
        const entry = await this.catalog.lookup(this.model);
        const options = generationSettings(entry);
        if (entry?.structured && schema) options.response_format = strictResponseFormat(schemaName, schema);
        else if (entry?.json) options.response_format = { type: "json_object" };
        const priced = entry?.inputRate != null && entry?.outputRate != null;
        const config = {
            enabled_providers: ["openrouter"],
            permission: { "*": "deny" },
            agent: { proposal: {
                mode: "primary", temperature: 0.1,
                prompt: "You produce structured software maintenance proposals from the supplied context. Do not use tools. Return only the requested JSON object."
            } },
            share: "disabled",
            autoupdate: false
        };
        if (entry?.context > 0) {
            config.provider = {
                openrouter: { models: {
                    [this.model]: {
                        name: entry.name, tool_call: false, options,
                        ...(priced ? { cost: { input: entry.inputRate, output: entry.outputRate } } : {}),
                        limit: { context: entry.context, output: Math.min(options.max_tokens, entry.context) }
                    }
                } }
            };
        }
        fs.writeFileSync(path.join(cwd, "opencode.json"), JSON.stringify(config));
        const result = this.run("opencode", [
            "run", "--pure", "--format", "json", "--agent", "proposal", "--model", `openrouter/${this.model}`, "--title", "JAI proposal"
        ], {
            cwd, env: {
                ...env,
                XDG_DATA_HOME: cwd,
                XDG_STATE_HOME: cwd,
                XDG_CACHE_HOME: cwd,
                OPENROUTER_API_KEY: this.key
            }, input, timeoutMs: 180_000
        });
        const events = [];
        for (const line of result.stdout.split("\n")) {
            if (!line.startsWith("{")) continue;
            try { events.push(JSON.parse(line)); }
            catch { /* A stopped CLI may leave a partial event. Never expose its contents. */ }
        }
        for (const { part } of events.filter(item => item.type === "step_finish" && item.part)) {
            const tokens = part.tokens;
            if (tokens) this.addUsage({ input_tokens: tokens.input, output_tokens: (tokens.output ?? 0) + (tokens.reasoning ?? 0),
                cache_read_input_tokens: tokens.cache?.read, cache_creation_input_tokens: tokens.cache?.write });
            // OpenCode calculates cost locally and defaults to zero for unknown models.
            if (part.cost > 0 || (priced && entry.inputRate === 0 && entry.outputRate === 0)) {
                this.usage.usd = (this.usage.usd ?? 0) + (part.cost ?? 0);
            }
        }
        if (result.timedOut) throw new Error("OpenCode timed out after 3 minutes. Retry or select a faster model in Nodes.");
        const error = events.find(item => item.type === "error");
        if (result.code !== 0 || error) throw new Error(openCodeFailure(error));
        const finish = events.findLast(item => item.type === "step_finish")?.part;
        if (!finish || (finish.reason && finish.reason !== "stop")) {
            throw new LlmError("OpenCode returned an incomplete proposal. Retry or select another model in Nodes.", { kind: "invalid_json" });
        }
        const content = events.filter(item => item.type === "text").map(item => item.part?.text ?? "").join("");
        if (!content.trim()) {
            throw new Error("OpenCode returned no proposal text. Check the selected model and provider account.");
        }
        try {
            const value = parseJsonObject(content);
            if (value && typeof value === "object" && !Array.isArray(value)) return value;
        } catch {
            // Return a safe message for malformed JSON and non-object responses alike.
        }
        throw new LlmError("OpenCode returned malformed JSON. Try a model that supports structured output.", { kind: "invalid_json" });
    }

    addUsage(usage) {
        if (!usage) return;
        this.usage.measured = true;
        this.usage.inputTokens += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
        this.usage.outputTokens += usage.output_tokens ?? 0;
    }
}
