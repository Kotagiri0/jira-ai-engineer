import { sanitizeUrl } from "../util/secrets.js";

export class SieError extends Error {
    /**
     * @param {string} message message
     * @param {{kind:string, retryable?:boolean, status?:number}} details error details
     */
    constructor(message, details) {
        super(message);
        this.name = "SieError";
        this.kind = details.kind;
        this.retryable = Boolean(details.retryable);
        this.status = details.status ?? null;
    }
}

/**
 * @param {number} ms delay
 * @returns {Promise<void>} resolved after delay
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Real SIE Score API client (`POST /v1/score/:model`). Handles bearer auth,
 * timeouts, bounded retries and strict response/candidate validation.
 */
export class SieClient {
    /**
     * @param {{base_url:string, api_key?:string, model:string, timeout_ms?:number, retries?:number, max_candidates?:number, max_document_chars?:number}} config SIE config
     */
    constructor(config) {
        this.baseUrl = config.base_url.replace(/\/+$/, "");
        this.apiKey = config.api_key ?? "";
        this.model = config.model;
        this.timeoutMs = config.timeout_ms ?? 15000;
        this.retries = config.retries ?? 2;
        this.maxCandidates = config.max_candidates ?? 30;
        this.maxDocumentChars = config.max_document_chars ?? 1200;
    }

    /**
     * @returns {"ready"|"blocked"} readiness based on explicit credentials
     */
    readiness() {
        if (!this.baseUrl || !this.model) return "blocked";
        if (!this.apiKey && !/localhost|127\.0\.0\.1/.test(this.baseUrl)) return "blocked";
        return "ready";
    }

    /**
     * @returns {string} reason readiness is blocked
     */
    blockedReason() {
        if (!this.baseUrl) return "SIE_BASE_URL is not configured";
        if (!this.model) return "SIE_RERANK_MODEL is not configured";
        if (!this.apiKey && !/localhost|127\.0\.0\.1/.test(this.baseUrl)) return "SIE_API_KEY is not set";
        return "";
    }

    /**
     * Score candidates against a query. Retries only transient failures.
     * @param {string} query query text
     * @param {{id:string,text:string}[]} items candidate documents
     * @returns {Promise<{model:string, scores:{item_id:string,score:number,rank:number}[], durationMs:number, attempts:number, httpStatus:number}>} scores
     */
    async score(query, items) {
        if (!Array.isArray(items) || items.length === 0) {
            throw new SieError("SIE score requires at least one item.", { kind: "invalid_request" });
        }
        if (items.length > this.maxCandidates) {
            throw new SieError(`Too many SIE items: ${items.length} > ${this.maxCandidates}.`, { kind: "invalid_request" });
        }
        const payload = {
            query: { text: String(query).slice(0, 4000) },
            items: items.map(item => ({
                id: item.id,
                text: String(item.text).slice(0, this.maxDocumentChars)
            }))
        };
        const encodedModel = this.model.split("/").map(encodeURIComponent).join("/");
        const url = `${this.baseUrl}/v1/score/${encodedModel}`;
        const started = Date.now();
        let lastError;

        for (let attempt = 0; attempt <= this.retries; attempt += 1) {
            try {
                const response = await fetch(url, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Accept: "application/json",
                        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {})
                    },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(this.timeoutMs)
                });
                if (!response.ok) {
                    const body = (await response.text()).slice(0, 500);
                    const retryable = response.status === 429 || response.status >= 500;
                    const error = new SieError(`SIE HTTP ${response.status} from ${sanitizeUrl(this.baseUrl)}: ${body.replace(/\s+/g, " ")}`, {
                        kind: response.status === 401 || response.status === 403 ? "auth" : "http",
                        retryable,
                        status: response.status
                    });
                    if (retryable && attempt < this.retries) {
                        lastError = error;
                        await sleep(300 * 2 ** attempt);
                        continue;
                    }
                    throw error;
                }
                const json = await response.json();
                return {
                    ...validateScoreResponse(json, items),
                    durationMs: Date.now() - started,
                    attempts: attempt + 1,
                    httpStatus: response.status
                };
            } catch (error) {
                if (error instanceof SieError) {
                    if (error.retryable && attempt < this.retries) {
                        lastError = error;
                        await sleep(300 * 2 ** attempt);
                        continue;
                    }
                    throw error;
                }
                const isTimeout = error.name === "TimeoutError" || error.name === "AbortError";
                const wrapped = new SieError(
                    isTimeout ? `SIE request timed out after ${this.timeoutMs} ms.` : `SIE network error: ${error.message}`,
                    { kind: isTimeout ? "timeout" : "network", retryable: true }
                );
                if (attempt < this.retries) {
                    lastError = wrapped;
                    await sleep(300 * 2 ** attempt);
                    continue;
                }
                throw wrapped;
            }
        }
        throw lastError ?? new SieError("SIE score failed.", { kind: "unknown" });
    }

    /**
     * One-shot live probe that never throws. Records the real HTTP status, so a
     * missing key is evidenced by the server's 401 rather than assumed.
     * @param {{allowUnauthenticated?:boolean}} [options] probe options
     * @returns {Promise<{ok:boolean,httpStatus:number|null,error:string|null,model:string,base_url:string}>} probe result
     */
    async probe(options = {}) {
        const encodedModel = this.model.split("/").map(encodeURIComponent).join("/");
        const url = `${this.baseUrl}/v1/score/${encodedModel}`;
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json",
                    ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {})
                },
                body: JSON.stringify({ query: { text: "optional chaining" }, items: [{ id: "probe", text: "yield* obj?.items" }] }),
                signal: AbortSignal.timeout(this.timeoutMs)
            });
            return {
                ok: response.ok,
                httpStatus: response.status,
                error: response.ok ? null : `HTTP ${response.status}`,
                model: this.model,
                base_url: sanitizeUrl(this.baseUrl)
            };
        } catch (error) {
            return {
                ok: false,
                httpStatus: null,
                error: error.name === "TimeoutError" ? "timeout" : error.message,
                model: this.model,
                base_url: sanitizeUrl(this.baseUrl)
            };
        }
    }
}

/**
 * Validate that SIE returned exactly one finite score for every candidate id.
 * @param {any} json response body
 * @param {{id:string}[]} items sent items
 * @returns {{model:string, scores:{item_id:string,score:number,rank:number}[]}} validated scores
 */
export function validateScoreResponse(json, items) {
    if (!json || !Array.isArray(json.scores)) {
        throw new SieError("SIE response has no scores array.", { kind: "invalid_response" });
    }
    const expected = new Set(items.map(item => item.id));
    const seen = new Set();
    const scores = [];
    for (const entry of json.scores) {
        const id = String(entry?.item_id ?? "");
        const score = Number(entry?.score);
        if (!expected.has(id)) {
            throw new SieError(`SIE returned an unknown item id: ${id}`, { kind: "invalid_response" });
        }
        if (seen.has(id)) {
            throw new SieError(`SIE returned duplicate item id: ${id}`, { kind: "invalid_response" });
        }
        if (!Number.isFinite(score)) {
            throw new SieError(`SIE returned a non-finite score for ${id}.`, { kind: "invalid_response" });
        }
        seen.add(id);
        scores.push({ item_id: id, score, rank: Number(entry?.rank) });
    }
    if (seen.size !== expected.size) {
        throw new SieError(`SIE scored ${seen.size} of ${expected.size} candidates.`, { kind: "invalid_response" });
    }
    scores.sort((a, b) => b.score - a.score || a.item_id.localeCompare(b.item_id));
    scores.forEach((entry, index) => {
        entry.rank = index;
    });
    return { model: String(json.model ?? ""), scores };
}

/**
 * Rerank lexical candidates with SIE while preserving an auditable fallback.
 * @param {{client:SieClient, query:string, candidates:any[], fallback:"lexical"|"none"}} input rerank input
 * @returns {Promise<any>} rerank result with status and top-k movement
 */
export async function rerankCandidates(input) {
    const { client, query, candidates, fallback } = input;
    const before = candidates.map(candidate => candidate.path);
    if (candidates.length === 0) {
        return { status: "skipped", reason: "no lexical candidates", candidates, before, after: [], moved: 0 };
    }
    if (client.readiness() === "blocked") {
        const reason = client.blockedReason();
        if (fallback === "lexical") {
            return { status: "degraded", reason, candidates, before, after: before, moved: 0, model: client.model };
        }
        throw new SieError(reason, { kind: "missing_credentials" });
    }
    try {
        const response = await client.score(query, candidates.map(candidate => ({
            id: candidate.id,
            text: `${candidate.path}\n${candidate.snippet}`
        })));
        const byId = new Map(response.scores.map(entry => [entry.item_id, entry]));
        const reranked = candidates
            .map(candidate => {
                const scored = byId.get(candidate.id);
                return {
                    ...candidate,
                    lexical_rank: candidate.rank,
                    sie_score: scored.score,
                    score: scored.score,
                    rank: scored.rank + 1
                };
            })
            .sort((a, b) => a.rank - b.rank);
        reranked.forEach((candidate, index) => {
            candidate.rank = index + 1;
        });
        const after = reranked.map(candidate => candidate.path);
        return {
            status: "ok",
            model: response.model || client.model,
            durationMs: response.durationMs,
            attempts: response.attempts,
            httpStatus: response.httpStatus,
            candidates: reranked,
            before,
            after,
            moved: after.filter((file, index) => file !== before[index]).length,
            top5_before: before.slice(0, 5),
            top5_after: after.slice(0, 5)
        };
    } catch (error) {
        if (!(error instanceof SieError) || fallback !== "lexical") {
            throw error;
        }
        return {
            status: "degraded",
            reason: `${error.kind}: ${error.message}`,
            candidates,
            before,
            after: before,
            moved: 0,
            model: client.model
        };
    }
}
