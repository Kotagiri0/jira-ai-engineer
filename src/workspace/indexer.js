import path from "node:path";
import { git, readTrackedFile } from "./manager.js";

const STOPWORDS = new Set([
    "the", "and", "for", "with", "that", "this", "from", "when", "where", "which", "should", "would", "could",
    "have", "has", "are", "was", "were", "not", "but", "its", "into", "than", "then", "there", "their", "they",
    "can", "will", "does", "use", "used", "using", "only", "also", "any", "all", "each", "more", "most", "such",
    "than", "over", "under", "about", "after", "before", "same", "other", "some", "what", "how", "why", "who",
    "is", "it", "be", "to", "of", "in", "on", "or", "as", "at", "by", "an", "a", "if", "no", "so", "we", "you",
    "rule", "rules", "eslint", "issue", "bug", "expected", "actual", "please", "should"
]);

/**
 * Split source text and identifiers into normalized tokens.
 * @param {string} text input
 * @returns {string[]} tokens
 */
export function tokenize(text) {
    const expanded = String(text ?? "")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replace(/[_$./\\-]+/g, " ")
        .toLowerCase();
    return expanded
        .split(/[^a-z0-9]+/)
        .filter(token => token.length >= 2 && token.length <= 40 && !STOPWORDS.has(token));
}

/**
 * Tiny in-memory BM25 index over files from an exact git revision.
 */
export class LexicalIndex {
    /**
     * @param {{worktree:string, maxFiles:number, maxFileBytes:number, includeTests?:boolean}} options index options
     */
    constructor(options) {
        this.worktree = options.worktree;
        this.maxFiles = options.maxFiles ?? 4000;
        this.maxFileBytes = options.maxFileBytes ?? 200000;
        this.docs = [];
        this.df = new Map();
        this.avgLength = 0;
        this.builtAt = null;
        this.skipped = [];
    }

    /**
     * Build the index from tracked files only.
     * @returns {{files:number, skipped:number, durationMs:number}} stats
     */
    build() {
        const started = Date.now();
        const listed = git(this.worktree, ["ls-files", "-z"]).stdout.split("\0").filter(Boolean);
        const wanted = listed.filter(file => {
            const posix = file.split(path.sep).join("/");
            return (posix.startsWith("lib/") && /\.(?:js|mjs|cjs)$/.test(posix)) ||
                (posix.startsWith("docs/src/rules/") && posix.endsWith(".md"));
        });
        for (const file of wanted.slice(0, this.maxFiles)) {
            const posix = file.split(path.sep).join("/");
            let content;
            try {
                content = readTrackedFile(this.worktree, file, this.maxFileBytes);
            } catch (error) {
                this.skipped.push({ path: posix, reason: error.message });
                continue;
            }
            const counts = new Map();
            const tokens = tokenize(content);
            for (const token of tokens) {
                counts.set(token, (counts.get(token) ?? 0) + 1);
            }
            for (const token of new Set(tokens)) {
                this.df.set(token, (this.df.get(token) ?? 0) + 1);
            }
            this.docs.push({
                path: posix,
                content,
                lines: content.split(/\r?\n/),
                counts,
                length: tokens.length,
                pathTokens: new Set(tokenize(posix))
            });
        }
        this.avgLength = this.docs.length === 0
            ? 1
            : this.docs.reduce((sum, doc) => sum + doc.length, 0) / this.docs.length;
        this.builtAt = new Date().toISOString();
        return { files: this.docs.length, skipped: this.skipped.length, durationMs: Date.now() - started };
    }

    /**
     * BM25 search with a small filename boost. When supplied, eligible
     * restricts the context to source files and folds in rule documentation.
     * @param {string} query natural-language query
     * @param {number} [limit] number of results
     * @returns {{query:string, tokens:string[], durationMs:number, results:any[]}} ranked candidates
     */
    search(query, limit = 30, eligible = null) {
        const started = Date.now();
        const tokens = [...new Set(tokenize(query))];
        const scored = [];
        const k1 = 1.2;
        const b = 0.75;
        const total = this.docs.length || 1;
        for (const doc of this.docs) {
            let score = 0;
            let matched = 0;
            for (const token of tokens) {
                const tf = doc.counts.get(token) ?? 0;
                const df = this.df.get(token) ?? 0;
                if (tf === 0 && df === 0) continue;
                const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
                if (tf > 0) {
                    const denominator = tf + k1 * (1 - b + b * (doc.length / (this.avgLength || 1)));
                    score += idf * ((tf * (k1 + 1)) / denominator);
                    matched += 1;
                }
                if (doc.pathTokens.has(token)) {
                    score += idf * 1.15;
                }
            }
            if (score <= 0) continue;
            const coverage = tokens.length === 0 ? 0 : matched / tokens.length;
            score *= 1 + coverage * 0.5;
            scored.push({ doc, score });
        }
        scored.sort((a, b2) => b2.score - a.score || a.doc.path.localeCompare(b2.doc.path));
        const rawPaths = scored.slice(0, limit).map(entry => entry.doc.path);
        let pool = scored;
        if (eligible) {
            const scores = new Map(scored.map(({doc,score}) => [doc.path,score]));
            pool = [];
            for (const doc of this.docs) {
                if (!eligible(doc.path)) continue;
                const match = /^lib\/rules\/([^/]+)\.js$/.exec(doc.path);
                const docScore = match ? scores.get("docs/src/rules/" + match[1] + ".md") ?? 0 : 0;
                const sourceScore = scores.get(doc.path) ?? 0;
                const score = sourceScore + 0.5 * docScore;
                if (score > 0) pool.push({doc,score,sourceScore,docScore});
            }
            pool.sort((a,b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path));
        }
        const results = pool.slice(0, limit).map((entry, index) => ({
            id: `c${index + 1}`,
            rank: index + 1,
            path: entry.doc.path,
            score: Number(entry.score.toFixed(6)),
            source_score: entry.sourceScore,
            documentation_score: entry.docScore,
            snippet: buildSnippet(entry.doc, tokens),
            line_start: snippetStartLine(entry.doc, tokens)
        }));
        return {
            query,
            rawPaths,
            tokens,
            durationMs: Date.now() - started,
            results
        };
    }
}

/**
 * Pick a compact snippet around the best matching line.
 * @param {any} doc indexed document
 * @param {string[]} tokens query tokens
 * @returns {string} snippet
 */
function buildSnippet(doc, tokens) {
    let bestLine = 0;
    let bestHits = -1;
    for (let i = 0; i < doc.lines.length && i < 4000; i += 1) {
        const line = doc.lines[i];
        if (line.length > 3000) continue;
        const lower = line.toLowerCase();
        let hits = 0;
        for (const token of tokens) {
            if (lower.includes(token)) hits += 1;
        }
        if (hits > bestHits) {
            bestHits = hits;
            bestLine = i;
        }
    }
    const start = Math.max(0, bestLine - 3);
    const end = Math.min(doc.lines.length, bestLine + 4);
    const text = doc.lines.slice(start, end).join("\n").trim();
    return text.length > 1200 ? `${text.slice(0, 1200)}\n...` : text;
}

/**
 * 1-based first line of the snippet.
 * @param {any} doc indexed document
 * @param {string[]} tokens query tokens
 * @returns {number} line number
 */
function snippetStartLine(doc, tokens) {
    let bestLine = 0;
    let bestHits = -1;
    for (let i = 0; i < doc.lines.length && i < 4000; i += 1) {
        const lower = doc.lines[i].toLowerCase();
        let hits = 0;
        for (const token of tokens) {
            if (lower.includes(token)) hits += 1;
        }
        if (hits > bestHits) {
            bestHits = hits;
            bestLine = i;
        }
    }
    return Math.max(1, bestLine - 2);
}

/**
 * Read a larger context block for the planner.
 * @param {LexicalIndex} index lexical index
 * @param {string} file path
 * @param {{maxBytes:number, maxLines?:number}} options limits
 * @returns {{path:string, content:string, truncated:boolean}} file context
 */
export function fileContext(index, file, options) {
    const doc = index.docs.find(entry => entry.path === file);
    if (!doc) {
        throw new Error(`File is not in the indexed revision: ${file}`);
    }
    const maxLines = options.maxLines ?? 600;
    const content = doc.lines.slice(0, maxLines).join("\n");
    const limited = content.length > options.maxBytes ? content.slice(0, options.maxBytes) : content;
    return {
        path: file,
        content: limited,
        truncated: limited.length < doc.content.length
    };
}
