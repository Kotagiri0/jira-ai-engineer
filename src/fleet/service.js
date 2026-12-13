import { githubRepository } from "../config.js";
import { JiraClient, validateTicket } from "../jira/ticket.js";
import { scanTicket } from "../policy/guard.js";
import { listScenarios, loadScenario } from "../run.js";
import { accountNames, accountType, agentNames, composeFor, templates, toolNames } from "./profiles.js";
import { chooseNode, defaultJevModel, fallback } from "./routing.js";
import { DemoPublisher } from "./demo-publisher.js";
import { accountUsage, clock, digest, id, interrupt, online, priceUsage, same, terminal, token } from "./state.js";

const lease = () => Date.now() + 90_000;
const own = (map, property) => Object.hasOwn(map, property);
const progressTitles = {
    ticket: "Reviewing ticket",
    worktree: "Preparing workspace",
    baseline: "Running baseline checks",
    retrieval: "Finding relevant code",
    plan: "Planning the change",
    patch: "Generating the patch",
    verification: "Verifying the patch",
    draft: "Preparing the draft"
};

function applyProgress(job, updates) {
    if (!Array.isArray(updates)) return;
    const progress = updates.slice(0, 40).flatMap(event => {
        if (!event || !own(progressTitles, event.stage) || typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) return [];
        const attempt = Number.isSafeInteger(event.attempt) && event.attempt > 0 && event.attempt <= 20 ? event.attempt : null;
        return [{ stage: event.stage, title: progressTitles[event.stage], attempt, at: new Date(event.at).toISOString() }];
    });
    if (progress.length >= (job.progress?.length ?? 0)) job.progress = progress;
}

export class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function requireThat(condition, message, status = 400) {
    if (!condition) throw new RequestError(status, message);
}

function text(value, label, max = 120) {
    requireThat(typeof value === "string" && value.trim().length > 0 && value.length <= max, `Enter a valid ${label}.`);
    return value.trim();
}

function routerModel(value) {
    const model = text(value, "OpenRouter model", 200).replace(/^openrouter\/(?=[^/]+\/)/, "");
    requireThat(/^~?[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:+/-]+$/.test(model), "Use an OpenRouter model ID such as provider/model.");
    return model;
}

function number(value, label) {
    if (value === "" || value == null) return null;
    const parsed = Number(value);
    requireThat((typeof value === "number" || typeof value === "string") && Number.isFinite(parsed)
        && parsed >= 0 && parsed <= 1_000_000, `Enter a valid ${label}.`);
    return parsed;
}

function record(list, key, label) {
    const value = list.find(entry => entry.id === key);
    requireThat(value, `${label} not found.`, 404);
    return value;
}

function runtimeTools(tools) {
    requireThat(Array.isArray(tools) && tools.every(tool => typeof tool === "string" && own(toolNames, tool)), "Choose valid tools.");
    return [...new Set(["node", ...tools])];
}

function agentSettings(data, { agent, accountId, model }, optionalAccount = false) {
    requireThat(typeof agent === "string" && own(agentNames, agent), "Choose a valid agent.");
    const account = accountId ? record(data.accounts, accountId, "Provider account") : null;
    if (account) {
        requireThat(account.enabled && account.agent === accountType(agent), "Choose an enabled account for this agent.");
    } else {
        requireThat(optionalAccount || agent === "fixture", "Choose a provider account for this agent.");
    }
    let override = null;
    if (model) {
        requireThat(agent !== "fixture", "Fixture replay does not use a model.");
        override = accountType(agent) === "openrouter" ? routerModel(model) : text(model, "model");
        requireThat(agent !== "codex" || account?.budget == null || account.model === override,
            "A capped Codex account requires its default model to track token costs.");
    }
    return { agent, accountId: account?.id ?? null, model: override };
}

function templateCatalog(data) {
    return { ...templates, ...data.customTemplates };
}

function editableTemplate(data, templateId, revision) {
    requireThat(!own(templates, templateId), "Built-in templates are read-only. Make a copy to customize one.", 409);
    requireThat(own(data.customTemplates ?? {}, templateId), "Template not found.", 404);
    const current = data.customTemplates[templateId];
    requireThat(revision === current.revision, "This template has changed. Reopen it to get the latest settings.", 409);
    return current;
}

const missingCharge = "A previous run has no cost data. This capped account is on hold.";

function workerBlocker(data, node, job) {
    if (!node.credential) return "Choose a setup method to connect this worker.";
    if (node.paused) return "This worker is paused. Resume it in Nodes.";
    if (!online(node)) return "This worker is offline. Restart it or choose another node.";
    if (node.availableTools && !node.availableTools.includes("node")) return "Install Git on this worker and check its PATH.";
    if (job && job.demo !== (node.agent === "fixture")) return job.demo ? "Choose a fixture worker." : "Choose a live worker.";
    const missing = job?.tools.filter(tool => !(node.availableTools ?? node.tools).includes(tool));
    if (missing?.length) return `Choose a worker with ${missing.map(tool => toolNames[tool]).join(", ")}.`;
    if (node.agent === "fixture") return null;
    if (!node.canRunLive) return "Restart the worker with JAI_NODE_LIVE=1 to run live jobs.";
    if (node.cliMissing) return `Install ${agentNames[node.agent]} on this worker and check its PATH.`;
    const account = data.accounts.find(item => item.id === node.accountId);
    if (!account?.enabled) return "Select an enabled provider account in the node settings.";
    if (account.workerKey && !node.hasOpenRouterKey) return "Set OPENROUTER_API_KEY on this worker and restart it.";
    if (account.budget == null) return null;
    if (node.agent === "codex" && node.model && node.model !== account.model) return "Use the capped Codex account’s default model to track token costs.";
    const usage = accountUsage(data.jobs, account.id);
    if (usage.spent >= account.budget) return "Monthly spending cap reached. Review the limit in Accounts.";
    if (usage.unpriced) return missingCharge;
    return null;
}

function busyJob(data, node) {
    const capped = data.accounts.find(item => item.id === node.accountId)?.budget != null;
    return data.jobs.find(job => job.status === "running" &&
        (job.nodeId === node.id || (capped && job.accountId === node.accountId)));
}

export class FleetService {
    constructor(config, store) {
        this.config = config;
        this.store = store;
        this.jira = JiraClient.fromEnv(config.env);
        this.defaultSourceRepository = githubRepository(config.repo.upstream_url);
        this.publisher = config.fleet?.demo ? new DemoPublisher(config) : null;
        this.scenarios = listScenarios(config).map(key => {
            const { scenario, ticket } = loadScenario(config, key);
            return { id: key, title: ticket.title, baseSha: scenario.repo?.base_sha,
                tools: ["node", ...new Set((scenario.fleet?.tools ?? []).filter(tool => tool !== "node"))] };
        });
    }

    get sourceRepository() {
        return this.store.data.sourceRepository ?? this.defaultSourceRepository;
    }

    saveSourceRepository(body) {
        const repository = body.reset === true ? null : githubRepository(body.repository);
        requireThat(repository || body.reset === true, "Enter a GitHub repository as owner/repo or https://github.com/owner/repo.");
        return this.store.change(data => {
            data.sourceRepository = repository;
            return { sourceRepository: repository ?? this.defaultSourceRepository };
        });
    }

    dashboard(selectedJob) {
        const view = this.store.view(selectedJob);
        const data = this.store.data;
        for (const [index, node] of view.nodes.entries()) {
            node.blocker = workerBlocker(data, data.nodes[index]);
            if (node.blocker === missingCharge) {
                node.costReviewJobId = view.accounts.find(account => account.id === node.accountId).unpricedJobId;
            }
            node.waitingFor = busyJob(data, node)?.id ?? null;
        }
        for (const job of view.jobs.filter(job => job.status === "queued")) {
            const node = data.nodes.find(node => node.id === job.nodeId);
            if (!node) continue;
            const blocker = workerBlocker(data, node, job);
            const busy = busyJob(data, node);
            if (blocker) job.reason = blocker;
            else if (busy) job.reason = busy.nodeId === node.id
                ? "Waiting for the current run to finish." : "Waiting for another run on this capped account to finish.";
        }
        return {
            ...view, scenarios: this.scenarios, templates: templateCatalog(data), toolNames, agentNames, accountNames,
            defaultJevModel, jevEnvConfigured: Boolean(this.config.env.OPENROUTER_API_KEY),
            jiraConfigured: Boolean(this.jira),
            sourceRepository: this.sourceRepository,
            defaultSourceRepository: this.defaultSourceRepository,
            sourceOverridden: Boolean(data.sourceRepository),
            demoRepository: this.publisher?.target.repository ?? null,
            jevConfigured: Boolean(this.store.data.classifier?.accountId ? this.classifierAccount() : this.config.env.OPENROUTER_API_KEY)
        };
    }

    saveTemplate(body, templateId) {
        const name = text(body.name, "template name", 64);
        const description = body.description ? text(body.description, "description", 320) : "";
        const words = body.keywords ?? [];
        requireThat(Array.isArray(words) && words.length <= 24, "Use up to 24 routing keywords.");
        const keywords = [...new Set(words.map(word => text(word, "routing keyword", 48).toLowerCase().replace(/\s+/g, " ")))];
        const tools = runtimeTools(body.tools);
        return this.store.change(data => {
            const previous = templateId && editableTemplate(data, templateId, body.revision);
            requireThat(!Object.entries(templateCatalog(data)).some(([key, item]) =>
                key !== templateId && item.name.toLowerCase() === name.toLowerCase()), "A template already has this name.", 409);
            const key = templateId ?? id();
            const revision = (previous?.revision ?? 0) + 1;
            data.customTemplates ??= {};
            data.customTemplates[key] = {
                name, description, tools, keywords, revision, custom: true,
                ...agentSettings(data, { agent: "fixture", ...body }, true)
            };
            return { id: key, revision };
        });
    }

    deleteTemplate(templateId, revision) {
        return this.store.change(data => {
            editableTemplate(data, templateId, revision);
            delete data.customTemplates[templateId];
            return {};
        });
    }

    createNode(body) {
        const name = text(body.name, "node name", 64);
        const { template } = body;
        return this.store.change(data => {
            const catalog = templateCatalog(data);
            requireThat(typeof template === "string" && own(catalog, template), "Choose an existing template.");
            const profile = catalog[template];
            requireThat(body.templateRevision == null || body.templateRevision === profile.revision,
                "The template has changed. Reselect it to load the new defaults.", 409);
            const agent = body.agent ?? profile.agent ?? "fixture";
            const defaults = agent === profile.agent ? profile : {};
            requireThat(!data.nodes.some(node => node.name.toLowerCase() === name.toLowerCase()), "Choose a unique node name.", 409);
            const node = {
                id: id(), name, template, tools: runtimeTools(body.tools ?? profile.tools),
                ...agentSettings(data, { agent, accountId: body.accountId ?? defaults.accountId,
                    model: body.model === undefined ? defaults.model : body.model }),
                // Preserve routing and display metadata even after the template is edited or removed.
                profile: { name: profile.name, description: profile.description, keywords: profile.keywords, revision: profile.revision },
                createdAt: clock(),
                lastSeen: null, paused: false, pairing: null, credential: null
            };
            data.nodes.push(node);
            return { id: node.id };
        });
    }

    nodeAction(nodeId, action, body, panelUrl, workerUrl) {
        return this.store.change(data => {
            const node = record(data.nodes, nodeId, "Node");
            if (action === "pairing") {
                requireThat(!node.credential, "Revoke the current worker before pairing again.", 409);
                const code = token();
                node.pairing = { hash: digest(code), expiresAt: Date.now() + 30 * 60_000 };
                const workerKey = Boolean(data.accounts.find(account => account.id === node.accountId)?.workerKey);
                return { code, expiresAt: node.pairing.expiresAt, localUrl: panelUrl,
                    compose: composeFor(node, workerUrl, code, workerKey), id: node.id, agent: node.agent, workerKey };
            }
            if (action === "pause") {
                node.paused = !node.paused;
                return { paused: node.paused };
            }
            if (action === "account") {
                Object.assign(node, agentSettings(data, { agent: node.agent, accountId: body.accountId,
                    model: body.model === undefined ? node.model : body.model }));
                return {};
            }
            requireThat(action === "revoke", "Unknown node action.", 404);
            if (node.credential) {
                node.revokedCredentials ??= [];
                node.revokedCredentials.push(node.credential);
            }
            node.credential = null;
            node.pairing = null;
            node.lastSeen = null;
            for (const job of data.jobs.filter(item => item.nodeId === node.id)) {
                if (job.status === "running") {
                    interrupt(job, "Worker access was revoked during the job.");
                } else if (job.status === "queued") {
                    job.status = "unassigned";
                    job.nodeId = null;
                    const manual = job.routing?.method === "manual";
                    job.routing = { method: manual ? "review" : "waiting", version: id() };
                    job.reason = manual ? "Worker access was revoked. Choose another worker." : "Waiting for a replacement worker.";
                }
            }
            return {};
        });
    }

    saveAccount(body, accountId) {
        const { agent } = body;
        requireThat(own(accountNames, agent), "Choose a supported provider.");
        const name = text(body.name, "account name");
        const model = agent === "openrouter" ? routerModel(body.model) : text(body.model, "model");
        const budget = number(body.budget, "monthly cap");
        const inputRate = number(body.inputRate, "input rate");
        const outputRate = number(body.outputRate, "output rate");
        requireThat(agent !== "codex" || budget == null || (inputRate != null && outputRate != null),
            "Set both Codex token rates to use a spending cap.");
        return this.store.change(data => {
            const previous = accountId ? record(data.accounts, accountId, "Provider account") : null;
            requireThat(!previous || previous.agent === agent, "The provider of an existing account is fixed.");
            const workerKey = previous ? Boolean(previous.workerKey) : body.workerKey === true;
            requireThat(!workerKey || (agent === "openrouter" && !body.key),
                "For a worker-managed OpenRouter account, set the API key only on the worker.");
            const value = workerKey ? null : previous && !body.key ? previous.value : this.store.seal(text(body.key, "API key", 4096));
            const account = {
                id: previous?.id ?? id(), name, agent, model, value, workerKey, budget, inputRate, outputRate, enabled: body.enabled !== false
            };
            if (previous) Object.assign(previous, account);
            else data.accounts.push(account);
            return { id: account.id };
        });
    }

    saveSecret(body) {
        const name = text(body.name, "secret name", 80);
        requireThat(/^(SIE_API_KEY|JAI_SHARED_[A-Z0-9_]+)$/.test(name), "Use SIE_API_KEY or a name beginning with JAI_SHARED_.");
        requireThat(Array.isArray(body.nodeIds) && body.nodeIds.length > 0, "Select at least one node.");
        return this.store.change(data => {
            for (const nodeId of body.nodeIds) record(data.nodes, nodeId, "Node");
            const previous = data.secrets.find(secret => secret.name === name);
            const value = previous && !body.value ? previous.value : this.store.seal(text(body.value, "secret value", 8192));
            const secret = { id: previous?.id ?? id(), name, nodeIds: [...new Set(body.nodeIds)], value, updatedAt: clock() };
            if (previous) Object.assign(previous, secret);
            else data.secrets.push(secret);
            return { id: secret.id };
        });
    }

    deleteSecret(secretId) {
        return this.store.change(data => {
            record(data.secrets, secretId, "Secret");
            data.secrets = data.secrets.filter(secret => secret.id !== secretId);
            return {};
        });
    }

    classifierAccount() {
        const { classifier, accounts } = this.store.data;
        return accounts.find(account => account.id === classifier?.accountId && account.agent === "openrouter" && account.enabled && !account.workerKey);
    }

    saveClassifier(body) {
        return this.store.change(data => {
            if (body.remove) {
                data.classifier = null;
                return {};
            }
            const accountId = body.accountId || null;
            if (accountId) {
                const account = record(data.accounts, accountId, "Provider account");
                requireThat(account.agent === "openrouter" && account.enabled && !account.workerKey, "Choose an enabled OpenRouter account with a panel key.");
            } else requireThat(this.config.env.OPENROUTER_API_KEY, "Choose an OpenRouter account.");
            const model = text(body.model, "Jev model");
            requireThat(/^~?typesafe\/jev-[a-zA-Z0-9._-]+$/.test(model), "Enter an OpenRouter Jev model ID.");
            data.classifier = { accountId, model };
            return {};
        });
    }

    async submit(body, webhook = false) {
        this.store.expire();
        const scenario = record(this.scenarios, body.scenarioId, "Verification scenario");
        const sourceRepository = this.sourceRepository;
        requireThat(body.expectedSourceRepository === undefined || body.expectedSourceRepository === sourceRepository,
            "The source repository changed. Reopen this form to review it.", 409);
        const sample = !body.issueKey && !webhook;
        const liveSample = sample && body.liveSample === true;
        const demo = sample && !liveSample;
        if (liveSample) requireThat(scenario.id.startsWith("case-") && body.nodeId, "Choose a live worker and a maintenance scenario.");
        let ticket;
        if (sample) {
            ticket = loadScenario(this.config, scenario.id).ticket;
        } else {
            requireThat(!scenario.id.startsWith("guard-"), "Choose a maintenance scenario for Jira execution.");
            requireThat(this.jira, "Configure the Jira Cloud connection first.", 503);
            const key = text(body.issueKey, "Jira issue key", 64).toUpperCase();
            requireThat(/^[A-Z][A-Z0-9_]*-\d+$/.test(key), "Enter a Jira issue key.");
            if (webhook) {
                const existing = this.store.data.jobs.find(job => job.webhook && job.ticket.key === key);
                if (existing) return { id: existing.id, duplicate: true };
            }
            try {
                ticket = await this.jira.getIssue(key);
            } catch {
                throw new RequestError(502, "Could not read the Jira issue. Check the connection and permissions.");
            }
        }
        const violations = scanTicket(ticket, sourceRepository);
        const validation = validateTicket(ticket);
        const blocked = violations.length > 0;
        const status = blocked ? "blocked" : validation.ok ? "unassigned" : "needs_clarification";
        const job = {
            id: id(), scenarioId: scenario.id, sourceRepository, tools: scenario.tools, ticket, demo, liveSample, webhook, status,
            createdAt: clock(), finishedAt: terminal.includes(status) ? clock() : null,
            reason: blocked ? `Policy blocked this ticket (${violations.map(item => item.rule).join(", ")}).` : validation.question,
            nodeId: null
        };
        if (body.publishDemo === true) {
            requireThat(sample && scenario.id.startsWith("case-") && status === "unassigned", "Only maintenance demos can open a demo PR.");
            requireThat(this.publisher, "Configure the demo repository on the panel first.", 409);
            try {
                job.sampleSource = this.publisher.source(scenario.id);
            } catch {
                throw new RequestError(409, "The pinned rule is missing from the demo checkout. Check var/demo-repo on the panel.");
            }
            job.publication = { ...this.publisher.target, status: "pending" };
        }
        const inserted = this.store.change(data => {
            const existing = webhook && data.jobs.find(item => item.webhook && item.ticket.key === ticket.key);
            if (existing) return { id: existing.id, duplicate: true };
            if (liveSample && status === "unassigned") {
                const node = record(data.nodes, body.nodeId, "Node");
                const blocker = workerBlocker(data, node, job);
                requireThat(!blocker, blocker, 409);
                job.status = "queued";
                job.nodeId = node.id;
                job.routing = { method: "manual", version: id() };
            }
            data.jobs.push(job);
            return { id: job.id };
        });
        if (!inserted.duplicate && status === "unassigned" && !liveSample) await this.route(job.id);
        return inserted;
    }

    async route(jobId, nodeId) {
        this.store.expire();
        const job = record(this.store.data.jobs, jobId, "Job");
        requireThat(["unassigned", "queued"].includes(job.status), "Only waiting jobs can be routed.", 409);
        const candidates = this.candidates(job);
        const classifier = this.store.data.classifier;
        const routingAccount = this.classifierAccount();
        let selection;
        if (nodeId) {
            const blocker = workerBlocker(this.store.data, record(this.store.data.nodes, nodeId, "Node"), job);
            requireThat(!blocker, blocker, 409);
            selection = { nodeId, method: "manual", reason: "Assigned by an administrator." };
        } else {
            selection = await chooseNode(job.ticket, candidates, {
                key: routingAccount ? this.store.open(routingAccount.value)
                    : classifier?.accountId ? undefined : this.config.env.OPENROUTER_API_KEY,
                model: classifier?.value ? undefined : classifier?.model ?? this.config.env.JEV_MODEL
            });
        }
        return this.store.change(data => {
            const current = record(data.jobs, jobId, "Job");
            if (current.status !== job.status || current.routing?.version !== job.routing?.version) {
                return { id: current.id };
            }
            const node = data.nodes.find(item => item.id === selection.nodeId);
            const available = node && !workerBlocker(data, node, current);
            current.status = available ? "queued" : "unassigned";
            current.nodeId = available ? node.id : null;
            current.reason = !available && selection.nodeId ? "Node became unavailable. Waiting for a replacement." : selection.reason;
            const method = !available && selection.nodeId ? "waiting" : selection.method;
            current.routing = { method, confidence: selection.confidence, version: id() };
            return { id: current.id };
        });
    }

    candidates(job) {
        const data = this.store.data;
        const load = new Map();
        for (const item of data.jobs) {
            if (item.id !== job.id && ["queued", "running"].includes(item.status)) {
                load.set(item.nodeId, (load.get(item.nodeId) ?? 0) + 1);
            }
        }
        const previous = job.interruptions?.at(-1)?.nodeId;
        return data.nodes.filter(node => !workerBlocker(data, node, job))
            .map(node => ({ node, busy: Boolean(busyJob(data, node)), load: load.get(node.id) ?? 0 }))
            .sort((a, b) => a.busy - b.busy || Number(a.node.id === previous) - Number(b.node.id === previous)
                || a.load - b.load || (a.node.lastClaim ?? 0) - (b.node.lastClaim ?? 0))
            .map(entry => entry.node);
    }

    // Polling is the scheduling clock. The selection and claim have no intervening await.
    // Never call a paid classifier again during recovery or bypass a manual review.
    nextJob(node) {
        const data = this.store.data;
        if (busyJob(data, node) || workerBlocker(data, node)) return;
        for (const job of data.jobs) {
            const waiting = job.status === "unassigned" && job.routing?.method === "waiting";
            if (!waiting && job.status !== "queued") continue;
            if (workerBlocker(data, node, job)) continue;
            if (job.nodeId === node.id) return { job };
            if (job.routing?.method === "manual" || job.routing?.method === "review") continue;
            const target = data.nodes.find(item => item.id === job.nodeId);
            const blocked = !target || workerBlocker(data, target, job);
            if (!blocked && (!busyJob(data, target) || job.routing?.method === "jev")) continue;
            const choices = this.candidates(job);
            const selection = fallback(job.ticket, choices);
            if (selection.nodeId === node.id) return { job, selection };
            if (blocked && selection.method === "review") {
                this.store.change(next => {
                    const current = record(next.jobs, job.id, "Job");
                    current.status = "unassigned";
                    current.nodeId = null;
                    current.reason = selection.reason;
                    current.routing = { method: "review", version: id() };
                });
            }
        }
    }

    async publishDemo(jobId) {
        const job = record(this.store.data.jobs, jobId, "Job");
        requireThat(this.publisher && (job.demo || job.liveSample) && !job.webhook && job.status === "verified" && job.result?.patch,
            "Only verified demo patches can be published to the demo repository.", 409);
        const previous = job.publication;
        if (previous?.status === "published" || previous?.status === "publishing") return previous;
        const target = this.publisher.target;
        requireThat(!previous || (previous.repository === target.repository && previous.base === target.base),
            "The demo target changed. Start a new demo.", 409);
        const save = publication => this.store.change(data => {
            const current = record(data.jobs, jobId, "Job");
            current.publication = { ...target, ...publication };
            return current.publication;
        });
        save({ status: "publishing" });
        const result = await this.publisher.publish(job);
        return save(result);
    }

    recordCost(jobId, usd) {
        requireThat(Number.isFinite(usd) && usd >= 0 && usd <= 1_000_000, "Enter the provider charge in USD.");
        return this.store.change(data => {
            const job = record(data.jobs, jobId, "Job");
            requireThat(job.accountId && terminal.includes(job.status) && job.usage?.usd == null,
                "Only a completed live run with missing cost data can be updated.", 409);
            job.usage = { inputTokens: 0, outputTokens: 0, ...job.usage, usd, source: "manual", recordedAt: clock() };
            return {};
        });
    }

    cancel(jobId) {
        return this.store.change(data => {
            const job = record(data.jobs, jobId, "Job");
            requireThat(["unassigned", "queued"].includes(job.status), "Only waiting jobs can be cancelled.", 409);
            job.status = "cancelled";
            job.finishedAt = clock();
            job.reason = "Cancelled by an administrator.";
            return {};
        });
    }

    pair(nodeId, body) {
        const credential = text(body.credential, "worker credential", 64);
        requireThat(/^[\w-]{43}$/.test(credential), "Invalid worker credential.");
        return this.store.change(data => {
            const node = record(data.nodes, nodeId, "Node");
            if (same(node.credential, digest(credential))) return {};
            requireThat(node.pairing?.expiresAt > Date.now() && typeof body.code === "string"
                && same(node.pairing.hash, digest(body.code)), "Enrollment code is invalid or expired.", 401);
            requireThat(!node.revokedCredentials?.includes(digest(credential)),
                "Use a fresh worker credential for this enrollment.", 409);
            delete node.availableTools;
            delete node.platform;
            delete node.canRunLive;
            node.credential = digest(credential);
            node.pairing = null;
            node.lastSeen = Date.now();
            return {};
        });
    }

    worker(nodeId, credential, action, body) {
        this.store.expire();
        const node = record(this.store.data.nodes, nodeId, "Node");
        requireThat(credential && same(node.credential, digest(credential)), "Worker access denied.", 401);
        const now = Date.now();
        // Liveness alone can be recovered on the next poll after a panel restart.
        if (action === "poll") {
            node.lastSeen = now;
            if (Array.isArray(body.tools)) {
                node.availableTools = node.tools.filter(tool => body.tools.includes(tool));
            }
            if (typeof body.platform === "string") node.platform = body.platform.slice(0, 60);
            node.canRunLive = body.live === true;
            node.hasOpenRouterKey = body.hasOpenRouterKey === true;
            node.cliMissing = ["opencode", "codex", "claude"].includes(node.agent)
                && Array.isArray(body.installed) && !body.installed.includes(node.agent);
            const next = this.nextJob(node);
            if (!next) return {};
            return this.store.change(data => {
                const job = record(data.jobs, next.job.id, "Job");
                if (next.selection) {
                    job.routing = { method: next.selection.method, version: id(), previousNodeId: job.nodeId };
                    job.nodeId = node.id;
                }
                record(data.nodes, node.id, "Node").lastClaim = now;
                const account = data.accounts.find(item => item.id === node.accountId);
                const secrets = Object.fromEntries(data.secrets.filter(item => item.nodeIds.includes(nodeId))
                    .map(item => [item.name, this.store.open(item.value)]));
                job.status = "running";
                job.reason = null;
                job.startedAt = clock();
                job.accountId = account?.id ?? null;
                job.model = node.model ?? account?.model ?? null;
                job.rates = account && (!node.model || node.model === account.model)
                    ? { input: account.inputRate, output: account.outputRate } : null;
                job.claim = token();
                job.leaseUntil = lease();
                return { job: { id: job.id, claim: job.claim, scenarioId: job.scenarioId, sourceRepository: job.sourceRepository, ticket: job.ticket,
                    demo: job.demo, liveSample: job.liveSample, sampleSource: job.sampleSource },
                    agent: node.agent, account: !account ? null : account.workerKey
                        ? { workerKey: true, model: job.model }
                        : { key: this.store.open(account.value), model: job.model }, secrets };
            });
        }
        return this.store.change(data => {
            const job = record(data.jobs, body.id, "Job");
            requireThat(job.nodeId === nodeId && typeof body.claim === "string" && same(job.claim, body.claim), "Job claim rejected.", 409);
            if (action === "complete" && job.result) return {};
            requireThat(job.status === "running", "Job lease ended.", 409);
            record(data.nodes, node.id, "Node").lastSeen = now;
            if (action === "renew") {
                applyProgress(job, body.progress);
                job.leaseUntil = lease();
                return {};
            }
            requireThat(action === "complete" && terminal.includes(body.status) && body.status !== "cancelled", "Invalid completion.");
            applyProgress(job, body.progress);
            job.usage = priceUsage(node.agent, job.rates, body.usage ?? {});
            job.status = body.status;
            delete job.sampleSource;
            if (job.publication && body.status !== "verified") job.publication.status = "skipped";
            job.reason = typeof body.reason === "string" ? body.reason.slice(0, 1000) : null;
            job.result = {
                summary: body.summary ?? null,
                body: body.status === "verified" && typeof body.body === "string" ? body.body.slice(0, 60000) : null,
                patch: body.status === "verified" && typeof body.patch === "string" ? body.patch.slice(0, 65536) : null
            };
            job.finishedAt = clock();
            return {};
        });
    }
}
