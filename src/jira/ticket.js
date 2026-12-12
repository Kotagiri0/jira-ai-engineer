import fs from "node:fs";
import path from "node:path";
import { readJson } from "../util/fsx.js";
import { redact, sanitizeUrl } from "../util/secrets.js";

/**
 * Convert a Jira Atlassian Document Format value to plain text.
 * @param {any} node ADF node
 * @param {string[]} [lines] accumulator
 * @returns {string} plain text
 */
function adfToText(node, lines = []) {
    if (!node) return lines.join("\n");
    if (node.type === "text") {
        if (lines.length === 0) lines.push("");
        lines[lines.length - 1] += node.text ?? "";
        return lines.join("\n");
    }
    if (node.type === "hardBreak") {
        lines.push("");
        return lines.join("\n");
    }
    for (const child of node.content ?? []) {
        adfToText(child, lines);
        if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(child.type)) {
            lines.push("");
        }
    }
    return lines.join("\n");
}

/**
 * Extract an acceptance-criteria section from free text.
 * @param {string} text description
 * @returns {string[]} criteria lines
 */
export function extractAcceptanceCriteria(text) {
    const lines = String(text ?? "").split(/\r?\n/);
    const start = lines.findIndex(line => /acceptance criteria|definition of done|expected behavior/i.test(line));
    if (start === -1) return [];
    const criteria = [];
    for (const line of lines.slice(start + 1)) {
        const trimmed = line.replace(/^[-*]\s*(\[[ xX]\]\s*)?/, "").trim();
        if (!trimmed) continue;
        if (/^(steps to reproduce|additional|notes|links?|environment)\b/i.test(trimmed)) break;
        if (trimmed.length > 2) criteria.push(trimmed);
    }
    return criteria.slice(0, 12);
}

/**
 * Validate a normalized ticket. Ambiguous tickets are not silently guessed.
 * @param {any} ticket normalized ticket
 * @returns {{ok:boolean, question?:string, reasons:string[]}} validation result
 */
export function validateTicket(ticket) {
    const reasons = [];
    if (!ticket || typeof ticket !== "object") {
        return { ok: false, question: "The ticket payload is missing.", reasons: ["missing ticket"] };
    }
    for (const field of ["key", "title", "description"]) {
        if (typeof ticket[field] !== "string" || ticket[field].trim().length === 0) {
            reasons.push(`missing ${field}`);
        }
    }
    if (!Array.isArray(ticket.acceptance_criteria) || ticket.acceptance_criteria.length === 0) {
        reasons.push("missing acceptance criteria");
    }
    if (!ticket.source_url) {
        reasons.push("missing source URL");
    }
    if (reasons.length > 0) {
        const question = reasons.includes("missing acceptance criteria")
            ? "What observable behavior and which checks define 'done' for this ticket? Please add at least one acceptance criterion."
            : `Please complete the ticket fields: ${reasons.join(", ")}.`;
        return { ok: false, question, reasons };
    }
    return { ok: true, reasons: [] };
}

/**
 * Load a ticket fixture and normalize it.
 * @param {string} file absolute path to ticket.json
 * @returns {any} normalized ticket
 */
export function loadTicketFixture(file) {
    const raw = readJson(file);
    return normalizeTicket(raw, { fixture: true, sourceFile: file });
}

/**
 * Normalize a raw ticket from a fixture or Jira.
 * @param {any} raw raw fields
 * @param {{fixture:boolean, sourceFile?:string}} context source context
 * @returns {any} normalized ticket
 */
export function normalizeTicket(raw, context) {
    const acceptance = Array.isArray(raw.acceptance_criteria)
        ? raw.acceptance_criteria.map(String).map(s => s.trim()).filter(Boolean)
        : extractAcceptanceCriteria(raw.description);
    return {
        key: String(raw.key ?? "").trim(),
        title: String(raw.title ?? "").trim(),
        description: String(raw.description ?? "").trim(),
        acceptance_criteria: acceptance,
        project: raw.project ?? null,
        source_url: raw.source_url ?? null,
        labels: Array.isArray(raw.labels) ? raw.labels.map(String) : [],
        reporter: raw.reporter ?? null,
        created_at: raw.created_at ?? null,
        repo: raw.repo ?? null,
        fixture: context.fixture,
        source_file: context.sourceFile ? path.basename(context.sourceFile) : null
    };
}

/**
 * Read-only Jira Cloud adapter. Used only when JIRA_* credentials are
 * configured; fixture tickets use the same normalized contract.
 */
export class JiraClient {
    /**
     * @param {{baseUrl:string, email:string, apiToken:string, timeoutMs?:number}} options connection
     */
    constructor(options) {
        this.baseUrl = options.baseUrl.replace(/\/+$/, "");
        this.email = options.email;
        this.apiToken = options.apiToken;
        this.timeoutMs = options.timeoutMs ?? 20000;
    }

    /**
     * @param {NodeJS.ProcessEnv} env environment
     * @returns {JiraClient|null} client when configured
     */
    static fromEnv(env = process.env) {
        if (!env.JIRA_BASE_URL || !env.JIRA_EMAIL || !env.JIRA_API_TOKEN) return null;
        return new JiraClient({
            baseUrl: env.JIRA_BASE_URL,
            email: env.JIRA_EMAIL,
            apiToken: env.JIRA_API_TOKEN
        });
    }

    /**
     * Fetch and normalize one issue. Read-only: never writes to Jira.
     * @param {string} key issue key
     * @returns {Promise<any>} normalized ticket
     */
    async getIssue(key) {
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) {
            throw new Error(`Invalid Jira issue key: ${key}`);
        }
        const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}`;
        const response = await fetch(url, {
            headers: {
                Accept: "application/json",
                Authorization: `Basic ${Buffer.from(`${this.email}:${this.apiToken}`).toString("base64")}`
            },
            redirect: "error",
            signal: AbortSignal.timeout(this.timeoutMs)
        });
        if (!response.ok) {
            throw new Error(`Jira read failed: HTTP ${response.status} from ${sanitizeUrl(this.baseUrl)}`);
        }
        const issue = await response.json();
        const fields = issue.fields ?? {};
        const description = typeof fields.description === "string" ? fields.description.trim() : adfToText(fields.description).trim();
        return normalizeTicket(
            {
                key: issue.key,
                title: fields.summary,
                description,
                acceptance_criteria: extractAcceptanceCriteria(description),
                project: fields.project?.key ?? null,
                source_url: `${this.baseUrl}/browse/${issue.key}`,
                labels: fields.labels ?? [],
                reporter: fields.reporter?.displayName ?? null,
                created_at: fields.created ?? null
            },
            { fixture: false }
        );
    }
}

/**
 * Ticket loader that keeps fixture and Jira behavior behind one contract.
 * @param {{scenario?:any, ticketFile?:string, jiraKey?:string, env?:NodeJS.ProcessEnv}} input source
 * @returns {Promise<{ticket:any, adapter:string}>} loaded ticket
 */
export async function loadTicket(input) {
    if (input.ticketFile) {
        if (!fs.existsSync(input.ticketFile)) {
            throw new Error(`Ticket fixture not found: ${path.relative(process.cwd(), input.ticketFile)}`);
        }
        return { ticket: loadTicketFixture(input.ticketFile), adapter: "fixture" };
    }
    if (input.jiraKey) {
        const client = JiraClient.fromEnv(input.env ?? process.env);
        if (!client) {
            throw new Error("Jira adapter requested but JIRA_BASE_URL/JIRA_EMAIL/JIRA_API_TOKEN are not set.");
        }
        return { ticket: await client.getIssue(input.jiraKey), adapter: "jira" };
    }
    throw new Error("No ticket source configured.");
}

/**
 * Public ticket summary for prompts and status UI (no secrets, no expected patch).
 * @param {any} ticket normalized ticket
 * @returns {any} summary
 */
export function ticketSummary(ticket) {
    return {
        key: ticket.key,
        title: ticket.title,
        description: redact(ticket.description),
        acceptance_criteria: ticket.acceptance_criteria.map(redact),
        project: ticket.project,
        labels: ticket.labels,
        source_url: ticket.source_url,
        fixture: ticket.fixture
    };
}
