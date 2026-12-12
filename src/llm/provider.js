import fs from "node:fs";
import path from "node:path";
import { readJson } from "../util/fsx.js";
import { sanitizeUrl } from "../util/secrets.js";

export class LlmError extends Error {
    /**
     * @param {string} message message
     * @param {{kind:string, retryable?:boolean, status?:number}} details details
     */
    constructor(message, details) {
        super(message);
        this.name = "LlmError";
        this.kind = details.kind;
        this.retryable = Boolean(details.retryable);
        this.status = details.status ?? null;
    }
}

/**
 * Deterministic fixture provider used for automated tests and offline demos.
 * The mode is surfaced in every run record, PR body and status page.
 */
export class FixtureProvider {
    /**
     * @param {{fixtureDir:string, scenarioId:string}} options fixture options
     */
    constructor(options) {
        this.mode = "fixture";
        this.provider = "fixture-replay";
        this.model = "fixture-replay-v1";
        this.scenarioId = options.scenarioId;
        this.file = path.join(options.fixtureDir, `${options.scenarioId}.json`);
        if (!fs.existsSync(this.file)) {
            throw new LlmError(`No fixture model responses for scenario ${options.scenarioId}.`, { kind: "fixture_missing" });
        }
        this.fixture = readJson(this.file);
    }

    /**
     * @param {{messages:any[]}} _input prompt (unused)
     * @returns {Promise<any>} canned plan
     */
    async plan(_input) {
        if (!this.fixture.plan) {
            throw new LlmError(`Fixture ${this.scenarioId} has no plan.`, { kind: "fixture_invalid" });
        }
        return structuredClone(this.fixture.plan);
    }

    /**
     * @param {{failure?:any}} input repair context
     * @returns {Promise<any>} canned patch
     */
    async proposePatch(input = {}) {
        const key = input.failure && this.fixture.repair_patch ? "repair_patch" : "patch";
        if (!this.fixture[key]) {
            throw new LlmError(`Fixture ${this.scenarioId} has no ${key}.`, { kind: "fixture_invalid" });
        }
        return {
            summary: this.fixture.patch_summary ?? "Apply the scenario patch.",
            patch: this.fixture[key],
            notes: []
        };
    }
}

/**
 * OpenAI-compatible chat-completions provider. Works with OpenAI, a local
 * llama.cpp/ollama gateway, or a Harness-exposed endpoint.
 */
export class OpenAICompatibleProvider {
    /**
     * @param {{base_url:string, api_key:string, model:string, timeout_ms?:number, response_format?:string}} config provider config
     */
    constructor(config) {
        this.mode = "live";
        this.provider = "openai-compatible";
        this.baseUrl = config.base_url.replace(/\/+$/, "");
        this.apiKey = config.api_key;
        this.model = config.model;
        this.isSol = /^(?:openai\/)?gpt-6\.2-sol$/.test(this.model);
        this.responseFormat = config.response_format ?? "json_object";
        this.generation = config.generation;
        this.onUsage = config.onUsage;
        this.timeoutMs = config.timeout_ms ?? 90000;
        this.retries = 1;
        this.calls = 0;
    }

    /**
     * @param {{messages:any[], schema:any}} input prompt
     * @returns {Promise<any>} parsed plan
     */
    async plan(input) {
        const response = await this.chat(input.messages, input.schema, "maintenance_plan");
        return validatePlan(response);
    }

    /**
     * @param {{messages:any[],schema:any,failure?:any,exactEdits?:boolean}} input prompt
     * @returns {Promise<any>} parsed patch object
     */
    async proposePatch(input) {
        const sampling = input.exactEdits ? { max_tokens: 512, temperature: 0.15, frequency_penalty: 0.35 } : {};
        const response = await this.chat(input.messages, input.schema, "maintenance_patch", sampling);
        if (input.exactEdits) return response;
        if (typeof response.summary !== "string" || typeof response.patch !== "string") {
            throw new LlmError("Model response lacks summary or patch strings.", { kind: "invalid_response" });
        }
        return { summary: response.summary, patch: response.patch, notes: Array.isArray(response.notes) ? response.notes : [] };
    }

    /**
     * @param {any[]} messages chat messages
     * @param {any} schema expected response schema
     * @param {string} schemaName name for structured output
     * @param {{max_tokens?:number, temperature?:number, frequency_penalty?:number}} sampling sampling options
     * @returns {Promise<any>} parsed JSON object
     */
    async chat(messages, schema, schemaName, sampling = {}) {
        if (!this.apiKey) {
            throw new LlmError("LLM_MODE=live but no LLM_API_KEY/OPENAI_API_KEY is configured.", { kind: "missing_credentials" });
        }
        const strictFormat = (this.isSol || this.responseFormat === "strict") && schema
            ? strictResponseFormat(schemaName, schema)
            : null;
        let responseFormat = ["json_schema", "strict"].includes(this.responseFormat) && schema
            ? strictFormat ?? { type: "json_schema", json_schema: { name: schemaName, schema } }
            : { type: "json_object" };
        const generation = this.generation ?? (this.isSol
            ? { reasoning_effort: "low", max_completion_tokens: 4096 }
            : { temperature: 0, ...sampling });
        const started = Date.now();
        for (let attempt = 0; attempt <= this.retries; attempt += 1) {
            try {
                this.calls += 1;
                const response = await fetch(`${this.baseUrl}/chat/completions`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${this.apiKey}`
                    },
                    body: JSON.stringify({
                        model: this.model,
                        messages,
                        ...generation,
                        ...(this.responseFormat === "prompt" ? {} : { response_format: responseFormat })
                    }),
                    redirect: "error",
                    signal: AbortSignal.timeout(this.timeoutMs)
                });
                if (!response.ok) {
                    const retryable = response.status === 429 || response.status >= 500;
                    throw new LlmError(`LLM HTTP ${response.status} from ${sanitizeUrl(this.baseUrl)}.`, {
                        kind: "http",
                        retryable,
                        status: response.status
                    });
                }
                const json = await response.json();
                if (json.error) {
                    const code = Number(json.error.code);
                    const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : null;
                    throw new LlmError(status ? `LLM provider returned error ${status}.` : "LLM provider returned an error.", {
                        kind: "provider_error",
                        status,
                        retryable: status === 429 || status >= 500
                    });
                }
                this.onUsage?.(json.usage);
                const choice = json.choices?.[0];
                if (choice?.finish_reason === "length") {
                    throw new LlmError("LLM response reached the token limit before completion.", { kind: "invalid_json" });
                }
                const content = choice?.message?.content;
                if (typeof content !== "string") {
                    throw new LlmError("LLM response has no message content.", { kind: "invalid_response" });
                }
                const parsed = parseJsonObject(content);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new LlmError("LLM response is not a JSON object.", { kind: "invalid_json" });
                }
                parsed._meta = { model: json.model ?? this.model, durationMs: Date.now() - started, schema: responseFormat.type === "json_schema" };
                return parsed;
            } catch (error) {
                const timeout = error.name === "TimeoutError" || error.name === "AbortError";
                const failure = error instanceof LlmError ? error : new LlmError(timeout ? "LLM request timed out." : `LLM network error: ${error.message}`, {
                    kind: timeout ? "timeout" : "network",
                    retryable: true
                });
                const retryWithSchema = strictFormat && failure.kind === "invalid_json";
                if (attempt >= this.retries || (!failure.retryable && !retryWithSchema)) throw failure;
                if (retryWithSchema) responseFormat = strictFormat;
                await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
            }
        }
        throw new LlmError("LLM call failed.", { kind: "unknown" });
    }
}

export function strictResponseFormat(name, schema) {
    return { type: "json_schema", json_schema: { name, strict: true, schema: strictObjectSchema(schema) } };
}

/**
 * Close object schemas and require all declared fields for OpenAI strict mode.
 * @param {any} schema output schema assembled by the prompt builder
 * @returns {any} strict output schema
 */
function strictObjectSchema(schema) {
    if (schema.type === "array") return { ...schema, items: strictObjectSchema(schema.items) };
    if (schema.type !== "object") return schema;
    return {
        ...schema,
        additionalProperties: false,
        required: Object.keys(schema.properties),
        properties: Object.fromEntries(
            Object.entries(schema.properties).map(([field, definition]) => [field, strictObjectSchema(definition)])
        )
    };
}

/**
 * Extract a JSON object from a model response that may include fences.
 * @param {string} content raw content
 * @returns {any} parsed object
 */
export function parseJsonObject(content) {
    const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    try {
        return JSON.parse(trimmed);
    } catch {
        const start = trimmed.indexOf("{");
        const end = trimmed.lastIndexOf("}");
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(trimmed.slice(start, end + 1));
            } catch {
                // Fall through.
            }
        }
        throw new LlmError("Model response is not valid JSON.", { kind: "invalid_json" });
    }
}

/**
 * Validate the plan shape without trusting the model.
 * @param {any} plan parsed plan
 * @returns {any} validated plan
 */
export function validatePlan(plan) {
    if (!plan || typeof plan !== "object") {
        throw new LlmError("Plan is not an object.", { kind: "invalid_plan" });
    }
    if (typeof plan.summary !== "string" || plan.summary.trim().length === 0) {
        throw new LlmError("Plan summary is missing.", { kind: "invalid_plan" });
    }
    if (!Array.isArray(plan.files) || plan.files.length === 0 || plan.files.some(file => typeof file !== "string")) {
        throw new LlmError("Plan files must be a non-empty string array.", { kind: "invalid_plan" });
    }
    if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
        throw new LlmError("Plan steps must be a non-empty array.", { kind: "invalid_plan" });
    }
    if (!Array.isArray(plan.checks) || plan.checks.length === 0) {
        throw new LlmError("Plan checks must be a non-empty array.", { kind: "invalid_plan" });
    }
    for (const check of plan.checks) {
        if (!check || typeof check.criterion !== "string" || !["regression", "adjacent", "upstream"].includes(check.check)) {
            throw new LlmError("Plan check entries must map criteria to regression/adjacent/upstream.", { kind: "invalid_plan" });
        }
    }
    return plan;
}

/**
 * Create the configured provider.
 * @param {any} config resolved configuration
 * @param {{scenarioId:string, fixtureDir:string}} options options
 * @returns {FixtureProvider|OpenAICompatibleProvider} provider
 */
export function createLlmProvider(config, options) {
    if (config.llm.mode === "live") {
        if (!config.llm.api_key) {
            throw new LlmError("LLM_MODE=live requires LLM_API_KEY (or OPENAI_API_KEY).", { kind: "missing_credentials" });
        }
        return new OpenAICompatibleProvider(config.llm);
    }
    if (config.llm.mode !== "fixture") {
        throw new LlmError(`Unknown LLM mode: ${config.llm.mode}`, { kind: "invalid_config" });
    }
    return new FixtureProvider({ fixtureDir: options.fixtureDir, scenarioId: options.scenarioId });
}
