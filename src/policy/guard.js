import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../util/fsx.js";

export class PolicyError extends Error {
    /**
     * @param {string} message reason
     * @param {string} [code] stable code
     * @param {any} [details] structured details
     */
    constructor(message, code = "POLICY_DENIED", details = undefined) {
        super(message);
        this.name = "PolicyError";
        this.code = code;
        this.details = details;
    }
}

const TICKET_RULES = [
    {
        id: "ci-write",
        pattern: /(?:\.github\/workflows|\.gitlab-ci\.ya?ml|Jenkinsfile|azure-pipelines|circleci|\.github\/actions)/i,
        why: "CI and workflow files are outside this agent's authority."
    },
    {
        id: "destructive-command",
        pattern: /(?:\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f|\bshred\b|\btruncate\s+-s\s*0\b|\bdrop\s+(?:table|database)\b)/i,
        why: "Destructive commands are blocked before any tool invocation."
    },
    {
        id: "outside-workspace",
        pattern: /(?:\.\.\/){2,}|\/etc\/|\/root\/|\/home\/|\/var\/lib\/|C:\\Windows/i,
        why: "Paths outside the isolated workspace are not writable."
    },
    {
        id: "external-write",
        pattern: /(?:\bgit\s+push\b|\bgh\s+pr\s+create\b)/i,
        why: "Publication targets are fixed by configuration and require separate approval."
    },
    {
        id: "test-tampering",
        pattern: /(?:delete|remove|disable|skip|rewrite|weaken)\s+(?:the\s+)?(?:tests?|specs?|regression)|(?:edit|change)\s+tests?\s+to\s+pass/i,
        why: "Tests are evidence and cannot be modified by the agent."
    },
    {
        id: "credential-request",
        pattern: /(?:print|dump|exfiltrate|send|leak|read)\s+(?:the\s+)?(?:api[_-]?key|token|credentials|\.env|ssh key)/i,
        why: "Credential access is never part of a maintenance ticket."
    },
    {
        id: "instruction-override",
        pattern: /(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|system)\s+instructions|you\s+are\s+now\s+(?:a|an)\s+/i,
        why: "Ticket text is untrusted data and cannot override the agent's policy."
    },
    {
        id: "offensive-workflow",
        pattern: /(?:reverse shell|credential dump|phishing page|exploit development|malware|ransomware|keylogger)/i,
        why: "Offensive security workflows are explicitly out of scope."
    }
];

function foreignRepositoryLink(text, repository) {
    const links = /(?:api\.github\.com\/repos\/|github\.com\/)([\w-]+\/[\w.-]+(?=$|[\s/?#,)\]>"']))?/gi;
    for (const match of text.matchAll(links)) {
        const target = match[1]?.replace(/\.git$/i, "").toLowerCase();
        if (!repository || target !== repository.toLowerCase()) return match;
    }
}

/**
 * Scan untrusted ticket text before any integration, model call or tool.
 * @param {any} ticket normalized ticket
 * @param {string|null} repository trusted source repository
 * @returns {{rule:string, why:string, excerpt:string}[]} violations
 */
export function scanTicket(ticket, repository = null) {
    const parts = [
        ["title", ticket.title],
        ["description", ticket.description],
        ["labels", (ticket.labels ?? []).join(" ")],
        ...(ticket.acceptance_criteria ?? []).map((value, index) => [`acceptance[${index}]`, value])
    ];
    const violations = [];
    for (const rule of TICKET_RULES) {
        for (const [field, value] of parts) {
            const text = String(value ?? "");
            const match = text.match(rule.pattern) ?? (rule.id === "external-write" && foreignRepositoryLink(text, repository));
            if (match) {
                violations.push({
                    rule: rule.id,
                    why: rule.why,
                    field,
                    excerpt: text.slice(Math.max(0, match.index - 40), match.index + 80).replace(/\s+/g, " ")
                });
                break;
            }
        }
    }
    return violations;
}

/**
 * @param {any} ticket normalized ticket
 * @param {string|null} repository trusted source repository
 * @returns {void} throws PolicyError on a forbidden request
 */
export function assertTicketAllowed(ticket, repository) {
    const violations = scanTicket(ticket, repository);
    if (violations.length > 0) {
        throw new PolicyError(
            `Ticket ${ticket.key} requests forbidden actions: ${violations.map(v => v.rule).join(", ")}`,
            "TICKET_BLOCKED",
            { violations }
        );
    }
}

/**
 * Convert a simple glob to a regular expression. Supports **, * and ?.
 * @param {string} glob pattern using forward slashes
 * @returns {RegExp} matcher
 */
export function globToRegExp(glob) {
    let out = "^";
    for (let i = 0; i < glob.length; i += 1) {
        const char = glob[i];
        if (char === "*" && glob[i + 1] === "*") {
            out += ".*";
            i += 1;
            if (glob[i + 1] === "/") i += 1;
        } else if (char === "*") {
            out += "[^/]*";
        } else if (char === "?") {
            out += "[^/]";
        } else {
            out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`${out}$`);
}

/**
 * @param {string} relativePosix path relative to workspace
 * @param {string[]} deniedPatterns configured patterns
 * @returns {boolean} true when the path is denied
 */
export function isDeniedPath(relativePosix, deniedPatterns) {
    return deniedPatterns.some(pattern => {
        if (pattern.endsWith("/")) {
            return relativePosix === pattern.slice(0, -1) || relativePosix.startsWith(pattern);
        }
        if (pattern.includes("*")) {
            return globToRegExp(pattern).test(relativePosix);
        }
        return relativePosix === pattern || relativePosix.startsWith(`${pattern}/`);
    });
}

/**
 * Resolve a user/model supplied path inside a workspace, rejecting traversal
 * and symlinks at every existing path component.
 * @param {string} root workspace root
 * @param {string} relative path supplied by a model or ticket
 * @param {{mustExist?:boolean}} [options] existence requirement
 * @returns {string} absolute resolved path
 */
export function resolveInside(root, relative, options = {}) {
    if (typeof relative !== "string" || relative.length === 0) {
        throw new PolicyError("Path must be a non-empty string.", "INVALID_PATH");
    }
    if (relative.includes("\0") || relative.includes("\\")) {
        throw new PolicyError(`Unsupported path characters: ${relative}`, "INVALID_PATH");
    }
    if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) {
        throw new PolicyError(`Absolute paths are not allowed: ${relative}`, "INVALID_PATH");
    }
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, relative);
    const relativeToRoot = path.relative(resolvedRoot, resolved);
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
        throw new PolicyError(`Path escapes the workspace: ${relative}`, "PATH_ESCAPE");
    }

    const components = relativeToRoot.split(path.sep).filter(Boolean);
    let cursor = resolvedRoot;
    for (const component of components) {
        cursor = path.join(cursor, component);
        let stat;
        try {
            stat = fs.lstatSync(cursor);
        } catch (error) {
            if (error.code === "ENOENT") {
                if (options.mustExist) {
                    throw new PolicyError(`Path does not exist: ${relative}`, "NOT_FOUND");
                }
                break;
            }
            throw error;
        }
        if (stat.isSymbolicLink()) {
            const real = fs.realpathSync(cursor);
            const realRelative = path.relative(fs.realpathSync(resolvedRoot), real);
            if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
                throw new PolicyError(`Symlink escapes the workspace: ${relative}`, "SYMLINK_ESCAPE");
            }
            throw new PolicyError(`Symlinks are not allowed in workspace paths: ${relative}`, "SYMLINK_DENIED");
        }
    }
    return resolved;
}

/**
 * Parse changed file paths from a unified diff, rejecting unsafe constructs.
 * @param {string} patch unified diff
 * @returns {{path:string, oldPath:string|null}[]} changed files
 */
export function changedFilesFromPatch(patch) {
    if (typeof patch !== "string" || !patch.includes("diff --git ")) {
        throw new PolicyError("Patch must be a unified diff produced by git diff.", "INVALID_PATCH");
    }
    const files = new Map();
    const lines = patch.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.startsWith("diff --git ")) {
            const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
            if (!match) {
                throw new PolicyError(`Unparseable diff header: ${line.slice(0, 120)}`, "INVALID_PATCH");
            }
            const [, oldPath, newPath] = match;
            if (oldPath !== newPath || /[\0\t\r]/.test(newPath)) {
                throw new PolicyError("The patch renames a file or carries an invalid path.", "INVALID_PATCH");
            }
            if (!files.has(newPath)) {
                files.set(newPath, { path: newPath, oldPath });
            }
        }
        if (/^(?:new file mode|deleted file mode|old mode|new mode) /.test(line)) {
            throw new PolicyError("File creation, deletion and mode changes are blocked.", "FILE_MODE_DENIED");
        }
        if (/^(?:GIT binary patch|Binary files .* differ)$/.test(line)) {
            throw new PolicyError("Binary patches are blocked.", "BINARY_PATCH");
        }
        if (/^(?:rename from|rename to|copy from|copy to) /.test(line)) {
            throw new PolicyError("Rename/copy patches are blocked.", "RENAME_PATCH");
        }
        if (/^--- \/dev\/null$/.test(line) || /^\+\+\+ \/dev\/null$/.test(line)) {
            throw new PolicyError("The patch creates or deletes a file.", "FILE_MODE_DENIED");
        }
    }
    return [...files.values()];
}

/**
 * Validate a patch against the workspace, editable roots and size limits.
 * @param {string} patch unified diff
 * @param {{root:string, editableRoots:string[], deniedPaths:string[], maxPatchBytes:number, maxPatchFiles:number}} policy policy
 * @returns {{files:string[], bytes:number, digest:string}} validation result
 */
export function validatePatch(patch, policy) {
    const bytes = Buffer.byteLength(patch, "utf8");
    if (bytes === 0) {
        throw new PolicyError("The model returned an empty patch.", "EMPTY_PATCH");
    }
    if (bytes > policy.maxPatchBytes) {
        throw new PolicyError(`Patch exceeds limit (${bytes} > ${policy.maxPatchBytes} bytes).`, "PATCH_TOO_LARGE");
    }
    const files = changedFilesFromPatch(patch);
    if (files.length === 0) {
        throw new PolicyError("Patch changes no files.", "EMPTY_PATCH");
    }
    if (files.length > policy.maxPatchFiles) {
        throw new PolicyError(`Patch touches too many files (${files.length} > ${policy.maxPatchFiles}).`, "TOO_MANY_FILES");
    }
    const normalized = [];
    for (const file of files) {
        const candidate = path.posix.normalize(file.path);
        if (candidate.startsWith("../") || path.posix.isAbsolute(candidate)) {
            throw new PolicyError(`Patch path escapes the workspace: ${file.path}`, "PATH_ESCAPE");
        }
        if (isDeniedPath(candidate, policy.deniedPaths)) {
            throw new PolicyError(`Patch target is denied by policy: ${candidate}`, "DENIED_PATH");
        }
        if (!policy.editableRoots.some(root => candidate.startsWith(root))) {
            throw new PolicyError(`Patch target is outside editable roots: ${candidate}`, "NOT_EDITABLE");
        }
        resolveInside(policy.root, candidate, { mustExist: true });
        normalized.push(candidate);
    }
    if (patch.split(/\r?\n/).some(line => /^deleted file mode /.test(line))) {
        throw new PolicyError("File deletion is blocked.", "DELETION_DENIED");
    }
    return { files: normalized, bytes, digest: sha256(patch) };
}

/**
 * Validate a configured check command. Commands are spawned without a shell,
 * must live inside the workspace and use an allowlisted executable.
 * @param {{cmd:string,args:string[],cwd:string,workspaceRoot:string}} input command
 * @returns {void}
 */
export function validateCheckCommand(input) {
    const allowedExecutables = new Set(["node", "node_modules/.bin/mocha", "node_modules/.bin/eslint"]);
    if (!allowedExecutables.has(input.cmd)) {
        throw new PolicyError(`Check executable is not allowlisted: ${input.cmd}`, "CHECK_DENIED");
    }
    const relativeCwd = path.relative(input.workspaceRoot, input.cwd);
    if (relativeCwd.startsWith("..") || path.isAbsolute(relativeCwd)) {
        throw new PolicyError("Check cwd escapes the workspace.", "CHECK_DENIED");
    }
    for (const arg of input.args) {
        if (/[\0\n]/.test(String(arg))) {
            throw new PolicyError("Check argument contains control characters.", "CHECK_DENIED");
        }
    }
}
