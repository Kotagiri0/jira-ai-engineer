import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Create a directory (and parents) if it does not exist.
 * @param {string} dir absolute directory
 * @returns {string} the directory
 */
export function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/**
 * Atomically replace a file: write to a sibling temp file, fsync, rename.
 * A crash leaves either the old or the new complete file, never a torn one.
 * @param {string} file absolute path
 * @param {string|Buffer} data content
 * @param {{mode?: number}} [options] file mode
 * @returns {void}
 */
export function atomicWriteFile(file, data, options = {}) {
    const dir = path.dirname(file);
    ensureDir(dir);
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    const fd = fs.openSync(tmp, "w", options.mode ?? 0o644);
    try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
        const dirFd = fs.openSync(dir, "r");
        try {
            fs.fsyncSync(dirFd);
        } finally {
            fs.closeSync(dirFd);
        }
    } catch {
        // Directory fsync is best effort on platforms that do not support it.
    }
}

/**
 * Atomically write pretty JSON with a trailing newline.
 * @param {string} file absolute path
 * @param {unknown} value serializable value
 * @returns {void}
 */
export function atomicWriteJson(file, value) {
    atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Read and parse JSON; return fallback when the file does not exist.
 * @param {string} file absolute path
 * @param {unknown} [fallback] value returned for ENOENT
 * @returns {any} parsed value
 */
export function readJson(file, fallback = undefined) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        if (error.code === "ENOENT" && fallback !== undefined) {
            return fallback;
        }
        throw error;
    }
}

/**
 * Append one JSON line. A single write of a small buffer is atomic enough for
 * the single-process audit spine used by this project.
 * @param {string} file absolute path
 * @param {unknown} value serializable value
 * @returns {void}
 */
export function appendJsonLine(file, value) {
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, `${JSON.stringify(value)}\n`, "utf8");
}

/**
 * SHA-256 hex digest of a string or Buffer.
 * @param {string|Buffer} data input
 * @returns {string} hex digest
 */
export function sha256(data) {
    return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Read a UTF-8 file with a size guard.
 * @param {string} file absolute path
 * @param {number} maxBytes maximum accepted size
 * @returns {string} content
 */
export function readFileLimited(file, maxBytes) {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
        throw new Error(`Not a regular file: ${file}`);
    }
    if (stat.size > maxBytes) {
        throw new Error(`File exceeds read limit (${stat.size} > ${maxBytes}): ${file}`);
    }
    return fs.readFileSync(file, "utf8");
}

/**
 * Write a file only if the content changed, preserving mtime otherwise.
 * @param {string} file absolute path
 * @param {string} data content
 * @returns {boolean} true when written
 */
export function writeIfChanged(file, data) {
    try {
        if (fs.readFileSync(file, "utf8") === data) {
            return false;
        }
    } catch {
        // Fall through to write.
    }
    atomicWriteFile(file, data);
    return true;
}

/**
 * Remove a directory tree if it exists. Refuses obviously unsafe paths.
 * @param {string} dir absolute directory
 * @returns {void}
 */
export function removeDir(dir) {
    const resolved = path.resolve(dir);
    if (resolved === path.parse(resolved).root || resolved.split(path.sep).length < 3) {
        throw new Error(`Refusing to remove unsafe path: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
}
