const url = "https://openrouter.ai/api/v1/models";
const ttl = 15 * 60_000;

export function generationSettings(entry) {
    return {
        max_tokens: Math.min(entry?.completionLimit || 4096, 4096),
        ...(entry?.reasoningEffort ? { reasoning: { effort: "low" } } : {})
    };
}

function rate(value) {
    if (value == null || value === "") return null;
    const price = Number(value) * 1_000_000;
    return Number.isFinite(price) && price >= 0 ? Number(price.toPrecision(12)) : null;
}

function catalogEntry(model) {
    const { id, architecture } = model;
    if (typeof id !== "string" || !id.includes("/") || id.endsWith(":batch") || id.startsWith("typesafe/jev-")
        || !architecture?.input_modalities?.includes("text") || !architecture.output_modalities?.includes("text")) return null;
    return {
        id,
        name: typeof model.name === "string" ? model.name : id,
        provider: id.split("/")[0],
        description: typeof model.description === "string" ? model.description.slice(0, 1000) : "",
        context: Number.isSafeInteger(model.context_length) ? model.context_length : null,
        completionLimit: Number.isSafeInteger(model.top_provider?.max_completion_tokens) ? model.top_provider.max_completion_tokens : null,
        created: typeof model.created === "number" ? model.created : 0,
        inputRate: rate(model.pricing?.prompt),
        outputRate: rate(model.pricing?.completion),
        structured: model.supported_parameters?.includes("structured_outputs") === true,
        json: model.supported_parameters?.includes("response_format") === true,
        reasoningEffort: model.supported_parameters?.includes("reasoning_effort") === true,
        image: architecture.input_modalities.includes("image"),
        tools: model.supported_parameters?.includes("tools") === true
    };
}

export class ModelCatalog {
    constructor(fetcher = fetch) {
        this.fetcher = fetcher;
    }

    async lookup(id) {
        // A missing catalog entry must not prevent use of a manually entered ID.
        return this.list().then(({ models }) => models.find(model => model.id === id), () => null);
    }

    async list() {
        if (this.cached && Date.now() - this.cached.fetchedAt < ttl) return this.cached;
        this.pending ??= this.refresh().finally(() => { this.pending = null; });
        return this.pending;
    }

    async refresh() {
        try {
            const response = await this.fetcher(url, { signal: AbortSignal.timeout(8000), redirect: "error" });
            if (!response.ok) throw new Error("OpenRouter catalog request failed");
            const { data } = await response.json();
            const models = data.map(catalogEntry).filter(Boolean);
            if (!models.length) throw new Error("No compatible models");
            this.cached = { models, fetchedAt: Date.now() };
            return this.cached;
        } catch (error) {
            if (this.cached) return { ...this.cached, stale: true };
            throw error;
        }
    }
}
