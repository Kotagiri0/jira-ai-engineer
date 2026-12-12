import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "./util/fsx.js";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Only the repository name crosses the panel/worker boundary. Never forward a
// user-supplied Git URL, credential, local path or transport option to a worker.
export function githubRepository(value) {
    if (typeof value !== "string") return null;
    const slug = value.trim().replace(/^(?:https:\/\/github\.com\/|git@github\.com:)/i, "")
        .replace(/\/$/, "").replace(/\.git$/i, "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i.test(slug)
        || /\/(?:\.|\.\.)$|\.git$/i.test(slug)) return null;
    return slug;
}

function selectSource(repo, value) {
    const repository = githubRepository(value);
    if (!repository) throw new Error("Enter a GitHub repository as owner/repo or https://github.com/owner/repo.");
    const remote = `https://github.com/${repository}`;
    if (githubRepository(repo.upstream_url)?.toLowerCase() !== repository.toLowerCase()) {
        repo.upstream_url = `${remote}.git`;
        // Keep the worker's existing mirror for its configured upstream.
        repo.mirror_path = path.join(`${repo.mirror_path}-github`, repository.toLowerCase());
    }
    repo.canonical_remote = remote;
}

/**
 * Deep merge plain objects; arrays are replaced.
 * @param {any} base base value
 * @param {any} override override value
 * @returns {any} merged value
 */
function deepMerge(base, override) {
    if (!isPlainObject(base) || !isPlainObject(override)) {
        return override === undefined ? base : override;
    }
    const output = { ...base };
    for (const [key, value] of Object.entries(override)) {
        output[key] = deepMerge(base[key], value);
    }
    return output;
}

/**
 * @param {any} value candidate
 * @returns {boolean} true for a plain object
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse a positive integer environment value.
 * @param {string|undefined} value raw value
 * @param {number} fallback default
 * @returns {number} integer
 */
function intEnv(value, fallback) {
    const parsed = Number.parseInt(value ?? "", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Load configuration from config/default.json, optional config/local.json,
 * then environment overrides. Secret values stay in memory only.
 * @param {{root?: string, env?: NodeJS.ProcessEnv, sourceRepository?: string}} [options] loader options
 * @returns {any} resolved configuration
 */
export function loadConfig(options = {}) {
    const root = path.resolve(options.root ?? PROJECT_ROOT);
    const env = options.env ?? process.env;
    const defaults = readJson(path.join(root, "config", "default.json"));
    const localPath = path.join(root, "config", "local.json");
    const local = fs.existsSync(localPath) ? readJson(localPath) : {};
    const config = deepMerge(defaults, local);

    config.root = root;
    config.env = env;

    config.runtime.root = path.resolve(root, config.runtime.root);
    config.repo.mirror_path = path.resolve(root, config.repo.mirror_path);
    config.workspace.root = path.resolve(root, config.workspace.root);

    if (env.JAI_RUNTIME_ROOT) config.runtime.root = path.resolve(env.JAI_RUNTIME_ROOT);
    if (env.JAI_MIRROR_PATH) config.repo.mirror_path = path.resolve(env.JAI_MIRROR_PATH);
    if (options.sourceRepository != null) selectSource(config.repo, options.sourceRepository);
    if (env.JAI_WORKSPACE_ROOT) config.workspace.root = path.resolve(env.JAI_WORKSPACE_ROOT);
    if (env.JAI_PORT) config.server.port = intEnv(env.JAI_PORT, config.server.port);
    if (env.JAI_HOST) config.server.host = env.JAI_HOST;

    if (env.SIE_ENABLED) config.sie.enabled = !/^(0|false|no)$/i.test(env.SIE_ENABLED);
    if (env.SIE_BASE_URL) config.sie.base_url = env.SIE_BASE_URL;
    if (env.SIE_RERANK_MODEL) config.sie.model = env.SIE_RERANK_MODEL;
    if (env.SIE_TIMEOUT_MS) config.sie.timeout_ms = intEnv(env.SIE_TIMEOUT_MS, config.sie.timeout_ms);
    if (env.SIE_MAX_CANDIDATES) config.sie.max_candidates = intEnv(env.SIE_MAX_CANDIDATES, config.sie.max_candidates);
    config.sie.api_key = env.SIE_API_KEY ?? "";

    if (env.LLM_MODE) config.llm.mode = env.LLM_MODE.toLowerCase();
    if (env.LLM_BASE_URL) config.llm.base_url = env.LLM_BASE_URL;
    if (env.LLM_MODEL) config.llm.model = env.LLM_MODEL;
    if (env.LLM_TIMEOUT_MS) config.llm.timeout_ms = intEnv(env.LLM_TIMEOUT_MS, config.llm.timeout_ms);
    if (env.LLM_RESPONSE_FORMAT) config.llm.response_format = env.LLM_RESPONSE_FORMAT;
    if (env.LLM_PATCH_FORMAT) config.llm.patch_format = env.LLM_PATCH_FORMAT;
    config.llm.api_key = env.LLM_API_KEY ?? env.OPENAI_API_KEY ?? "";

    if (env.GITHUB_MODE) config.github.mode = env.GITHUB_MODE.toLowerCase();
    if (env.GITHUB_API_URL) config.github.api_url = env.GITHUB_API_URL;
    if (env.GITHUB_REPOSITORY) config.github.allowed_repository = env.GITHUB_REPOSITORY;
    config.github.token = env.GITHUB_TOKEN ?? "";

    config.npmCache = path.join(root, ".npm-cache");
    config.varRoot = config.runtime.root;
    config.runsRoot = path.join(config.varRoot, "runs");
    config.tmpRoot = path.join(config.varRoot, "tmp");
    config.projectRoot = root;
    return config;
}

/**
 * Configuration view safe for logs, status UI and artifacts.
 * @param {any} config resolved configuration
 * @returns {any} public view
 */
export function publicConfig(config) {
    return {
        project: config.project,
        repo: {
            upstream_url: config.repo.upstream_url,
            mirror_path: path.relative(config.root, config.repo.mirror_path),
            canonical_remote: config.repo.canonical_remote,
            default_branch: config.repo.default_branch
        },
        workspace: config.workspace,
        checks: config.checks,
        sie: {
            enabled: config.sie.enabled,
            base_url: config.sie.base_url,
            model: config.sie.model,
            timeout_ms: config.sie.timeout_ms,
            retries: config.sie.retries,
            max_candidates: config.sie.max_candidates,
            fallback: config.sie.fallback,
            api_key_present: Boolean(config.sie.api_key)
        },
        llm: {
            mode: config.llm.mode,
            base_url: config.llm.base_url,
            model: config.llm.model,
            response_format: config.llm.response_format ?? "json_object",
            patch_format: config.llm.patch_format ?? "diff",
            timeout_ms: config.llm.timeout_ms,
            max_repair_cycles: config.llm.max_repair_cycles,
            api_key_present: Boolean(config.llm.api_key)
        },
        github: {
            mode: config.github.mode,
            api_url: config.github.api_url,
            allowed_repository: config.github.allowed_repository,
            base_branch: config.github.base_branch,
            token_present: Boolean(config.github.token)
        },
        server: config.server
    };
}

/**
 * Human-readable execution mode. `fixture` is never hidden in reports.
 * @param {any} config resolved configuration
 * @returns {{llm: string, sie: string}} mode labels
 */
export function executionModes(config) {
    return {
        llm: config.llm.mode === "live" ? "live" : "fixture",
        sie: !config.sie.enabled
            ? "disabled"
            : config.sie.api_key || /localhost|127\.0\.0\.1/.test(config.sie.base_url)
              ? "live"
              : "degraded (no SIE_API_KEY)"
    };
}
