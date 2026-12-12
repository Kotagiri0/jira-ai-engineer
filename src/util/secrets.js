const SECRET_ENV_PATTERN = /(API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION|PRIVATE[_-]?KEY|^JAI_SHARED_)/i;
const VALUE_PATTERNS = [
    /sk-[A-Za-z0-9_-]{12,}/g,
    /gh[pousr]_[A-Za-z0-9]{20,}/g,
    /github_pat_[A-Za-z0-9_]{20,}/g,
    /AKIA[0-9A-Z]{16}/g,
    /Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi
];

/**
 * Collect values of environment variables whose names look secret. Values are
 * never returned to callers except as redaction needles.
 * @param {NodeJS.ProcessEnv} [env] environment
 * @returns {string[]} secret values long enough to redact
 */
export function secretValues(env = process.env) {
    return Object.entries(env)
        .filter(([key, value]) => SECRET_ENV_PATTERN.test(key) && typeof value === "string" && value.length >= 6)
        .map(([, value]) => value);
}

/**
 * Redact configured secret values and common token shapes from arbitrary text.
 * @param {string} text untrusted text
 * @param {NodeJS.ProcessEnv} [env] environment
 * @returns {string} redacted text
 */
export function redact(text, env = process.env) {
    if (typeof text !== "string" || text.length === 0) {
        return text;
    }
    let output = text;
    for (const secret of secretValues(env)) {
        output = output.split(secret).join("[REDACTED]");
    }
    for (const pattern of VALUE_PATTERNS) {
        output = output.replace(pattern, "[REDACTED]");
    }
    return output;
}

/**
 * Environment for spawned checks and git: drop credentials and provider keys.
 * This is a deliberately small allowlist rather than a denylist.
 * @param {NodeJS.ProcessEnv} [env] source environment
 * @returns {Record<string,string>} scrubbed environment
 */
export function scrubbedEnv(env = process.env) {
    const allowed = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "SHELL", "USER", "LOGNAME", "TERM", "CI", "NO_COLOR", "FORCE_COLOR", "npm_config_cache"];
    const output = {};
    for (const key of allowed) {
        if (typeof env[key] === "string") {
            output[key] = env[key];
        }
    }
    if (!output.HOME && typeof env.DSH_HOME === "string") {
        output.HOME = env.DSH_HOME;
    }
    output.NODE_ENV = "test";
    return output;
}

/**
 * Remove credentials embedded in a URL for logging.
 * @param {string} url URL
 * @returns {string} URL without userinfo, query or fragment
 */
export function sanitizeUrl(url) {
    try {
        const parsed = new URL(url);
        parsed.username = "";
        parsed.password = "";
        parsed.search = "";
        parsed.hash = "";
        return parsed.toString();
    } catch {
        return "[invalid-url]";
    }
}
