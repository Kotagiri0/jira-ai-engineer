import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { githubRepository } from "../config.js";
import { ensureDir, readFileLimited, sha256 } from "../util/fsx.js";
import { redact, scrubbedEnv } from "../util/secrets.js";
import { PolicyError, resolveInside } from "../policy/guard.js";

/**
 * @typedef {{code:number|null, stdout:string, stderr:string, durationMs:number, timedOut:boolean}} CommandResult
 */

/**
 * Run a command without a shell and with a hard timeout.
 * @param {string} cmd executable
 * @param {string[]} args arguments
 * @param {{cwd:string, env?:NodeJS.ProcessEnv, timeoutMs?:number, maxBuffer?:number, input?:string}} options options
 * @returns {CommandResult} result
 */
export function runProcess(cmd, args, options) {
    const started = Date.now();
    const result = spawnSync(cmd, args, {
        cwd: options.cwd,
        env: options.env ?? scrubbedEnv(),
        timeout: options.timeoutMs ?? 120000,
        maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
        input: options.input,
        encoding: "utf8",
        shell: false
    });
    return {
        code: result.status,
        stdout: redact(result.stdout ?? ""),
        stderr: redact(result.stderr ?? ""),
        durationMs: Date.now() - started,
        timedOut: result.error?.code === "ETIMEDOUT"
    };
}

/**
 * Run git and fail on a non-zero exit code unless allowFailure is set.
 * @param {string} cwd working directory
 * @param {string[]} args git arguments
 * @param {{timeoutMs?:number, allowFailure?:boolean, env?:NodeJS.ProcessEnv, input?:string}} [options] options
 * @returns {CommandResult} result
 */
export function git(cwd, args, options = {}) {
    const result = runProcess("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd,
        env: options.env,
        input: options.input,
        timeoutMs: options.timeoutMs ?? 120000
    });
    if (result.code !== 0 && !options.allowFailure) {
        throw new Error(`git ${args.join(" ")} failed (${result.code}): ${result.stderr.slice(-800)}`);
    }
    return result;
}

// Shallow fetches for different pins still rewrite the same .git/shallow file.
// Publish a nonempty directory atomically so only one process can fetch. A unique
// marker lets waiters recover an abandoned lock without unlinking a new owner's.
function withMirrorWriter(mirror, write) {
    const lock = path.join(mirror, ".git", "jai-fetch.lock");
    const staging = fs.mkdtempSync(lock + "-");
    const owner = path.basename(staging);
    const marker = path.join(staging, owner);
    // Outlast all three fetch attempts, including waits on Git's own shallow.lock.
    const timeout = 22 * 60_000;
    const deadline = Date.now() + timeout;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    try {
        fs.writeFileSync(marker, "");
        for (;;) {
            try {
                const now = new Date();
                fs.utimesSync(marker, now, now);
                fs.renameSync(staging, lock);
                break;
            } catch (error) {
                if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
            }
            try {
                const [holder] = fs.readdirSync(lock);
                if (holder?.startsWith("jai-fetch.lock-")) {
                    const file = path.join(lock, holder);
                    if (Date.now() - fs.statSync(file).mtimeMs > timeout) {
                        fs.unlinkSync(file);
                        continue;
                    }
                }
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
            if (Date.now() >= deadline) throw new Error("Timed out waiting for the Git mirror to finish fetching.");
            Atomics.wait(wait, 0, 0, 100);
        }
    } catch (error) {
        fs.rmSync(staging, { recursive: true, force: true });
        throw error;
    }
    try {
        return write();
    } finally {
        fs.rmSync(path.join(lock, owner), { force: true });
        try {
            fs.rmdirSync(lock);
        } catch (error) {
            // A waiter may have already replaced the empty directory.
            if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
        }
    }
}

// Retry only the download, before creating any worktree or running checks.
function fetchObjects(mirror, baseSha, repository, missing) {
    const source = missing ? ["--stdin", "origin"] : ["--depth=1", "--no-filter", "origin", `${baseSha}:refs/jai/pins/${baseSha}`];
    const transient = /connection (?:reset|refused|timed out)|recv failure|early eof|remote end hung up|unexpected disconnect|could not resolve host|http\/2 stream|tls connection was non-properly terminated|(?:error|http)\s*(?::|code=)?\s*(?:408|429|5\d\d)\b/i;
    for (let attempt = 1; attempt <= 3; attempt++) {
        const result = git(mirror, ["-c", "http.version=HTTP/1.1", "fetch", "--no-tags",
            "--no-recurse-submodules", "--no-write-fetch-head", ...source], {
            input: missing?.join("\n"), allowFailure: true, timeoutMs: 180000
        });
        if (result.code === 0) return;
        const target = `${baseSha} from ${repository ?? "the upstream"}`;
        if (/cannot lock ref|shallow\.lock|shallow file has changed/i.test(result.stderr)) {
            // Another fetch may have installed this exact pin while we waited.
            const deadline = Date.now() + 180000;
            while (fs.existsSync(path.join(mirror, ".git", "shallow.lock")) && Date.now() < deadline) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
            }
            const pin = git(mirror, ["rev-parse", "--verify", `refs/jai/pins/${baseSha}`], { allowFailure: true });
            if (!missing && pin.stdout.trim() === baseSha) return;
            if (attempt === 3) throw new Error(`The mirror is still busy while fetching ${target}.`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 + Math.random() * 500);
            continue;
        }
        if (!result.timedOut && !transient.test(result.stderr)) {
            throw new Error(`Could not fetch the scenario's pinned commit ${target}. Check repository access and scenario compatibility.`);
        }
        if (attempt === 3) throw new Error(`Network interrupted while fetching ${target} after 3 attempts. Check the worker's connection and retry.`);
        // The job runs in a synchronous child process. The worker keeps renewing its lease.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 * attempt);
    }
}

/**
 * Ensure the local upstream mirror contains the complete pinned snapshot.
 * @param {any} config resolved configuration
 * @param {string} baseSha full commit SHA
 * @returns {string} mirror path
 */
export function ensureMirror(config, baseSha) {
    if (!/^[0-9a-f]{40}$/.test(baseSha)) throw new Error("The scenario must pin a full commit SHA.");
    const mirror = config.repo.mirror_path;
    const repository = githubRepository(config.repo.upstream_url);
    const gitDir = path.join(mirror, ".git");
    if (!fs.existsSync(gitDir)) {
        ensureDir(mirror);
        if (fs.readdirSync(mirror).length && !fs.existsSync(gitDir)) {
            throw new Error(`Mirror path exists but is not a git repository: ${mirror}`);
        }
        // Publish the configured Git directory atomically. Concurrent initializers
        // discard only their own temporary directory and validate the winner below.
        const staging = fs.mkdtempSync(mirror + ".init-");
        try {
            git(staging, ["init", "--quiet"]);
            git(staging, ["remote", "add", "origin", config.repo.upstream_url]);
            try {
                fs.renameSync(path.join(staging, ".git"), gitDir);
            } catch (error) {
                if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !fs.existsSync(gitDir)) throw error;
            }
        } finally {
            fs.rmSync(staging, { recursive: true, force: true });
        }
    }
    if (repository) {
        const origin = git(mirror, ["config", "--local", "--get", "remote.origin.url"], { allowFailure: true }).stdout;
        if (githubRepository(origin)?.toLowerCase() !== repository.toLowerCase()) {
            throw new Error(`The cached mirror does not match ${repository}. Check the worker's JAI_MIRROR_PATH.`);
        }
    }
    const hasCommit = () => git(mirror, ["cat-file", "-e", `${baseSha}^{commit}`], { allowFailure: true,
        env: { ...scrubbedEnv(), GIT_NO_LAZY_FETCH: "1" } }).code === 0;
    if (!hasCommit()) withMirrorWriter(mirror, () => {
        if (!hasCommit()) fetchObjects(mirror, baseSha, repository);
    });
    // Older workers used --filter=blob:none. Only inspect the pinned tree, never its history.
    if (git(mirror, ["config", "--get", "--bool", "remote.origin.promisor"], { allowFailure: true }).stdout.trim() === "true") {
        withMirrorWriter(mirror, () => {
            const objects = git(mirror, ["rev-list", "--objects", "--no-object-names", "--missing=print", `${baseSha}^{tree}`]);
            const missing = objects.stdout.split("\n").filter(line => line.startsWith("?")).map(line => line.slice(1));
            if (missing.length) fetchObjects(mirror, baseSha, repository, missing);
        });
    }
    const resolved = git(mirror, ["rev-parse", "--verify", `${baseSha}^{commit}`]).stdout.trim();
    if (resolved !== baseSha) {
        throw new Error(`Base SHA did not resolve to a commit: ${baseSha}`);
    }
    return mirror;
}

/**
 * Create an isolated worktree and a per-run branch.
 * @param {{config:any, baseSha:string, runId:string, branch:string, destination:string}} input worktree input
 * @returns {{worktree:string, baseSha:string, branch:string, statusClean:boolean}} created worktree
 */
export function createWorktree(input) {
    const { config, baseSha, runId, branch, destination } = input;
    const mirror = ensureMirror(config, baseSha);
    if (fs.existsSync(destination) && fs.readdirSync(destination).length > 0) {
        throw new Error(`Workspace already exists and is not empty: ${destination}`);
    }
    ensureDir(path.dirname(destination));
    git(mirror, ["worktree", "add", "--detach", destination, baseSha], { timeoutMs: 300000 });
    const switchResult = git(destination, ["switch", "-c", branch], { allowFailure: true });
    if (switchResult.code !== 0) {
        throw new Error(`Could not create run branch ${branch}: ${switchResult.stderr.slice(-500)}`);
    }
    const head = git(destination, ["rev-parse", "HEAD"]).stdout.trim();
    if (head !== baseSha) {
        throw new Error(`Worktree HEAD ${head} does not match base SHA ${baseSha}.`);
    }
    const status = git(destination, ["status", "--porcelain"]).stdout.trim();
    if (status.length > 0) {
        throw new Error(`Worktree is not clean after checkout: ${status.slice(0, 500)}`);
    }

    // Harness-only files live in .jai/ and must never leak into the agent diff.
    const excludePath = git(destination, ["rev-parse", "--git-path", "info/exclude"]).stdout.trim();
    const absoluteExclude = path.isAbsolute(excludePath) ? excludePath : path.join(destination, excludePath);
    ensureDir(path.dirname(absoluteExclude));
    const existing = fs.existsSync(absoluteExclude) ? fs.readFileSync(absoluteExclude, "utf8") : "";
    if (!existing.split(/\r?\n/).includes(".jai/")) {
        fs.appendFileSync(absoluteExclude, `${existing.endsWith("\n") || existing.length === 0 ? "" : "\n"}.jai/\n`);
    }
    return { worktree: destination, baseSha, branch, statusClean: true };
}

/**
 * Ensure runtime + dev node_modules are available for the upstream revision.
 * The install is cached by package.json hash and linked into the worktree.
 * @param {any} config resolved configuration
 * @param {string} worktree worktree path
 * @returns {{mode:"cached"|"installed", cacheKey:string, durationMs:number, nodeModules:boolean}} result
 */
export function ensureDependencies(config, worktree) {
    const packageJson = path.join(worktree, "package.json");
    if (!fs.existsSync(packageJson)) {
        return { mode: "cached", cacheKey: "none", durationMs: 0, nodeModules: false };
    }
    const cacheKey = sha256(fs.readFileSync(packageJson)).slice(0, 16);
    const defaultCache = path.join(config.root, ".work", "deps", cacheKey, "node_modules");
    const workspaceCache = path.join(config.workspace.root, ".deps", cacheKey, "node_modules");
    let cachedModules = fs.existsSync(workspaceCache) ? workspaceCache : defaultCache;
    const targetModules = path.join(worktree, "node_modules");
    const started = Date.now();

    const alreadyCached = fs.existsSync(cachedModules);
    if (!alreadyCached) {
        const install = runProcess(
            "npm",
            ["install", "--prefer-offline", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", config.npmCache],
            { cwd: worktree, timeoutMs: 900000, maxBuffer: 20 * 1024 * 1024 }
        );
        if (install.code !== 0) {
            throw new Error(`Dependency install failed (${install.code}): ${install.stderr.slice(-1200)}`);
        }
        if (!fs.existsSync(targetModules)) {
            throw new Error("Dependency install completed without node_modules.");
        }
        // A second local worker may finish the same install first. Only use a complete,
        // atomically renamed tree and leave the winner in place.
        for (const destination of [defaultCache, workspaceCache]) {
            cachedModules = destination;
            ensureDir(path.dirname(destination));
            try {
                fs.renameSync(targetModules, destination);
            } catch (error) {
                if (error.code === "EXDEV" && destination === defaultCache) continue;
                if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !fs.statSync(destination).isDirectory()) throw error;
            }
            break;
        }
    }
    if (fs.existsSync(targetModules) || fs.lstatSync(targetModules, { throwIfNoEntry: false })) {
        fs.rmSync(targetModules, { recursive: true, force: true });
    }
    fs.symlinkSync(cachedModules, targetModules, "dir");
    return {
        mode: alreadyCached ? "cached" : "installed",
        cacheKey,
        durationMs: Date.now() - started,
        nodeModules: true
    };
}

/**
 * Install the harness regression files into .jai/ (ignored by git).
 * @param {string} worktree worktree path
 * @param {Record<string,string>} files relative path -> content
 * @returns {string[]} installed paths
 */
export function installHarnessFiles(worktree, files) {
    const installed = [];
    for (const [relative, content] of Object.entries(files)) {
        if (!relative.startsWith(".jai/")) {
            throw new PolicyError(`Harness files must live under .jai/: ${relative}`, "HARNESS_PATH");
        }
        const target = path.join(worktree, relative);
        ensureDir(path.dirname(target));
        fs.writeFileSync(target, content, "utf8");
        installed.push(relative);
    }
    return installed;
}

/**
 * Read a tracked file from the base revision without following symlinks.
 * @param {string} worktree worktree path
 * @param {string} relative path
 * @param {number} maxBytes limit
 * @returns {string} content
 */
export function readTrackedFile(worktree, relative, maxBytes) {
    return readFileLimited(resolveInside(worktree, relative, { mustExist: true }), maxBytes);
}

/**
 * Produce the agent's tracked diff.
 * @param {string} worktree worktree path
 * @returns {{patch:string, files:string[], bytes:number, digest:string}} diff
 */
export function collectDiff(worktree) {
    git(worktree, ["add", "-N", "."], { allowFailure: true });
    const patch = git(worktree, ["diff", "--no-color", "--no-ext-diff", "--", "."]).stdout;
    const files = git(worktree, ["diff", "--name-only", "--", "."]).stdout.split("\n").filter(Boolean);
    return {
        patch,
        files,
        bytes: Buffer.byteLength(patch, "utf8"),
        digest: sha256(patch)
    };
}

/**
 * Apply a unified diff after policy validation, using git apply --check first.
 * @param {string} worktree worktree path
 * @param {string} patch unified diff
 * @param {string[]} expectedFiles policy-validated paths
 * @returns {{applied:boolean, checkOutput:string}} result
 */
export function applyPatch(worktree, patch, expectedFiles) {
    const options = { cwd: worktree, input: patch, timeoutMs: 60000 };
    const stats = runProcess("git", ["apply", "--numstat", "-z", "--recount", "-"], options);
    if (stats.code !== 0) {
        throw new PolicyError(`Patch is not a valid Git diff: ${stats.stderr.slice(-800)}`, "PATCH_APPLY_FAILED");
    }
    const paths = stats.stdout.split("\0").filter(Boolean).map(line => /^\d+\t\d+\t(.+)$/.exec(line)?.[1]);
    if (paths.length !== expectedFiles.length || new Set(paths).size !== paths.length
        || paths.some(file => !expectedFiles.includes(file))) {
        throw new PolicyError("Git diff targets differ from the policy-validated paths.", "PATCH_DENIED");
    }
    const check = runProcess("git", ["apply", "--check", "--recount", "--whitespace=nowarn", "-"], {
        cwd: worktree,
        input: patch,
        timeoutMs: 60000
    });
    if (check.code !== 0) {
        throw new PolicyError(`Patch does not apply cleanly: ${check.stderr.slice(-800)}`, "PATCH_APPLY_FAILED");
    }
    const apply = runProcess("git", ["apply", "--recount", "--whitespace=nowarn", "-"], {
        cwd: worktree,
        input: patch,
        timeoutMs: 60000
    });
    if (apply.code !== 0) {
        throw new PolicyError(`git apply failed: ${apply.stderr.slice(-800)}`, "PATCH_APPLY_FAILED");
    }
    return { applied: true, checkOutput: check.stderr.trim() };
}

/**
 * Turn exact replacements into an ordinary Git diff without writing to the worktree.
 * @param {{config:any, worktree:string, edits:any[], allowedFiles:string[]}} input proposed edits
 * @returns {string} patch for the regular policy and application checks
 */
export function patchFromEdits({ config, worktree, edits, allowedFiles }) {
    if (!Array.isArray(edits) || edits.length === 0 || edits.length > config.workspace.max_patch_files) {
        throw new PolicyError(`Return between 1 and ${config.workspace.max_patch_files} exact edits.`, "PATCH_APPLY_FAILED");
    }

    const files = new Map();
    for (const edit of edits) {
        if (!edit || !allowedFiles.includes(edit.path)) {
            throw new PolicyError("An exact edit targets a file outside the approved plan.", "PATCH_DENIED");
        }
        if (typeof edit.before !== "string" || !edit.before || typeof edit.after !== "string") {
            throw new PolicyError("An exact edit requires before and after strings.", "PATCH_APPLY_FAILED");
        }
        if (!files.has(edit.path)) {
            const original = readTrackedFile(worktree, edit.path, config.workspace.max_file_read_bytes);
            files.set(edit.path, { original, revised: original });
        }
        const file = files.get(edit.path);
        const start = file.revised.indexOf(edit.before);
        if (start < 0 || start !== file.revised.lastIndexOf(edit.before)) {
            throw new PolicyError(`The before text must match exactly once in ${edit.path}. Copy it from the supplied source.`, "PATCH_APPLY_FAILED");
        }
        file.revised = file.revised.slice(0, start) + edit.after + file.revised.slice(start + edit.before.length);
    }

    ensureDir(config.tmpRoot);
    const directory = fs.mkdtempSync(path.join(config.tmpRoot, "edit-"));
    try {
        const oldFile = path.join(directory, "before");
        const newFile = path.join(directory, "after");
        const diffs = [];
        for (const [file, { original, revised }] of files) {
            if (original === revised) continue;
            fs.writeFileSync(oldFile, original);
            fs.writeFileSync(newFile, revised);
            const diff = git(worktree, ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", oldFile, newFile], { allowFailure: true });
            const hunk = diff.stdout.indexOf("\n@@ ");
            if (diff.code !== 1 || hunk < 0) {
                throw new PolicyError("The exact edits did not produce a text diff.", "PATCH_APPLY_FAILED");
            }
            diffs.push(`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}${diff.stdout.slice(hunk)}`);
        }
        if (diffs.length === 0) {
            throw new PolicyError("The exact edits did not change the source.", "PATCH_APPLY_FAILED");
        }
        return diffs.join("");
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

/**
 * Commit only tracked modifications on the run branch.
 * @param {string} worktree worktree path
 * @param {string} message commit message
 * @param {string[]} expectedFiles files the patch was allowed to touch
 * @returns {{sha:string, files:string[]}} commit
 */
export function commitChanges(worktree, message, expectedFiles) {
    git(worktree, ["add", "-u"]);
    const staged = git(worktree, ["diff", "--cached", "--name-only"]).stdout.split("\n").filter(Boolean);
    if (staged.length !== expectedFiles.length || staged.some(file => !expectedFiles.includes(file))) {
        throw new PolicyError(`Staged files differ from validated patch: ${staged.join(", ")}`, "STAGED_MISMATCH");
    }
    const commit = git(worktree, ["-c", "user.name=Jira AI Engineer", "-c", "user.email=jai@localhost", "commit", "-m", message], {
        allowFailure: true
    });
    if (commit.code !== 0) {
        throw new Error(`Commit failed: ${commit.stderr.slice(-500)}`);
    }
    const sha = git(worktree, ["rev-parse", "HEAD"]).stdout.trim();
    return { sha, files: staged };
}

/**
 * Status of tracked and untracked files, excluding harness files.
 * @param {string} worktree worktree path
 * @returns {string[]} status lines
 */
export function workspaceStatus(worktree) {
    return git(worktree, ["status", "--porcelain", "--untracked-files=normal"])
        .stdout.split("\n")
        .filter(Boolean)
        .filter(line => !line.includes(".jai/"));
}

/**
 * Remove a worktree, refusing paths outside the configured root.
 * @param {any} config resolved configuration
 * @param {string} worktree worktree path
 * @returns {void}
 */
export function removeWorktree(config, worktree) {
    const relative = path.relative(config.workspace.root, worktree);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new PolicyError("Refusing to remove a worktree outside the workspace root.", "CLEANUP_DENIED");
    }
    git(config.repo.mirror_path, ["worktree", "remove", "--force", worktree], { allowFailure: true, timeoutMs: 120000 });
    if (fs.existsSync(worktree)) {
        fs.rmSync(worktree, { recursive: true, force: true });
    }
}

/**
 * Short random suffix used for branch names.
 * @returns {string} suffix
 */
export function randomSuffix() {
    return crypto.randomBytes(3).toString("hex");
}
