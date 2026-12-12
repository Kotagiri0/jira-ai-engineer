import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile, readJson } from "../util/fsx.js";

export const id = () => crypto.randomBytes(8).toString("hex");
export const token = () => crypto.randomBytes(32).toString("base64url");
export const digest = value => crypto.createHash("sha256").update(value).digest("hex");
export const same = (left, right) => Boolean(left && right)
    && crypto.timingSafeEqual(Buffer.from(digest(left), "hex"), Buffer.from(digest(right), "hex"));
export const clock = () => new Date().toISOString();
export const online = node => Boolean(node.credential && Date.now() - node.lastSeen < 35_000);
export const terminal = ["verified", "failed", "blocked", "needs_clarification", "cancelled"];

function localKey(dir, name) {
    const filename = path.join(dir, name);
    try {
        fs.writeFileSync(filename, token() + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
    }
    return fs.readFileSync(filename, "utf8").trim();
}

export class FleetState {
    constructor(config) {
        const dir = path.join(config.varRoot, "fleet");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.file = path.join(dir, "state.json");
        this.admin = config.env.JAI_ADMIN_TOKEN || localKey(dir, "admin-token");
        this.key = Buffer.from(digest(config.env.JAI_VAULT_KEY || localKey(dir, "vault-key")), "hex");
        this.data = readJson(this.file, { nodes: [], accounts: [], secrets: [], jobs: [], classifier: null });
        // Earlier OpenCode workers recorded the CLI's default zero as a provider bill.
        // Recover estimates only from the rates and token counts saved with that run.
        const openCodeNodes = new Set(this.data.nodes.filter(node => node.agent === "opencode").map(node => node.id));
        for (const job of this.data.jobs) {
            if (openCodeNodes.has(job.nodeId) && job.usage?.source === "reported") {
                job.usage = priceUsage("opencode", job.rates, { ...job.usage, measured: true });
            }
        }
    }

    change(update) {
        const next = structuredClone(this.data);
        const result = update(next);
        atomicWriteFile(this.file, JSON.stringify(next) + "\n", { mode: 0o600 });
        this.data = next;
        return result;
    }

    seal(value) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
        const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
    }

    open(value) {
        const [iv, tag, encrypted] = value.split(".").map(part => Buffer.from(part, "base64url"));
        const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    }

    expire() {
        const now = Date.now();
        const expired = job => job.status === "running" && job.leaseUntil < now;
        if (!this.data.jobs.some(expired)) return;
        this.change(data => {
            for (const job of data.jobs.filter(expired)) {
                job.status = "failed";
                job.finishedAt = clock();
                job.reason = "Worker stopped renewing its job lease.";
            }
        });
    }

    view(selectedJob) {
        this.expire();
        const { nodes, accounts, secrets, jobs, classifier } = this.data;
        return {
            nodes: nodes.map(({ credential, pairing, ...node }) => ({
                ...node, paired: Boolean(credential), online: online({ ...node, credential })
            })),
            accounts: accounts.map(({ value, ...account }) => ({ ...account, ...accountUsage(jobs, account.id) })),
            secrets: secrets.map(({ value, ...secret }) => secret),
            jobs: jobs.filter((job, i) => i >= jobs.length - 100 || job.id === selectedJob || !terminal.includes(job.status))
                .reverse().map(({ ticket, leaseUntil, claim, sampleSource, result, ...job }) => ({
                ...job, ticket: { key: ticket.key, title: ticket.title }, draft: Boolean(result?.body), result: result?.summary
            })),
            openJobs: jobs.filter(job => !terminal.includes(job.status)).length,
            classifier: classifier && !classifier.value ? { model: classifier.model, accountId: classifier.accountId } : null
        };
    }
}

export function priceUsage(agent, rates, usage) {
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
    const inputTokens = count(usage.inputTokens);
    const outputTokens = count(usage.outputTokens);
    const reported = !["fixture", "codex"].includes(agent) && Number.isFinite(usage.usd) && usage.usd >= 0;
    const estimated = usage.measured === true && rates?.input != null && rates?.output != null
        ? (inputTokens * rates.input + outputTokens * rates.output) / 1e6 : null;
    const cliPlaceholder = agent === "opencode" && usage.usd === 0 && estimated > 0;
    if (reported && !cliPlaceholder) {
        return { inputTokens, outputTokens, usd: usage.usd, source: agent === "opencode" ? "estimated" : "reported" };
    }
    return { inputTokens, outputTokens, usd: estimated, source: estimated == null ? "unavailable" : "estimated" };
}

export function accountUsage(jobs, accountId) {
    const month = clock().slice(0, 7);
    return jobs.reduce((total, job) => {
        if (job.accountId !== accountId) return total;
        if (job.status === "running") total.active += 1;
        if (job.startedAt?.startsWith(month)) {
            total.inputTokens += job.usage?.inputTokens ?? 0;
            total.outputTokens += job.usage?.outputTokens ?? 0;
            total.spent += job.usage?.usd ?? 0;
            if (terminal.includes(job.status) && job.usage?.usd == null) {
                total.unpriced += 1;
                total.unpricedJobId ??= job.id;
            }
        }
        return total;
    }, { inputTokens: 0, outputTokens: 0, spent: 0, active: 0, unpriced: 0 });
}
