import { matchingKeywords } from "./keywords.js";

const app = document.querySelector("#app");
const notice = document.querySelector("#notification");
const icons = {
    fleet: "server", bench: "activity",
    jobs: "list-todo",
    account: "credit-card",
    key: "key-round",
    route: "route",
    exit: "log-out",
    plus: "plus",
    general: "code-xml",
    web: "panels-top-left",
    mobile: "smartphone",
    close: "x", play: "play", activity: "activity", check: "circle-check", fail: "circle-x",
    clock: "clock-3", retry: "rotate-ccw", download: "download", patch: "file-diff",
    search: "search", next: "chevron-right", back: "chevron-left", copy: "copy", pr: "git-pull-request", pause: "pause", branch: "git-branch"
};
const pages = {
    fleet: ["Node fleet", "Nodes"],
    jobs: ["Ticket queue", "Tickets"],
    bench: ["SWE-bench", "Bench", "Review the last 20 imported reports. Imports never change ticket or publication status."],
    account: ["Provider accounts", "Accounts", "Manage credentials and track usage for the current month."],
    key: ["Shared secrets", "Secrets", "Choose which workers receive each secret when they claim a job."],
    route: ["Routing", "Routing", "Choose how tickets reach eligible workers."]
};
const labels = {
    verified: ["Verified", "good"], failed: ["Failed", "bad"], blocked: ["Blocked", "bad"],
    needs_clarification: ["Needs clarification", "wait"], queued: ["Queued", "wait"],
    running: ["Running", "live"], unassigned: ["Needs a node", "wait"], cancelled: ["Cancelled", ""]
};
let state;
let page;
let editor = null;
let noticeTimer;
let rendered = "";
let refreshRequest;
let catalog;
let catalogRequest;
let jobFilter = "all";
let jobQuery = "";
let nodeQuery = "";
let nodeFilter = "all";
let listScroll = 0;
let editorTrigger;
let sessionVersion = 0;
const selectedJob = () => location.hash.match(/^#jobs\/([a-f0-9]{16})$/)?.[1];
const accountType = agent => agent === "opencode" ? "openrouter" : agent;

const h = (value = "") => String(value ?? "").replace(/[&<>"']/g, name =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[name]);
const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="/lucide.svg#${icons[name]}"></use></svg>`;
const mark = '<img class="brand-mark" width="28" height="28" src="/mark.svg" alt="">';
const brand = () => `<a class="brand" href="#fleet">${mark}Jira AI Engineer</a>`;
const button = (label, action, id = "", kind = "", symbol = "") =>
    `<button type="button" class="${kind}" data-action="${action}" data-id="${h(id)}">${symbol ? icon(symbol) : ""}${h(label)}</button>`;
const status = (label, tone = "") => `<span class="status ${tone}">${h(label)}</span>`;
const option = (value, label, selected) => `<option value="${h(value)}"${value === selected ? " selected" : ""}>${h(label)}</option>`;
const dollars = value => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 }).format(value);
const byId = (list, id) => list.find(item => item.id === id);
const post = (url, body = {}) => api(url, body);

async function api(url, body) {
    let response, data;
    try {
        response = await fetch(url, {
            signal: AbortSignal.timeout(30000),
            ...(body === undefined ? {} : {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
            })
        });
        data = await response.json();
    } catch {
        throw new Error(body ? "Connection interrupted. Check the dashboard before submitting again." : "Check that the panel is running and try again.");
    }
    if (!response.ok) {
        if (response.status === 401 && url !== "/api/login" && state) showLogin("Your session expired. Sign in to continue.");
        throw Object.assign(new Error(data.error), { status: response.status });
    }
    return data;
}

function notify(message, error = false) {
    notice.textContent = message;
    notice.classList.toggle("error", error);
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.hidden = true; }, 5000);
}

function showLogin(message = "Sign in with the admin token for this panel.") {
    sessionVersion++;
    state = null;
    benchmarks = undefined;
    page = null;
    editor = null;
    mapPage = 0;
    jobQuery = nodeQuery = "";
    jobFilter = nodeFilter = "all";
    document.title = "Sign in · Jira AI Engineer";
    app.innerHTML = `<main id="main" class="login"><div class="login-card">
        ${mark}<h1>Jira AI Engineer</h1>
        <p class="muted">${h(message)}</p>
        <form data-form="login">
            <label>Admin token<input type="password" name="token" autocomplete="current-password" required></label>
            <button type="submit" class="primary">Sign in</button>
            <div class="form-error" role="alert" hidden></div>
        </form>
        <details><summary>Where is my token?</summary>
            ${location.protocol === "https:"
                ? '<p>Use the <code>JAI_ADMIN_TOKEN</code> configured on the dashboard service. On Railway, open the service’s Variables tab.</p>'
                : '<p>Run <code>npm run panel:open</code> locally to sign in, or use <code>var/fleet/admin-token</code> or the configured <code>JAI_ADMIN_TOKEN</code>.</p>'}
        </details></div></main>`;
    document.querySelector('[name="token"]').focus();
}

function selectedPage() {
    const [hash] = location.hash.slice(1).split("/");
    return Object.hasOwn(pages, hash) ? hash : "fleet";
}

function showPage() {
    page = selectedPage();
    editor = null;
    rendered = "";
    listScroll = 0;
    editorTrigger = null;
    const [title, , intro] = pages[page];
    document.title = `${title} · Jira AI Engineer`;
    const actions = {
        bench: `<div class="actions"><input id="bench-file" type="file" accept=".json" hidden>${button("Import report", "bench-import", "", "primary", "plus")}</div>`,
        fleet: `<div class="actions">${button("Run demo", "demo", "", "", "play")}${button("Create node", "new-node", "", "primary", "plus")}</div>`,
        jobs: `<div class="actions">${button("Submit ticket", "new-job", "", "", "plus")}${button("Run demo", "demo", "", "primary", "play")}</div>`,
        account: button("Add account", "new-account", "", "primary", "plus"),
        key: button("Add secret", "new-secret", "", "primary", "plus"),
        route: button("Configure Jev", "classifier", "", "primary")
    };
    app.innerHTML = `<header class="topbar"><div class="frame bar-content">${brand()}
            <nav aria-label="Administration">${Object.entries(pages).map(([id, info]) =>
                `<a href="#${id}"${page === id ? ' aria-current="page"' : ""}>${icon(id)}${info[1]}</a>`).join("")}</nav>
            <div class="session"><span class="connection" role="status">Connected</span>
                <button type="button" class="flat" data-action="logout" aria-label="Sign out" title="Sign out">${icon("exit")}</button>
            </div>
        </div></header>
        <main id="main" tabindex="-1" class="frame content" data-page="${page}">
            <div class="heading"><div><h1>${title}</h1>${intro ? `<p>${intro}</p>` : ""}</div>${actions[page]}</div>
            <section id="editor" aria-label="Editor"></section>
            <div id="view"></div>
        </main>`;
    paint();
    if (page === "bench") loadBenchmarks();
    if (selectedJob()) jobDetails(selectedJob(), false);
    if (location.hash === "#jobs/demo") demoForm();
}

const empty = (symbol, title, copy, action = "") => `<div class="empty">
    <span class="empty-icon">${icon(symbol)}</span><h3>${title}</h3><p>${copy}</p>${action}</div>`;
const surface = (title, body, aside = "") =>
    `<section class="surface"><div class="section-head"><h2>${title}</h2>${aside}</div>${body}</section>`;
const list = rows => `<ul class="list">${rows.join("")}</ul>`;
const row = (title, meta, actions) => `<li><div class="list-row"><div>
    <h3>${title}</h3><p class="meta">${meta}</p></div><div class="actions">${actions}</div></div></li>`;
const activeRun = node => state.jobs.find(job => job.nodeId === node.id && job.status === "running");
const nodeLabels = {
    ready: ["Ready", "good"], running: ["Running", "live"], held: ["On hold", "wait"],
    waiting: ["Waiting", "wait"], paused: ["Paused", "wait"], offline: ["Offline"],
    installing: ["Installing", "live"], failed: ["Setup failed", "bad"], pending: ["Awaiting pairing", "wait"]
};
function nodeStatus(node) {
    if (node.setup?.running) return "installing";
    if (!node.paired) return node.setup?.failed ? "failed" : "pending";
    if (node.paused) return "paused";
    if (!node.online) return "offline";
    if (node.blocker) return "held";
    if (activeRun(node)) return "running";
    return node.waitingFor ? "waiting" : "ready";
}
const nodeState = node => status(...nodeLabels[nodeStatus(node)]);
const jobState = job => job.status === "unassigned" && job.routing?.method === "waiting"
    ? status("Waiting for worker", "wait") : status(...(labels[job.status] ?? [job.status]));
const jobSource = job => job.demo ? "Fixture replay" : job.liveSample ? "Live sample" : "Jira Cloud";
const repositoryLink = repository => repository
    ? `<a href="https://github.com/${h(repository)}" target="_blank" rel="noopener noreferrer">${h(repository)}</a>`
    : "Worker configuration";
const stamp = date => new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
}).format(new Date(date));
const elapsed = job => {
    const seconds = Math.max(0, Math.round(((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) - Date.parse(job.startedAt ?? job.createdAt)) / 1000));
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

const nodeProfile = node => node.profile ?? state.templates[node.template];

function templateLibrary() {
    const entries = Object.entries(state.templates).sort(([, a], [, b]) => Number(Boolean(b.custom)) - Number(Boolean(a.custom)));
    return `<aside class="surface" aria-label="Node templates">
        <div class="section-head"><h2>Node templates</h2>${button("New template", "new-template", "", "compact", "plus")}</div>
        ${entries.map(([id, template]) => {
            const agent = template.custom ? state.agentNames[template.agent] : "";
            const tools = template.tools.map(tool => state.toolNames[tool]).join(", ");
            return `<div class="template-line" role="group" aria-label="${h(template.name)}">
                ${icon(template.custom ? "fleet" : id)}
                <div><h3>${h(template.name)}</h3><p>${agent ? h(agent) + " / " : ""}${h(tools)}</p></div>
                <div class="actions">
                    ${template.custom ? button("Edit", "edit-template", id, "flat compact") : ""}
                    <button type="button" class="flat compact" data-action="copy-template" data-id="${h(id)}"
                        title="Duplicate" aria-label="Duplicate">${icon("copy")}</button>
                    ${button("Use template", "new-node", id, "compact")}
                </div>
            </div>`;
        }).join("")}</aside>`;
}

function workerRows() {
    const { nodes, accounts, agentNames, toolNames } = state;
    const search = nodeQuery.toLowerCase().trim();
    const matches = nodes.filter(node => {
        if (nodeFilter !== "all" && nodeStatus(node) !== nodeFilter) return false;
        const account = byId(accounts, node.accountId);
        return [node.name, agentNames[node.agent], node.model ?? account?.model, account?.name, nodeProfile(node).name,
            ...node.tools, ...node.tools.map(tool => toolNames[tool])].join(" ").toLowerCase().includes(search);
    });
    if (!matches.length) return empty("search", "No matching nodes", "Try another name, tool or state.", button("Clear filters", "clear-nodes"));
    return `<table class="workers" aria-label="Worker nodes">
        <thead><tr><th scope="col">Node</th><th scope="col">Status</th><th scope="col">Agent and model</th>
            <th scope="col">Runtime tools</th><th scope="col">Latest run</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody>${matches.map(node => {
            const account = byId(accounts, node.accountId);
            const job = activeRun(node) ?? state.jobs.find(job => job.nodeId === node.id || job.interruptions?.some(entry => entry.nodeId === node.id));
            const latest = job ? `<a class="last-run" href="#jobs/${job.id}" title="${stamp(job.createdAt)}">
                <code>${h(job.ticket.key)}</code><small>${h(job.nodeId !== node.id ? "Interrupted" : job.status === "running" ? job.progress?.at(-1)?.title ?? "Starting" : labels[job.status]?.[0])}</small>
            </a>` : '<span class="muted">No runs yet</span>';
            const useSetup = !node.paired && !node.setup?.running;
            const help = node.setup?.running || (!node.paired && node.setup?.failed) ? node.setup.message
                : useSetup || node.paused || !node.online || node.costReviewJobId ? "" : node.blocker;
            const model = node.model ?? account?.model;
            return `<tr>
                <th scope="row"><div class="worker-name">
                    <span class="machine${node.online ? " connected" : ""}">${icon("fleet")}</span>
                    <div>${h(node.name)}<small>${h(nodeProfile(node).name)}</small></div>
                </div></th>
                <td class="worker-state">${nodeState(node)}${help ? `<small class="worker-help">${h(help)}</small>` : ""}</td>
                <td class="worker-agent">${h(agentNames[node.agent])}${model ? `<small>${h(model)}</small>` : ""}</td>
                <td class="worker-tools"><div>${node.tools.map(tool =>
                    node.availableTools && !node.availableTools.includes(tool)
                        ? `<span class="missing-tool">${h(toolNames[tool])} missing</span>` : `<span>${h(toolNames[tool])}</span>`).join("")}</div></td>
                <td class="worker-run">${latest}</td>
                <td class="worker-action">${button(useSetup ? "Set up" : "Manage", "manage-node", node.id, "compact")}</td>
            </tr>`;
        }).join("")}</tbody></table>`;
}

function accountWarnings() {
    return state.accounts.filter(account => account.unpricedJobId && account.enabled && account.budget != null).map(account => {
        const held = state.nodes.filter(node => node.costReviewJobId === account.unpricedJobId);
        if (!held.length) return "";
        return `<div class="account-warning">${icon("clock")}
            <span><strong>${held.length} ${held.length === 1 ? "worker" : "workers"} on hold.</strong> Review the missing charge for ${h(account.name)} to resume work.</span>
            <a href="#jobs/${h(account.unpricedJobId)}">Review cost ${icon("next")}</a></div>`;
    }).join("");
}

function recentRuns() {
    const jobs = [...state.jobs].sort((a, b) => Number(b.status === "running") - Number(a.status === "running")).slice(0, 5);
    const runs = jobs.map(job => `<li><a href="#jobs/${job.id}" class="recent-run">
        <span class="run-title"><code>${h(job.ticket.key)}</code><span>${h(job.ticket.title)}</span></span>
        <span class="run-worker">${h(byId(state.nodes, job.nodeId)?.name ?? "Unassigned")}</span>
        ${jobState(job)}<time datetime="${h(job.createdAt)}">${stamp(job.createdAt)}</time>
    </a></li>`);
    return surface("Recent runs", runs.length ? list(runs) : empty("jobs", "No runs yet", "Run a demo to test a connected worker.",
        button("Run demo", "demo", "", "", "play")), `<a class="more" href="#jobs">All tickets ${icon("next")}</a>`);
}

let mapPage = 0;
const supports = (node, job) => job.tools.every(tool => (node.availableTools ?? node.tools).includes(tool));
const platformName = node => node.platform?.replace("darwin", "macOS").replace("linux", "Linux").replace("win32", "Windows");

// Keep endpoints in registration order. A heartbeat must never move a button under the pointer.
function topology(nodes) {
    if (!nodes.length) return "";
    const pages = Math.ceil(nodes.length / 4);
    mapPage = Math.min(mapPage, pages - 1);
    const group = nodes.slice(mapPage * 4, mapPage * 4 + 4);
    const jobs = state.jobs.filter(job => ["queued", "unassigned"].includes(job.status));
    const review = jobs.filter(job => job.routing?.method === "review").length;
    const paging = pages > 1 ? `<div class="map-pages">
        ${button("Previous", "map-back", "", "compact flat", "back")}
        <span>${mapPage + 1} / ${pages}</span>
        ${button("Next", "map-next", "", "compact flat", "next")}</div>` : "";
    const links = group.map((node, i) => {
        const y = (i + .5) * 100 / group.length;
        const path = `M0 50 C52 50 42 ${y} 100 ${y}`;
        return `<path class="${nodeStatus(node)}" d="${path}"/>`;
    }).join("");
    return `<section class="network surface" aria-label="Live dispatch">
        <div class="map-caption"><h2>${icon("route")} Dispatch</h2>${paging}</div>
        <div class="map-grid">
            <a class="map-queue" href="#jobs"><span>Waiting tickets</span><strong>${jobs.length}</strong>
                <small>${review ? review + " need review" : jobs.length ? "View queue" : "Queue clear"} ${icon("next")}</small></a>
            <div class="map-trunk${jobs.length ? " flowing" : ""}"></div>
            <a class="hub" href="#route" aria-label="View routing settings">
                <span>${mark}</span><b>${state.jevConfigured ? "Jev" : "Rules"}</b></a>
            <div class="wire-box"><svg class="wires" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${links}</svg></div>
            <div class="endpoints">${group.map(node => {
                const run = activeRun(node);
                const queued = jobs.filter(job => job.nodeId === node.id).length;
                const description = run ? run.ticket.key + " · " + (run.progress?.at(-1)?.title ?? "Starting")
                    : queued ? queued + " queued" : platformName(node) ?? nodeProfile(node).name;
                return `<button class="endpoint ${nodeStatus(node)}" data-action="manage-node" data-id="${node.id}" title="${h(node.name)}">
                    ${icon("fleet")}<b>${h(node.name)}</b><small>${h(description)}</small>${nodeState(node)}</button>`;
            }).join("")}</div>
        </div></section>`;
}


function fleetView() {
    const { nodes, openJobs, accounts } = state;
    const ready = nodes.filter(node => nodeStatus(node) === "ready").length;
    const running = nodes.filter(activeRun).length;
    const spend = dollars(accounts.reduce((sum, account) => sum + account.spent, 0));
    const filter = nodes.length ? `<div class="node-controls">
        <label class="queue-search">${icon("search")}<input type="search" id="node-query" aria-label="Search nodes" placeholder="Search nodes" value="${h(nodeQuery)}"></label>
        <select id="node-filter" aria-label="Filter node status">${option("all", "All states", nodeFilter)}
            ${Object.entries(nodeLabels).map(([id, [label]]) => option(id, label, nodeFilter)).join("")}</select>
    </div>` : "";
    return `<div class="fleet-summary">
        <span>${icon("fleet")}<b>${nodes.filter(node => node.online).length}/${nodes.length}</b> online</span>
        <span>${icon("check")}<b>${ready}</b> ready</span>
        <a href="#jobs">${icon("activity")}<b>${running}</b> running</a>
        <a href="#jobs">${icon("jobs")}<b>${openJobs}</b> open ${openJobs === 1 ? "ticket" : "tickets"}</a>
        <a href="#account">${icon("account")}<b>${spend}</b> this month</a>
    </div>
    ${topology(nodes)}
    <section class="surface fleet-panel">
        <div class="section-head"><h2>Worker nodes</h2>${filter}</div>
        <div id="worker-rows">${nodes.length ? workerRows()
            : empty("fleet", "No nodes yet", "Create a node from a template and connect your first worker.", button("Create node", "new-node", "", "primary", "plus"))}</div>
        ${accountWarnings()}
    </section>
    <div class="fleet-lower">${recentRuns()}${templateLibrary()}</div>`;
}
const filters = {
    all: ["All", () => true],
    open: ["Open", job => ["running", "queued", "unassigned"].includes(job.status)],
    attention: ["Needs attention", job => job.publication?.status === "failed" || ["failed", "blocked", "needs_clarification", "unassigned"].includes(job.status)],
    verified: ["Verified", job => job.status === "verified"]
};

function queueRows() {
    const query = jobQuery.toLowerCase().trim();
    const jobs = state.jobs.filter(job => filters[jobFilter][1](job) && [
        job.ticket.key, job.ticket.title, job.model, jobSource(job), job.sourceRepository, byId(state.nodes, job.nodeId)?.name
    ].join(" ").toLowerCase().includes(query));
    jobs.sort((a, b) => Number(filters.open[1](b)) - Number(filters.open[1](a)));
    if (!jobs.length) return empty("search", "No matching runs", "Try another search or status.", button("Clear filters", "clear-filter"));
    return list(jobs.map(job => {
        const worker = byId(state.nodes, job.nodeId)?.name;
        const info = [jobSource(job), job.sourceRepository, worker, job.routing?.method === "jev" ? "Jev" : null, stamp(job.createdAt),
            job.finishedAt && job.startedAt ? elapsed(job) : null].filter(Boolean);
        const note = job.status === "running" ? job.progress?.at(-1)?.title ?? "Starting worker"
            : job.publication?.error ?? (job.publication?.status === "publishing" ? "Opening pull request…" : job.reason);
        const pr = job.publication?.status === "published" ? `<a href="${h(job.publication.url)}" target="_blank" rel="noopener noreferrer">PR #${job.publication.number}</a>` : "";
        return `<li class="job-row"${selectedJob() === job.id ? ' aria-current="true"' : ""}>
            <div class="job-summary"><a href="#jobs/${job.id}"><strong>${h(job.ticket.key)}</strong> ${h(job.ticket.title)}</a>
            <p class="meta">${info.map(value => `<span>${h(value)}</span>`).join("")}${pr}</p>
            ${note ? `<p class="job-note ${job.status === "failed" ? "failure" : ""}">${h(note)}</p>` : ""}</div>
            ${jobState(job)}${button("Details", "job-details", job.id, "flat", "next")}</li>`;
    }));
}

function jobsView() {
    const body = state.jobs.length ? `<div class="queue-tools">
        <div class="filters" role="group" aria-label="Filter runs">${Object.entries(filters).map(([id, [label, matches]]) =>
            `<button type="button" data-action="filter" data-id="${id}" aria-pressed="${jobFilter === id}">${label} <span>${state.jobs.filter(matches).length}</span></button>`).join("")}</div>
        <label class="queue-search">${icon("search")}<input type="search" aria-label="Search runs" placeholder="Ticket, worker or model" value="${h(jobQuery)}"></label>
        </div><div id="queue-rows">${queueRows()}</div>` :
        empty("jobs", "No tickets yet", "Try a sample ticket with a fixture or a live worker.", button("Run your first demo", "demo"));
    const source = `<section class="surface source-repository">
        <div>${icon("branch")}<h2>Source repository</h2>${repositoryLink(state.sourceRepository)}</div>
        ${button("Change repository", "source-repository")}</section>`;
    return source + surface("Recent runs", body, state.jiraConfigured ? status("Jira connected", "good") : '<span class="muted">Jira not connected</span>');
}

function accountView() {
    const rows = state.accounts.map(account => {
        const capped = account.budget != null;
        const enabled = !account.enabled ? status("Disabled") : capped && account.spent >= account.budget ? status("Cap reached", "bad")
            : capped && account.unpriced ? status("On hold", "wait") : status("Enabled", "good");
        const usage = account.budget > 0 ? `<progress aria-label="Monthly spending for ${h(account.name)}" max="${account.budget}" value="${Math.min(account.spent, account.budget)}"></progress>` : "";
        return `<li class="provider">
            <div><h3>${h(account.name)}</h3><span class="muted">${h(state.accountNames[account.agent])}${account.workerKey ? " (key on worker)" : ""}</span></div>
            <div><code>${h(account.model)}</code>
                <p class="muted">${account.inputTokens.toLocaleString()} input / ${account.outputTokens.toLocaleString()} output tokens</p></div>
            <div class="usage"><strong>${dollars(account.spent)}</strong> ${capped ? `of ${dollars(account.budget)} limit` : "tracked"}${usage}
                ${account.unpriced ? `<a href="#jobs/${h(account.unpricedJobId)}">Review missing cost (${account.unpriced})</a>` : ""}</div>
            <div class="actions">${enabled}${button("Edit", "edit-account", account.id, "compact")}</div></li>`;
    });
    return surface("API accounts", rows.length ? list(rows)
        : empty("account", "No provider accounts", "Add a provider API key and choose a default model for your workers.", button("Add an account", "new-account")));
}
function secretView() {
    const rows = state.secrets.map(secret => row(`<code>${h(secret.name)}</code>`,
        secret.nodeIds.map(id => h(byId(state.nodes, id)?.name)).join(" · "),
        button("Rotate or rescope", "edit-secret", secret.id) + button("Remove", "delete-secret", secret.id, "danger")));
    return surface("Node-scoped secrets", rows.length ? list(rows)
        : empty("key", "No shared secrets", "Assign an SIE credential or a worker integration secret to selected nodes.", button("Add a secret", "new-secret")));
}

function routeView() {
    return surface("Ticket classifier", list([
        row("Jev via OpenRouter", state.classifier ? h(state.classifier.model) : state.jevConfigured ? "Using the OpenRouter environment key" : "Select an OpenRouter account to enable model routing.",
            state.jevConfigured ? status("Configured", "good") : status("Optional")),
        row("Template rules", "When Jev is unavailable, the most matching custom keywords win. Ties favor the least busy eligible worker. With no matches, the built-in rules apply.", '<a href="#fleet">Node templates</a>'),
        row("Worker recovery", "Waiting tickets start on the next compatible poll. Interrupted automatic fixtures can run up to three times. Live and manually pinned runs require review after interruption.", '<a href="#jobs">View history</a>'),
        row("Manual routing", "Review undecided tickets and assign an eligible worker from the ticket queue.", `<a class="button" href="#jobs">Open queue</a>`)
    ]));
}

function matchingControl(view, control) {
    if (control.isConnected) return control;
    if (control.id) return document.getElementById(control.id);
    if (control.type === "search") return view.querySelector(".queue-search input");
    if (control.href) return [...view.querySelectorAll("a")].find(el => el.href === control.href);
    return [...view.querySelectorAll("button[data-action]")].find(el =>
        el.dataset.action === control.dataset.action && el.dataset.id === control.dataset.id);
}

let benchmarks;
const benchKinds = { gold: "Gold control", predictions: "Predictions", fixture: "Fixture replay", live: "Live draft" };
const benchTitle = item => item.dataset === "lite" ? "SWE-bench Lite" : "Fleet ESLint";
const benchTone = { resolved: "good", error: "bad", unresolved: "wait", empty: "" };

async function loadBenchmarks() {
    const current = sessionVersion;
    try {
        const reports = await api("/api/benchmarks");
        if (sessionVersion !== current) return;
        benchmarks = reports;
        if (page === "bench") paint();
    } catch (error) {
        notify(error.message, true);
    }
}

app.addEventListener("change", async event => {
    if (event.target.id !== "bench-file") return;
    const file = event.target.files[0];
    if (!file) return;
    try {
        if (file.size > 256 * 1024) throw Error("Choose a fleet.json summary up to 256 KB.");
        const { id } = await post("/api/benchmarks", JSON.parse(await file.text()));
        await loadBenchmarks();
        if (page === "bench") location.hash = "#bench/" + id;
    } catch (error) {
        notify(error instanceof SyntaxError ? "Choose a valid fleet.json summary." : error.message, true);
    } finally { event.target.value = ""; }
});

function benchView() {
    const guide = `<div class="bench-guide">
        <h2>Run a benchmark</h2>
        <p>Use a separate Docker host with uv. Import only the generated <code>fleet.json</code> summary.</p>
        <pre>npm run swebench -- --gold sympy__sympy-20590</pre>
        <pre>npm run swebench -- --predictions predictions.jsonl</pre>
        <pre>npm run swebench -- --run path/to/export.json</pre>
        <p>Export a verified ESLint draft from Tickets. Custom tasks and gold controls stay separate from model scores.</p></div>`;
    if (!benchmarks) return '<p class="muted">Loading benchmark history…</p>';
    if (!benchmarks.length) return `<section class="surface">${guide}</section>`;
    const selected = byId(benchmarks, location.hash.split("/")[1]) ?? benchmarks[0];
    const { rows, created, kind, harness, model } = selected;
    const count = key => rows.filter(item => item.outcome === key).length;
    const resolved = count("resolved");
    const ratio = group => {
        const values = rows.map(r => r[group]).filter(Boolean);
        const sum = index => values.reduce((n, pair) => n + pair[index], 0);
        return sum(1) ? sum(0) + " / " + sum(1) : "—";
    };
    const metric = (label, value) => `<div><span>${label}</span><strong>${value}</strong></div>`;
    const score = Math.round(resolved / rows.length * 1000) / 10;
    const result = rows.map(item => {
        const stats = group => item[group]?.[1] ? item[group].join("/") : "—";
        const detail = item.infra ? " · Infrastructure" : item.ambiguous ? " · Ambiguous failure" : "";
        const job = item.sourceRun && state.jobs.find(j => j.result?.runId === item.sourceRun && j.result?.patchDigest === item.sha
            && j.result?.baseSha === item.base && "jai__" + j.scenarioId === item.instance);
        return row(h(item.instance) + (job ? ` · <a href="#jobs/${job.id}">View ticket</a>` : ""),
            `Fail → pass ${stats("FAIL_TO_PASS")} · Pass → pass ${stats("PASS_TO_PASS")}${detail}<br>
            <code>Base ${h(item.base.slice(0, 10))} · Patch ${h(item.sha.slice(0, 12))}</code>`, status(item.outcome, benchTone[item.outcome]));
    });
    return `<div class="bench-layout"><div>
        ${surface(benchTitle(selected), `<div class="bench-score">
            <p>${h(model)} · Harness ${h(harness)} · ${stamp(created)}</p>
            <div class="bench-metrics">
                ${metric("Resolved", resolved + " / " + rows.length)}
                ${metric("Fail → pass", ratio("FAIL_TO_PASS"))}
                ${metric("Pass → pass", ratio("PASS_TO_PASS"))}
                ${metric("Errors / empty", count("error") + " / " + count("empty"))}
            </div>
            <progress aria-label="Resolution rate" max="100" value="${score}"></progress>
            <p>${score}% of submitted instances resolved. Test totals use reported checks only.</p>
        </div>`, status(benchKinds[kind], kind === "gold" ? "wait" : "live"))}
        ${surface("Instances", list(result))}</div>
        <aside>${surface("Imported runs", `<div class="bench-history">${benchmarks.map(item =>
            `<a href="#bench/${item.id}" ${item.id === selected.id ? 'aria-current="true"' : ""}>
            <strong>${benchTitle(item)} · ${benchKinds[item.kind]}</strong>
            <span>${h(item.rows.length === 1 ? item.rows[0].instance : item.rows.length + " instances")}</span>
            <span>${h(item.model)} · ${stamp(item.created)} · ${item.id.slice(4, 10)}</span></a>`).join("")}</div>`)}
        <section class="surface">${guide}</section></aside></div>`;
}

function paint() {
    const view = document.querySelector("#view");
    if (!view) return;
    const next = ({ fleet: fleetView, bench: benchView, jobs: jobsView, account: accountView, key: secretView, route: routeView })[page]();
    if (rendered === next) return;
    const active = document.activeElement;
    const focus = view.contains(active) ? active : null;
    const caret = focus?.selectionStart;
    view.innerHTML = next;
    rendered = next;
    if (focus) {
        const equivalent = matchingControl(view, focus);
        equivalent?.focus({ preventScroll: true });
        if (caret != null) equivalent?.setSelectionRange(caret, caret);
    }
}

const field = (label, name, value = "", attributes = "") =>
    `<label>${label}<input name="${name}" value="${h(value)}" ${attributes}></label>`;
const select = (label, name, choices, value) =>
    `<label>${label}<select name="${name}" aria-label="${h(label)}" required>${choices.map(([id, title]) => option(id, title, value)).join("")}</select></label>`;
const check = (label, name, value, checked) =>
    `<label class="check"><input type="checkbox" name="${name}" value="${h(value)}"${checked ? " checked" : ""}>${h(label)}</label>`;
const form = (type, content, submit, id = "") => `<form data-form="${type}" data-id="${h(id)}">${content}
    <div class="actions"><button type="submit" class="primary">${submit}</button></div><div class="form-error" role="alert" hidden></div></form>`;

function showEditor(title, description, body, kind, id = "", focus = true) {
    if (!["job-details", "missing-job"].includes(kind) && selectedJob()) history.replaceState(null, "", "#jobs");
    if (!editor) listScroll = window.scrollY;
    editor = { kind, id };
    const target = document.querySelector("#editor");
    target.dataset.kind = kind;
    target.innerHTML = `${button(`Back to ${pages[page][1]}`, "close", "", "flat back", "back")}
        <div class="surface editor-panel"><div class="editor-title"><h1 tabindex="-1">${h(title)}</h1>
        ${description ? `<p class="muted">${h(description)}</p>` : ""}</div>${body}</div>`;
    if (focus) {
        window.scrollTo(0, 0);
        target.querySelector("h1").focus({ preventScroll: true });
    }
}

function toolPicker() {
    return `<fieldset class="runtime-tools"><legend>Runtime tools</legend>
        <p class="field-help">Node.js and Git are included. Docker installs your selections during the build. Local workers need these tools on their PATH.</p>
        <div id="tools-field">${Object.entries(state.toolNames).filter(([id]) => id !== "node")
            .map(([id, name]) => check(name, "tools", id, false)).join("")}</div></fieldset>`;
}

function agentPicker() {
    return `<div class="form-grid">${select("Agent", "agent", Object.entries(state.agentNames), "fixture")}
        <div id="account-field"></div></div><div id="node-model" hidden></div>`;
}

function applyDefaults(form, profile) {
    form.elements.agent.value = profile.agent ?? "fixture";
    for (const input of form.querySelectorAll('[name="tools"]')) input.checked = profile.tools.includes(input.value);
    updateNodeAccount(form, profile);
    if (form.dataset.form === "node") {
        form.dataset.revision = profile.revision ?? "";
        form.querySelector("#template-description").textContent = profile.description;
    }
}

function nodeForm(template = "general") {
    const profiles = Object.entries(state.templates);
    const templates = profiles.length > 6
        ? select("Template", "template", profiles.map(([id, item]) => [id, item.name]), template)
        : `<fieldset class="node-templates"><legend>Template</legend><div>${profiles.map(([id, profile]) =>
            `<label class="setup-choice"><input type="radio" name="template" value="${h(id)}"${id === template ? " checked" : ""}>
                ${icon(profile.custom ? "fleet" : id)}<span>${h(profile.name)}</span></label>`).join("")}</div></fieldset>`;
    const method = (id, name, help, symbol) => `<label class="setup-choice">
        <input type="radio" name="connection" value="${id}" aria-label="${name}">
        ${icon(symbol)}<span>${name}<small>${help}</small></span></label>`;
    showEditor("Create a node", "", `
        <form data-form="node" class="node-setup">
            <div class="builder-fields">
                <div>${field("Node name", "name", "", 'required maxlength="64" autocomplete="off" spellcheck="false" aria-describedby="name-error"')}
                    <p class="form-error" id="name-error" role="alert" hidden></p></div>
                <div>${templates}<p id="template-description" class="field-help"></p></div>
                ${agentPicker()}
                <p id="agent-hint" class="field-help"></p>
                <details class="node-tools"><summary>Runtime tools <span id="tool-summary"></span></summary>
                    ${toolPicker()}</details>
            </div>
            <div class="connect-options">
                <fieldset><legend>How will you connect?</legend>
                    ${state.sshEnabled ? method("ssh", "SSH setup", "Install on a public Linux server.", "key") : ""}
                    ${method("local", "Local command", state.sshEnabled ? "Run from a checkout on the worker." : "Run from this checkout without Docker.", "general")}
                    ${method("compose", "Docker Compose", state.sshEnabled ? "Download a worker configuration." : "Run in Docker on this computer.", "fleet")}
                    ${method("later", "Connect later", "Save the node without enrolling a worker.", "clock")}
                </fieldset>
                <div class="form-error" role="alert" hidden></div>
                <button class="primary" type="submit">Create node</button>
                ${state.sshEnabled ? "" : '<p class="field-help">For remote SSH setup, open the panel over public HTTPS.</p>'}
            </div>
        </form>`, "node");
    const element = document.querySelector("#editor form");
    applyDefaults(element, state.templates[template]);
    updateNodeForm(element);
}

const supportsLocal = agent => ["fixture", "opencode", "openrouter"].includes(agent);

function updateNodeForm(form) {
    const { name, template, agent, connection, accountId } = form.elements;
    const names = new Set(state.nodes.map(node => node.name.toLowerCase()));
    if (!form.dataset.renamed) {
        const prefix = ["general", "mobile", "web"].includes(template.value) ? template.value : "worker";
        let i = 1;
        do { name.value = prefix + "-" + String(i++).padStart(2, "0"); } while (names.has(name.value));
    }
    const error = !name.value.trim() ? "Enter a node name." : names.has(name.value.trim().toLowerCase())
        ? "This name is in use. Choose another name." : "";
    const warning = form.querySelector("#name-error");
    warning.hidden = !error;
    warning.textContent = error;
    name.setCustomValidity(error);
    const local = form.querySelector('[name="connection"][value="local"]');
    local.disabled = !supportsLocal(agent.value);
    local.closest("label").hidden = local.disabled;
    if (!connection.value || (local.checked && local.disabled)) {
        connection.value = state.sshEnabled ? "ssh" : local.disabled ? "compose" : "local";
    }
    const tools = selectedTools(new FormData(form)).map(tool => state.toolNames[tool]);
    form.querySelector("#tool-summary").textContent = ["Git", ...tools].join(", ");
    const account = byId(state.accounts, accountId?.value);
    const offline = agent.value === "fixture";
    form.querySelector("#agent-hint").textContent = offline
        ? "Replay sample fixes without an API key or model charges."
        : (account?.workerKey ? "Provide the OpenRouter key on the worker. " : "") +
            "Live workers can pick up queued tickets and incur charges.";
    const submit = form.querySelector('[type="submit"]');
    submit.textContent = { ssh: "Create & set up SSH", local: "Create & get command",
        compose: "Create & get Compose file", later: "Save node" }[connection.value];
    submit.disabled = Boolean(form.dataset.busy || error || (!offline && !account?.enabled));
}

function updateNodeAccount(form, profile = {}) {
    const agent = form.elements.agent.value;
    const building = form.dataset.form === "template";
    const accounts = state.accounts.filter(account => account.enabled && account.agent === accountType(agent));
    const model = form.querySelector("#node-model");
    model.hidden = agent === "fixture" || (!building && !accounts.length);
    model.innerHTML = model.hidden ? "" : modelField(profile.model ?? "", true, accountType(agent) === "openrouter");
    const picker = form.querySelector("#account-field");
    picker.hidden = agent === "fixture";
    const options = accounts.map(account => [account.id, account.name]);
    const available = !profile.accountId || accounts.some(account => account.id === profile.accountId);
    if (building) options.unshift(["", "Choose when creating a node"]);
    else if (accounts.length && (!available || !profile.accountId)) options.unshift(["", "Choose an enabled account"]);
    picker.innerHTML = agent === "fixture" ? "" : options.length
        ? select(building ? "Default account" : "Provider account", "accountId", options, available ? profile.accountId : "") +
            (available ? "" : '<p class="worker-help">The saved account is unavailable.</p>')
        : '<p class="field-help">Add or enable a matching account in <a href="#account" target="_blank" rel="noopener">Accounts (new tab)</a>.</p>';
    if (building && picker.querySelector("select")) picker.querySelector("select").required = false;
    form.querySelector('[type="submit"]').disabled = !building && agent !== "fixture" && !accounts.length;
}

const selectedTools = data => ["node", ...data.getAll("tools")];
const keywordList = value => [...new Set(value.split(",").map(word => word.trim().toLowerCase().replace(/\s+/g, " ")).filter(Boolean))];

function templateForm(profile = { tools: [] }, id = "") {
    const name = !id && profile.name ? `${profile.name.slice(0, 57)} (copy)` : profile.name ?? "";
    const usage = state.nodes.filter(node => node.template === id).length;
    const intro = id ? `${usage} ${usage === 1 ? "node uses" : "nodes use"} this template. Changes apply only to new nodes.`
        : "Save a reusable configuration for new nodes. You can override the defaults during setup.";
    showEditor(id ? "Edit node template" : "New node template", intro, `
        <form data-form="template" data-id="${h(id)}" data-revision="${id ? profile.revision : ""}">
            <div class="builder">
                <div class="builder-fields">
                    ${field("Template name", "name", name, 'required maxlength="64" placeholder="e.g. Data engineering"')}
                    <label>Description<textarea name="description" rows="2" maxlength="320" placeholder="What kind of tickets should these workers handle?">${h(profile.description)}</textarea></label>
                    ${agentPicker()}
                    ${toolPicker()}
                    <div>${field("Routing keywords", "keywords", profile.keywords?.join(", "), 'maxlength="1200" placeholder="postgres, data pipeline, migration"')}
                        <p class="field-help">Separate up to 24 words or phrases with commas. Jev sees the description and keywords. If Jev is unavailable, the panel matches keywords against the ticket title, description and labels.</p>
                    </div>
                </div>
                <aside class="builder-preview" aria-label="Template preview">
                    <h3>${icon("fleet")}Node preview</h3><div id="template-preview"></div>
                    <div class="keyword-test">${field("Test a ticket", "sample", "", 'maxlength="500" placeholder="Paste a title or label"')}
                        <p id="keyword-result" role="status" class="field-help"></p>
                    </div>
                </aside>
            </div>
            <div class="form-error" role="alert" hidden></div>
            <div class="actions builder-actions">
                <button class="primary" type="submit">Save template</button>
                <button type="submit" value="create">Save and create node</button>
                ${id ? button("Delete template", "delete-template", id, "danger") : ""}
            </div>
        </form>`, "template", id);
    const form = document.querySelector('[data-form="template"]');
    applyDefaults(form, profile);
    previewTemplate(form);
}

function previewTemplate(form) {
    const data = new FormData(form);
    const agent = data.get("agent");
    const account = byId(state.accounts, data.get("accountId"));
    const tools = selectedTools(data).map(id => state.toolNames[id]);
    const keywords = keywordList(data.get("keywords"));
    const details = [
        ["Template", data.get("name").trim() || "Untitled template"],
        ["Agent", state.agentNames[agent]],
        ...(agent === "fixture" ? [] : [
            ["Account", account?.name ?? "Choose on creation"],
            ["Model", data.get("model")?.trim() || account?.model || "Account default"]
        ]),
        ["Runtime", tools.join(" · ")],
        ["Routing", keywords.join(", ") || "No keywords"]
    ];
    form.querySelector("#template-preview").innerHTML = `<dl>${details.map(([title, value]) =>
        `<dt>${title}</dt><dd>${h(value)}</dd>`).join("")}</dl>`;
    const sample = data.get("sample").trim();
    const matches = matchingKeywords(keywords, sample);
    const invalid = keywords.length > 24 || keywords.some(word => word.length > 48);
    form.elements.keywords.setCustomValidity(invalid ? "Use up to 24 keywords of at most 48 characters each." : "");
    form.querySelector("#keyword-result").textContent = invalid ? form.elements.keywords.validationMessage
        : !sample ? "Test keyword matches without sending a ticket to Jev."
        : matches.length ? `Matched “${matches.join("”, “")}”` : "No matching keywords.";
}

function manageNode(id) {
    const node = byId(state.nodes, id);
    if (!node) return;
    const candidates = state.accounts.filter(account => account.agent === accountType(node.agent));
    showEditor(node.name, [nodeProfile(node).name, state.agentNames[node.agent], ...node.tools.map(tool => state.toolNames[tool]), platformName(node)].filter(Boolean).join(" · "), `
        <div class="detail-grid">
            <div id="worker-info">${workerInfo(node)}</div>
            <div class="actions">${button("Save as template", "node-template", node.id, "", "copy")}
                ${button("Add another node", "new-node", node.template in state.templates ? node.template : "general", "flat", "plus")}</div>
            ${candidates.length && !node.setup?.running ? form("node-account", select("Provider account", "accountId",
                candidates.map(account => [account.id, account.name + (account.enabled ? "" : " (disabled)")]), node.accountId) +
                modelField(node.model, true, accountType(node.agent) === "openrouter"), "Save worker settings", id) : ""}
            ${node.paired ? `<div class="revoke">${button("Revoke worker access", "revoke", id, "danger")}</div>` : ""}
        </div>`, "manage-node", id);
    editor.installing = Boolean(node.setup?.running);
}

function workerInfo(node) {
    if (node.setup?.running) return `<div class="actions" role="status">${nodeState(node)}${h(node.setup.message)}</div>
        <p class="field-help">Setup continues if you close this view. The first build may take several minutes.</p>`;
    const busy = node.waitingFor ? `<a href="#jobs/${node.waitingFor}">View active run</a>` : "";
    const resume = node.paired && !node.online ? `<p class="muted">Restart from the paired checkout with its saved credential.</p>
        <pre id="worker-command">${node.agent === "fixture" ? "" : "JAI_NODE_LIVE=1 "}JAI_PANEL_URL=${h(location.origin)} JAI_NODE_ID=${node.id} node bin/jai.js worker</pre>
        ${button("Copy command", "copy-command", "", "", "copy")}` : "";
    return `<div class="actions">${nodeState(node)}${node.lastSeen ? `<span class="muted">Last seen ${stamp(node.lastSeen)}</span>` : ""}
        ${!node.paired && state.sshEnabled ? button("Set up with SSH", "ssh-setup", node.id, "primary") : ""}
        ${!node.paired ? button("Generate enrollment", "pairing", node.id, state.sshEnabled ? "" : "primary") : ""}
        ${!node.blocker ? button("Try demo", "demo", node.agent === "fixture" ? "fixture" : node.id, "", "play") : ""}
        ${button(node.paused ? "Resume" : "Pause", "pause", node.id, "", node.paused ? "play" : "pause")}${busy}</div>
        ${!node.paired && node.setup?.failed ? `<p class="failure" role="alert">${h(node.setup.message)}</p>`
            : node.blocker ? `<p class="worker-help">${h(node.blocker)}</p>` : ""}${resume}`;
}

function sshForm(id) {
    const node = byId(state.nodes, id);
    const workerKey = byId(state.accounts, node.accountId)?.workerKey;
    showEditor(`Set up ${node.name} with SSH`, "Use a public Linux server you administer. The panel checks the SSH host key before requesting your password.",
        form("ssh-key", `
            <div class="form-grid">
                ${field("Server address", "host", "", 'required maxlength="253" placeholder="Public IPv4 or hostname" spellcheck="false"')}
                ${field("SSH port", "port", "22", 'type="number" min="1" max="65535" required')}
                ${field("SSH login", "username", "root", 'required maxlength="64" autocomplete="off" spellcheck="false"')}
            </div>
            <p class="field-help">Use root or a login with passwordless sudo. Debian and Ubuntu can install Docker automatically. Other Linux hosts need Docker installed.</p>
            ${workerKey ? '<p class="worker-help">This account requires an OpenRouter key in <code>/etc/jai/openrouter.key</code> on this server. For setup with only SSH credentials, choose a panel-managed account.</p>' : ""}`,
        "Check host key", id), "ssh-key", id);
}

function sshConfirm(id, target) {
    showEditor("Verify the SSH host key", `${target.username}@${target.address} · Port ${target.port}`,
        form("ssh-install", `
            <div><p>Compare this fingerprint with the one from your server console.</p><pre>${h(target.fingerprint)}</pre>
                <details><summary>How to check the fingerprint</summary>
                    <p class="field-help">Open your hosting provider’s console and run this command. One SHA256 value must match exactly. If none match, stop and check the server address.</p>
                    <pre>for key in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$key"; done</pre>
                </details></div>
            <label class="check"><input type="checkbox" required>I verified the host key for this server.</label>
            ${field("SSH password", "password", "", 'type="password" maxlength="4096" required autocomplete="off"')}
            <p class="field-help">The panel uses this password in memory for one SSH connection. It installs Docker if needed, builds the worker and starts it with automatic restarts.</p>
            <input type="hidden" name="challenge" value="${h(target.challenge)}">`,
        "Install and start worker", id) + button("Change server or recheck key", "ssh-setup", id, "flat"), "ssh-install", id);
}

function pairing(data, method = "compose") {
    const project = `${data.agent === "fixture" ? "" : "JAI_NODE_LIVE=1 "}JAI_PANEL_URL=${data.localUrl} JAI_NODE_ID=${data.id} JAI_PAIRING_CODE=${data.code} node bin/jai.js worker`;
    const node = byId(state.nodes, data.id);
    const local = supportsLocal(data.agent);
    showEditor(`Connect ${node.name}`, "", `
        <div class="detail-grid enrollment">
            <div class="enrollment-state" role="status">${status("Waiting for worker", "live")}
                <span>One-time code expires at ${h(new Date(data.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</span></div>
            ${local ? `<div class="actions" role="group" aria-label="Connection method">
                ${button("Local command", "enroll-method", "local", "", "general")}
                ${button("Docker Compose", "enroll-method", "compose", "", "fleet")}</div>` : ""}
            ${data.workerKey ? "<p>Set <code>OPENROUTER_API_KEY</code> on this worker before starting it.</p>" : ""}
            ${local ? `<section data-method="local"><h2>Start the worker</h2>
                <p>Run this command from the project directory on ${state.sshEnabled ? "the worker" : "this computer"}. Leave the terminal open.</p>
                ${data.agent === "opencode" ? "<p>Install OpenCode and make sure it is on the worker’s PATH.</p>" : ""}
                <pre id="worker-command">${h(project)}</pre>
                ${button("Copy command", "copy-command", "", "primary", "copy")}</section>` : ""}
            <section data-method="compose"><h2>1. Download the configuration</h2>
                <p>Save the file in the project directory on ${state.sshEnabled ? "the worker" : "this computer"}.</p>
                ${button("Download compose.worker.yml", "download-compose", "", "primary", "download")}
                <details><summary>Preview configuration</summary><pre id="compose">${h(data.compose)}</pre></details>
                <h2>2. Start the worker</h2><p>Run this command in the same directory.</p>
                <pre id="docker-command">docker compose -f compose.worker.yml up -d --build</pre>
                ${button("Copy Docker command", "copy-command", "docker", "", "copy")}</section>
            <p class="field-help">Keep the enrollment code private. This page updates automatically when the worker connects.</p>
            <div class="actions">${button("Manage node", "manage-node", data.id)}
                ${button("Add another node", "new-node", node.template in state.templates ? node.template : "general", "flat", "plus")}</div>
        </div>`, "pairing", data.id);
    editor.expiresAt = data.expiresAt;
    selectEnrollment(local ? method : "compose");
}

function selectEnrollment(method) {
    for (const section of document.querySelectorAll(".enrollment [data-method]")) {
        section.hidden = section.dataset.method !== method;
    }
    for (const choice of document.querySelectorAll('[data-action="enroll-method"]')) {
        choice.setAttribute("aria-pressed", String(choice.dataset.id === method));
    }
}

function modelField(value = "", optional = false, browse = true) {
    return `<div class="model-field">
        <div class="model-control">${field(optional ? "Node model override" : "Default model", "model", value,
            optional ? `maxlength="${browse ? 200 : 120}" placeholder="Use the account default"` : 'maxlength="200" required')}
            <button type="button" data-action="browse-models" aria-expanded="false"${browse ? "" : " hidden"}>Browse models</button>
        </div>
        <section class="model-browser" aria-label="OpenRouter model browser" hidden></section>
    </div>`;
}

async function browseModels(fieldset) {
    const panel = fieldset.querySelector(".model-browser");
    const toggle = fieldset.querySelector('[data-action="browse-models"]');
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) return;
    if (panel.querySelector("[data-model-query]")) {
        panel.querySelector("[data-model-query]").focus();
        return;
    }
    panel.innerHTML = '<p class="muted" role="status">Loading the OpenRouter catalog…</p>';
    try {
        if (!catalog || Date.now() - catalog.fetchedAt >= 15 * 60_000) {
            catalogRequest ??= api("/api/models").finally(() => { catalogRequest = null; });
            catalog = await catalogRequest;
        }
    } catch (error) {
        panel.innerHTML = `<p class="form-error" role="alert">${h(error.message)}</p>`;
        return;
    }
    if (!panel.isConnected) return;
    const providers = [...new Set(catalog.models.map(model => model.provider))].sort();
    panel.innerHTML = `<div class="catalog-heading"><h3>OpenRouter models</h3>
        <span class="field-help">USD per million tokens</span></div>
        <div class="catalog-controls">
            <label>Search models<input type="search" data-model-query placeholder="Search by name, ID, or description"></label>
            <label>Provider<select data-model-provider>${option("", "All providers")}${providers.map(name => option(name, name)).join("")}</select></label>
            <label>Sort by<select data-model-sort>
                <option value="recent">Newest</option><option value="input">Lowest input price</option>
                <option value="output">Lowest output price</option><option value="context">Largest context</option>
            </select></label>
        </div>
        <div class="actions">
            <label class="check"><input type="checkbox" data-model-free>Free</label>
            <label class="check"><input type="checkbox" data-model-structured>Structured output</label>
            <label class="check"><input type="checkbox" data-model-tools>Tool calling</label>
            <label class="check"><input type="checkbox" data-model-image>Image input</label>
        </div>
        ${catalog.stale ? '<p class="field-help">Showing cached results. Live pricing is unavailable.</p>' : ''}
        <p data-model-count class="field-help" role="status"></p><div data-model-results></div>`;
    renderModels(panel, 0);
    if (!panel.hidden) panel.querySelector("[data-model-query]").focus();
}

const catalogPrice = value => value == null ? "—" : dollars(value);
const contextLabel = tokens => tokens == null ? "Context unavailable" :
    `${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(tokens)} context`;

function renderModels(panel, pageIndex) {
    const query = panel.querySelector("[data-model-query]").value.toLowerCase().trim().split(/\s+/);
    const provider = panel.querySelector("[data-model-provider]").value;
    const free = panel.querySelector("[data-model-free]").checked;
    const structured = panel.querySelector("[data-model-structured]").checked;
    const tools = panel.querySelector("[data-model-tools]").checked;
    const image = panel.querySelector("[data-model-image]").checked;
    const sorters = {
        recent: model => -model.created,
        input: model => model.inputRate ?? Infinity,
        output: model => model.outputRate ?? Infinity,
        context: model => -(model.context ?? 0)
    };
    const rank = sorters[panel.querySelector("[data-model-sort]").value];
    const results = catalog.models.filter(model => (!provider || provider === model.provider)
        && (!structured || model.structured) && (!free || (model.inputRate === 0 && model.outputRate === 0)) && (!tools || model.tools)
        && (!image || model.image) && query.every(term => `${model.id} ${model.name} ${model.description}`.toLowerCase().includes(term)))
        .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const pageSize = 8;
    const pageCount = Math.ceil(results.length / pageSize);
    const start = pageIndex * pageSize;
    const chosen = panel.closest("form").elements.model.value;
    panel.querySelector("[data-model-count]").textContent = results.length
        ? `${start + 1}–${Math.min(start + pageSize, results.length)} of ${results.length} models` : "No models match your filters.";
    panel.querySelector("[data-model-results]").innerHTML = results.length ? `
        <ul class="list catalog-list">${results.slice(start, start + pageSize).map(model => `<li class="catalog-row">
            <div class="catalog-name"><h4>${h(model.name)}</h4><code>${h(model.id)}</code>
            ${model.description ? `<details><summary>About this model</summary><p>${h(model.description)}</p></details>` : ""}</div>
            <div class="catalog-data"><span>${contextLabel(model.context)}</span>
                <span>In ${catalogPrice(model.inputRate)} · Out ${catalogPrice(model.outputRate)}</span>
                <span>${[model.structured && "Structured output", model.tools && "Tools", model.image && "Vision"].filter(Boolean).join(" · ")}</span></div>
            ${button(model.id === chosen ? "Selected" : "Use model", "choose-model", model.id, model.id === chosen ? "flat" : "")}
        </li>`).join("")}</ul>
        <div class="catalog-pages actions">${pageIndex > 0 ? button("Previous", "model-page", String(pageIndex - 1)) : ""}
        ${pageIndex + 1 < pageCount ? button("Next", "model-page", String(pageIndex + 1)) : ""}</div>`
        : '<p class="muted">Try another search or clear a filter.</p>';
}

function chooseModel(fieldset, id) {
    const model = catalog.models.find(item => item.id === id);
    if (!model) return;
    const form = fieldset.closest("form");
    form.elements.model.value = model.id;
    if (form.dataset.form === "account") {
        form.elements.inputRate.value = model.inputRate ?? "";
        form.elements.outputRate.value = model.outputRate ?? "";
    }
    const panel = fieldset.querySelector(".model-browser");
    panel.hidden = true;
    panel.replaceChildren();
    fieldset.querySelector('[data-action="browse-models"]').setAttribute("aria-expanded", "false");
    form.elements.model.focus();
    if (form.dataset.form === "template") previewTemplate(form);
}

app.addEventListener("input", event => {
    if (event.target.form?.dataset.form === "node" && event.target.name === "name") {
        event.target.form.dataset.renamed = "true";
        updateNodeForm(event.target.form);
    }
    if (event.target.form?.dataset.form === "template") previewTemplate(event.target.form);
    if (event.target.matches("[data-model-query]")) renderModels(event.target.closest(".model-browser"), 0);
    if (event.target.id === "node-query") {
        nodeQuery = event.target.value;
        document.querySelector("#worker-rows").innerHTML = workerRows();
    } else if (event.target.matches(".queue-search input")) {
        jobQuery = event.target.value;
        document.querySelector("#queue-rows").innerHTML = queueRows();
    }
    if (event.target.name === "model" && event.target.form?.dataset.form === "account") {
        event.target.form.elements.inputRate.value = "";
        event.target.form.elements.outputRate.value = "";
    }
});

function accountForm(account) {
    const isEdit = Boolean(account);
    showEditor(isEdit ? "Edit provider account" : "Add a provider account",
        "Keys are write-only. The monthly cap checks tracked spend before starting a job.",
        form("account", `<div class="form-grid">
            ${isEdit ? `${field("Provider", "provider", state.accountNames[account.agent], "disabled")}<input type="hidden" name="agent" value="${h(account.agent)}">`
                : select("Provider", "agent", Object.entries(state.accountNames), "openrouter")}
            ${field("Account name", "name", account?.name, "required maxlength=120")}
            ${account?.workerKey ? '<p>API key supplied by each worker through <code>OPENROUTER_API_KEY</code>.</p>' :
                field(isEdit ? "Replacement API key (optional)" : "API key", "key", "", `type="password" autocomplete="off" ${isEdit ? "" : "required"}`)}
            ${field("Monthly cap (USD)", "budget", account?.budget, 'type="number" min="0" max="1000000" step="any"')}
            </div>
            ${isEdit ? "" : check("Use OPENROUTER_API_KEY on each worker", "workerKey", "yes", false)}
            ${modelField(account?.model, false, !account || account.agent === "openrouter")}
            <details class="model-rates"><summary>Token rates for estimated spend</summary><div class="form-grid">
            ${field("Input USD / million tokens", "inputRate", account?.inputRate, 'type="number" min="0" max="1000000" step="any"')}
            ${field("Output USD / million tokens", "outputRate", account?.outputRate, 'type="number" min="0" max="1000000" step="any"')}
            </div></details><div>${check("Account enabled", "enabled", "yes", account?.enabled !== false)}</div>
            <p class="field-help">Selecting a model fills the catalog rates. OpenCode uses these rates to estimate cost. A capped account runs one job at a time.</p>`,
    "Save account", account?.id), "account");
}

function secretForm(secret) {
    showEditor(secret ? "Rotate or rescope secret" : "Add a shared secret", "Selected workers receive the new value with their next job.",
        state.nodes.length ? form("secret", `${field("Environment variable", "name", secret?.name, `required maxlength="80" placeholder="SIE_API_KEY" ${secret ? "readonly" : ""}`)}
            ${field(secret ? "Replacement value (optional)" : "Secret value", "value", "", `type="password" autocomplete="off" ${secret ? "" : "required"}`)}
            <p class="field-help">Use SIE_API_KEY for retrieval, or a JAI_SHARED_ prefix for trusted runner integrations.</p>
            <fieldset><legend>Authorized nodes</legend><div class="options">${state.nodes.map(node =>
                check(node.name, "nodeIds", node.id, secret?.nodeIds.includes(node.id))).join("")}</div></fieldset>`, "Save secret")
            : '<p class="muted">Create a node before sharing a secret.</p><a href="#fleet">Open node fleet</a>', "secret");
}

function classifierForm() {
    const accounts = state.accounts.filter(account => account.agent === "openrouter" && account.enabled && !account.workerKey);
    const choices = accounts.map(account => [account.id, account.name]);
    if (state.jevEnvConfigured) choices.push(["env", "OpenRouter environment key"]);
    showEditor("Configure Jev", "Jev receives the ticket title, description and labels through OpenRouter.",
        choices.length ? form("classifier", `<div class="form-grid">
            ${select("OpenRouter account", "accountId", choices, state.classifier?.accountId ?? "env")}
            ${field("Jev model", "model", state.classifier?.model ?? state.defaultJevModel, "required")}
            </div>`, "Save classifier") +
            (state.classifier ? `<p>${button("Remove saved routing settings", "remove-classifier", "", "danger")}</p>` : "")
            : '<p class="muted">Add an enabled OpenRouter account to configure the classifier.</p><a href="#account">Open accounts</a>', "classifier");
}

function sourceRepositoryForm() {
    const pins = state.scenarios.filter(scenario => scenario.baseSha).map(scenario =>
        `<li><code>${h(scenario.baseSha.slice(0, 10))}</code> · ${h(scenario.title)}</li>`);
    showEditor("Change source repository", "New tickets and demos use this repository. Existing runs and the demo PR destination stay unchanged.",
        form("source-repository", `
            ${field("GitHub repository", "repository", state.sourceRepository, 'required placeholder="owner/repo" spellcheck="false" autocomplete="off"')}
            <p class="field-help">Enter owner/repo or a GitHub HTTPS URL. Each worker needs Git read access.</p>
            <details><summary>Scenario commits</summary><ul>${pins.join("")}</ul></details>
            <p>The repository must contain the selected scenario’s pinned commit. The bundled scenarios use ESLint revisions.</p>`,
        "Save repository") + (state.sourceOverridden ? `<p class="source-reset">
            ${button("Restore default", "reset-source")} ${repositoryLink(state.defaultSourceRepository)}</p>` : ""),
        "source-repository");
}

function jobRepository() {
    return `<p class="job-repository">${icon("branch")} Source repository · ${repositoryLink(state.sourceRepository)}</p>
        <input type="hidden" name="expectedSourceRepository" value="${h(state.sourceRepository)}">`;
}

function jobForm(job) {
    showEditor("Submit a ticket", state.jiraConfigured
        ? "Enter a Jira key for live execution, or leave it blank for a fixture replay."
        : "Jira is disconnected. You can still queue a fixture or run a demo with a live worker.", form("job", `
        ${jobRepository()}
        ${state.jiraConfigured ? field("Jira issue key", "issueKey", job?.ticket.key, 'maxlength="64" placeholder="e.g. ENG-42"') : ""}
        ${select("Verification scenario", "scenarioId", state.scenarios.map(scenario => [scenario.id, scenario.title]), job?.scenarioId)}
        ${!state.jiraConfigured ? '<details><summary>Connect Jira Cloud</summary><p>Set JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN in the panel environment and restart the panel.</p></details>' : ""}`,
        "Queue ticket"), "job");
}

function demoForm(nodeId = "fixture", scenarioId = "case-21436-eqeqeq-typeof-autofix") {
    const choices = state.scenarios.filter(scenario => scenario.id.startsWith("case-"))
        .map(scenario => [scenario.id, scenario.title.match(/^\[([^\]]+)\]/)?.[1] ?? scenario.title]);
    showEditor("Run a demo ticket", "Choose a worker and a sample ESLint bug. The worker will reproduce it and test the fix.", form("demo", `
        ${jobRepository()}
        <div class="form-grid">${select("Worker", "nodeId", [])}${select("Sample ticket", "scenarioId", choices, scenarioId)}</div>
        <div id="demo-info" role="status"></div>
        ${state.demoRepository ? `<div class="publish-choice">
            ${check("Open a pull request after verification", "publishDemo", "yes", true)}
            <p>${icon("pr")}${repositoryLink(state.demoRepository)} · Private · No automatic merge</p></div>`
            : '<p class="field-help">The verified patch and draft will be available for download.</p>'}`, "Start demo"), "demo");
    updateDemo(nodeId);
}

function updateDemo(selected) {
    const form = document.querySelector('[data-form="demo"]');
    const picker = form.elements.nodeId;
    const id = selected || picker.value || "fixture";
    const scenario = byId(state.scenarios, form.elements.scenarioId.value);
    const compatible = node => scenario && supports(node, scenario);
    const fixture = state.nodes.filter(node => node.agent === "fixture" && !node.blocker && compatible(node))
        .sort((a, b) => Number(Boolean(a.waitingFor)) - Number(Boolean(b.waitingFor)))[0];
    const workers = state.nodes.filter(node => node.agent !== "fixture");
    const options = [option("fixture", "Fixture replay · No model charges", id), ...workers.map(node => {
        const agent = state.agentNames[node.agent];
        const detail = node.blocker ? "Unavailable" : node.waitingFor ? "Busy" : node.name.includes(agent) ? "" : agent;
        return option(node.id, [node.name, detail].filter(Boolean).join(" · "), id);
    })].join("");
    if (picker.dataset.options !== options) {
        picker.innerHTML = options;
        picker.dataset.options = options;
    }
    const node = id === "fixture" ? fixture : byId(workers, id);
    const account = byId(state.accounts, node?.accountId);
    const blocked = node
        ? node.blocker || (!compatible(node) ? "This worker lacks tools required by this sample." : "")
        : id === "fixture" ? "" : "No matching worker is ready. Connect a worker or choose another option.";
    const info = document.querySelector("#demo-info");
    const summary = `<p>${h(scenario?.title)}</p>` + (blocked
        ? `<p class="failure">${h(blocked)} <a href="#fleet">Open nodes</a></p>`
        : `<p class="muted">${id === "fixture" ? (node ? "Uses recorded responses and runs real checks." : "Waiting tickets start automatically when a fixture worker connects.")
            : `Uses <strong>${h(node.model ?? account?.model)}</strong> on ${h(account?.name)}. Provider charges may apply.`}</p>
            ${node?.waitingFor ? `<p>This demo will queue behind the <a href="#jobs/${node.waitingFor}">active run</a>.</p>` : ""}`);
    if (info.dataset.summary !== summary) {
        info.innerHTML = summary;
        info.dataset.summary = summary;
    }
    form.querySelector('[type="submit"]').disabled = Boolean(blocked || form.dataset.busy);
}

function jobProgress(job) {
    const steps = job.progress ?? [];
    if (!steps.length) return job.status === "running" ? '<p class="muted">Waiting for the first worker update…</p>' : "";
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
    const pr = job.publication;
    const finalStep = job.status !== "verified" || !pr ? "" : pr.status === "published"
        ? `<li class="step-pr">${icon("pr")}<span>Opened ${pr.draft ? "draft " : ""}PR #${pr.number}</span></li>`
        : pr.status === "failed" ? `<li class="step-fail">${icon("fail")}<span>PR creation failed</span></li>`
        : `<li class="step-activity" aria-current="step">${icon("activity")}<span>Opening pull request</span></li>`;
    return `<h3>Worker activity</h3><ol class="worker-activity">${steps.map((step, index) => {
        const last = index === steps.length - 1;
        const current = job.status === "running" && last;
        const failed = ["failed", "blocked"].includes(job.status) && last;
        const retried = steps[index + 1]?.stage === "patch" && steps[index + 1].attempt > (step.attempt ?? 1);
        const symbol = current ? "activity" : failed ? "fail" : retried ? "retry" : "check";
        return `<li class="step-${symbol}"${current ? ' aria-current="step"' : ''}>
            ${icon(symbol)}<span>${h(step.title)}${step.attempt > 1 ? ` · Attempt ${step.attempt}` : ""}
            ${current ? " · In progress" : failed ? " · Stopped" : retried ? " · Retried" : ""}</span>
            <time datetime="${h(step.at)}">${time.format(new Date(step.at))}</time></li>`;
    }).join("")}${finalStep}</ol>`;
}

function paintProgress(job) {
    const panel = document.querySelector("#job-progress");
    if (!panel) return;
    const next = jobProgress(job);
    if (panel.dataset.snapshot !== next) {
        panel.innerHTML = next;
        panel.dataset.snapshot = next;
    }
    // Publishing can finish while the reviewer is reading an expanded patch.
    const destination = document.querySelector("#pr-action");
    if (destination) {
        const action = pullRequest(job);
        if (destination.dataset.actionView !== action) {
            destination.innerHTML = action;
            destination.dataset.actionView = action;
        }
        const error = document.querySelector("#pr-error");
        error.hidden = !job.publication?.error;
        error.textContent = job.publication?.error ?? "";
    }
}

function verification(job) {
    const checks = job.result?.checks;
    if (!Array.isArray(checks) || !checks.length) return "";
    const count = checks.filter(check => check.status === "verified").length;
    return `<section class="checks"><h3>Verification <span>${count} of ${checks.length} passed</span></h3>
        ${["before", "after"].map(phase => {
            const rows = checks.filter(check => check.phase === phase);
            return rows.length ? `<h4>${phase === "before" ? "Baseline" : "After patch"}</h4>
                <ul class="list">${rows.map(check => `<li class="${check.status !== "verified" ? "failure" : ""}">
                    ${icon(check.status === "verified" ? "check" : "fail")}${h(check.name)}
                    <span>${check.status === "verified" ? "Passed" : "Unexpected"}</span></li>`).join("")}</ul>` : "";
        }).join("")}</section>`;
}

function jobRouting(job) {
    if (!["queued", "unassigned"].includes(job.status)) return "";
    const nodes = state.nodes.filter(node => !node.blocker && (node.agent === "fixture") === job.demo
        && supports(node, job));
    return `<div class="routing">
        ${nodes.length ? form("assign", select("Worker node", "nodeId", nodes.map(node =>
            [node.id, node.name + (node.waitingFor ? " · Busy" : "")]), job.nodeId), "Assign node", job.id)
            : '<p>No eligible worker is connected. <a href="#fleet">Check nodes</a></p>'}
        <div class="actions">${button("Auto-route", "auto-route", job.id, "", "route")}
        ${button("Cancel ticket", "cancel-job", job.id, "danger")}</div></div>`;
}

function pullRequest(job) {
    if (!job.demo && !job.liveSample) return "";
    const pr = job.publication;
    if (pr?.status === "published") {
        return `<a href="${h(pr.url)}" class="button primary" target="_blank" rel="noopener noreferrer">
            ${icon("pr")}View ${pr.draft ? "draft " : ""}PR #${pr.number}</a>`;
    }
    if (job.status !== "verified") return "";
    if (["pending", "publishing"].includes(pr?.status)) return `<span role="status">${icon("pr")} Opening pull request…</span>`;
    if (!state.demoRepository) return "";
    return button(pr?.status === "failed" ? "Retry PR" : "Create PR", "publish", job.id, "", "pr");
}

function jobDetails(id, focus = true) {
    const job = byId(state.jobs, id);
    if (!job) {
        showEditor("Run unavailable", "Check the link or return to Tickets to open a recent run.", "", "missing-job", id, focus);
        return;
    }
    if (selectedJob() !== id) history.pushState(null, "", `#jobs/${id}`);
    const { result, usage } = job;
    const worker = byId(state.nodes, job.nodeId);
    const retry = ["failed", "cancelled"].includes(job.status) && (job.liveSample || job.demo || state.jiraConfigured)
        ? button(job.liveSample || job.demo ? "Retry demo" : "Retry ticket", "retry", id, "", "retry") : "";
    const reason = job.reason ? `<div class="job-reason ${["failed", "blocked"].includes(job.status) ? "failure" : ""}">
        <p>${h(job.reason)}</p>${retry}</div>` : "";
    const artifacts = job.draft ? `<p class="failure" id="pr-error" role="alert" hidden></p>
        <div class="actions artifacts"><span id="pr-action"></span>${button("View patch", "view-patch", id, job.publication ? "" : "primary", "patch")}
        <a class="button" href="/api/jobs/${id}/patch">${icon("download")}Download patch</a>
        ${job.sourceRepository === "eslint/eslint" && result?.patchDigest && result.baseSha
            ? `<a class="button" href="/api/jobs/${id}/swebench">${icon("download")}Export for SWE-bench</a>` : ""}
        <a class="button" href="/api/jobs/${id}/draft">${icon("download")}Download draft</a>
        </div><div id="patch-preview" hidden></div>` : "";
    const cost = !job.demo && usage ? `<span>${usage.usd == null ? "Cost unavailable" : dollars(usage.usd) + (usage.source === "estimated" ? " estimated" : usage.source === "manual" ? " entered manually" : "")}
        · ${(usage.inputTokens + usage.outputTokens).toLocaleString()} tokens</span>` : "";
    const missingCost = job.accountId && job.finishedAt && usage?.usd == null ? `<details class="run-details" open>
        <summary>Missing cost for ${h(byId(state.accounts, job.accountId)?.name)}</summary>
        <p>Check this run in the provider’s billing history. Recording the charge can release queued jobs under the monthly cap.</p>
        ${form("cost", field("Provider charge (USD)", "usd", "", 'type="number" step="any" min="0" max="1000000" required'), "Record cost", id)}
        </details>` : "";
    const transfers = job.interruptions?.length ? `<section class="handoffs"><h3>Worker history</h3>
        ${job.interruptions.map(entry => `<p>${icon("retry")} <b>${h(byId(state.nodes, entry.nodeId)?.name)}</b>
            <time>${stamp(entry.endedAt)}</time> ${h(entry.reason)}</p>`).join("")}
        </section>` : "";
    const metadata = `<div class="run-meta">${jobState(job)}
        <span>${h(worker?.name ?? "No worker assigned")}</span>
        ${job.sourceRepository ? `<span class="job-repository">${icon("branch")}${repositoryLink(job.sourceRepository)}</span>` : ""}
        ${job.model ? `<code>${h(job.model)}</code>` : ""}
        <span>${icon("clock")}<span id="run-time">${elapsed(job)}</span></span>${cost}</div>`;
    const files = result?.files?.length ? `<p class="changed-files">${icon("branch")}${result.files.map(file => `<code>${h(file)}</code>`).join(", ")}</p>` : "";
    const details = result?.runId ? `<details class="run-details"><summary>Run details</summary>
        <p>Run ID <code>${h(result.runId)}</code></p>
        ${result.branch ? `<p>Worker branch <code>${h(result.branch)}</code></p><p>Worker commit <code>${h(result.commit)}</code></p>` : ""}
        ${usage && !job.demo ? `<p>${usage.inputTokens.toLocaleString()} input tokens · ${usage.outputTokens.toLocaleString()} output tokens</p>` : ""}</details>` : "";
    showEditor(`${job.ticket.key} · ${job.ticket.title}`, `${jobSource(job)} · ${stamp(job.createdAt)}`,
        `${metadata}${transfers}${reason}${missingCost}${jobRouting(job)}${files}${artifacts}
        <div class="run-columns"><section id="job-progress" aria-label="Worker activity" aria-live="polite"></section>
        ${verification(job)}</div>${details}`, "job-details", id, focus);
    editor.snapshot = jobSnapshot(job);
    paintProgress(job);
    paint();
}

function jobSnapshot(job) {
    return JSON.stringify([job.status, job.nodeId, job.reason, job.interruptions?.length, job.usage?.usd, jobRouting(job)]);
}

async function refresh(force = true) {
    if (refreshRequest) {
        if (!force) return refreshRequest;
        await refreshRequest;
    }
    const request = fetchDashboard();
    refreshRequest = request;
    await request;
    if (refreshRequest === request) refreshRequest = null;
}

async function fetchDashboard() {
    try {
        const jobId = selectedJob();
        const version = sessionVersion;
        const next = await api("/api/dashboard" + (jobId ? `?job=${jobId}` : ""));
        if (version !== sessionVersion) return;
        state = next;
        if (!page) showPage();
        else paint();
        const badge = document.querySelector(".connection");
        if (badge.classList.contains("offline")) {
            badge.classList.remove("offline");
            badge.textContent = "Connected";
        }
        if (editor?.kind === "demo") updateDemo();
        if (editor?.kind === "node") {
            const form = document.querySelector('[data-form="node"]');
            const { agent, accountId, model } = form.elements;
            if (!form.dataset.busy && agent.value !== "fixture") {
                const ids = state.accounts.filter(a => a.enabled && a.agent === accountType(agent.value)).map(a => a.id);
                const shown = Array.from(accountId?.options ?? [], option => option.value).filter(Boolean);
                if (ids.join() !== shown.join()) {
                    updateNodeAccount(form, { accountId: accountId?.value, model: model?.value });
                    updateNodeForm(form);
                }
            }
        }
        if (editor?.kind === "manage-node") {
            const node = byId(state.nodes, editor.id);
            if (editor.installing && !node.setup?.running) manageNode(node.id);
            const info = document.querySelector("#worker-info");
            const markup = workerInfo(node);
            if (info.dataset.last !== markup) {
                info.innerHTML = markup;
                info.dataset.last = markup;
            }
        }
        if (editor?.kind === "pairing") {
            const node = byId(state.nodes, editor.id);
            if (node.paired) {
                manageNode(node.id);
                notify("Worker connected");
            } else if (editor.expiresAt <= Date.now()) {
                manageNode(node.id);
                notify("The code expired. Generate a new enrollment to connect this node.", true);
            }
        }
        if (["job-details", "missing-job"].includes(editor?.kind)) {
            const job = byId(state.jobs, editor.id);
            if (job && editor.snapshot !== jobSnapshot(job)) {
                const picker = document.querySelector('[data-form="assign"] select');
                const selection = picker?.value;
                const focused = picker && document.activeElement === picker;
                jobDetails(job.id, false);
                const updated = document.querySelector('[data-form="assign"] select');
                if (updated && [...updated.options].some(option => option.value === selection)) updated.value = selection;
                if (focused) updated?.focus({ preventScroll: true });
            } else if (job) paintProgress(job);
        }
    } catch (error) {
        if (error.status === 401) {
            if (!document.querySelector(".login")) showLogin();
        }
        else if (!page) {
            app.innerHTML = `<main id="main" class="loading"><div class="surface login-card"><h1>Panel unavailable</h1>
                <p class="muted">${h(error.message)}</p>${button("Try again", "refresh")}</div></main>`;
        } else {
            const badge = document.querySelector(".connection");
            if (!badge.classList.contains("offline")) {
                badge.textContent = "Connection lost";
                badge.classList.add("offline");
            }
        }
    }
}

app.addEventListener("change", event => {
    if (event.target.id === "node-filter") {
        nodeFilter = event.target.value;
        document.querySelector("#worker-rows").innerHTML = workerRows();
        return;
    }
    const form = event.target.form;
    if (form?.dataset.form === "demo") updateDemo();
    if (form?.dataset.form === "account" && form.elements.workerKey && ["agent", "workerKey"].includes(event.target.name)) {
        const { workerKey, key, agent } = form.elements;
        workerKey.closest("label").hidden = agent.value !== "openrouter";
        if (agent.value !== "openrouter") workerKey.checked = false;
        key.disabled = workerKey.checked;
        key.required = !workerKey.checked;
    }
    if (form?.dataset.form === "account" && event.target.name === "agent") {
        const browse = form.querySelector('[data-action="browse-models"]');
        browse.hidden = event.target.value !== "openrouter";
        browse.setAttribute("aria-expanded", "false");
        form.querySelector(".model-browser").hidden = true;
        form.elements.model.value = "";
        form.elements.inputRate.value = "";
        form.elements.outputRate.value = "";
    }
    // Search updates on input. Rebuilding the list on blur would remove the clicked model.
    const browser = event.target.closest(".model-browser");
    if (browser && !event.target.matches("[data-model-query]")) renderModels(browser, 0);
    if (!["node", "template"].includes(form?.dataset.form)) return;
    if (event.target.name === "template") {
        const profile = state.templates[form.elements.template.value];
        if (!profile) return notify("That template was removed. Reopen Create node.", true);
        applyDefaults(form, profile);
    }
    if (event.target.name === "agent") updateNodeAccount(form);
    if (form.dataset.form === "node") updateNodeForm(form);
    if (form.dataset.form === "template") previewTemplate(form);
});

app.addEventListener("submit", async event => {
    const element = event.target;
    if (!element.dataset.form) return;
    event.preventDefault();
    if (element.dataset.busy) return;
    const data = new FormData(element);
    const values = Object.fromEntries(data);
    const submit = event.submitter ?? element.querySelector("button[type=submit]");
    const errorBox = element.querySelector(".form-error");
    if (submit.disabled) return;
    element.dataset.busy = "true";
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = "Working…";
    errorBox.hidden = true;
    const id = element.dataset.id;
    try {
        switch (element.dataset.form) {
            case "login":
                await post("/api/login", values);
                await refresh();
                return;
            case "template": {
                const saved = await post(id ? `/api/templates/${id}` : "/api/templates", {
                    name: values.name.trim(), description: values.description.trim(), agent: values.agent,
                    tools: selectedTools(data), keywords: keywordList(values.keywords),
                    accountId: values.accountId || null, model: values.model?.trim() || null,
                    revision: Number(element.dataset.revision)
                });
                await refresh();
                if (!element.isConnected) return;
                if (submit.value === "create") nodeForm(saved.id);
                else closeEditor();
                notify("Template saved");
                return;
            }
            case "node": {
                const { connection, ...settings } = values;
                const created = await post("/api/nodes", { ...settings, tools: selectedTools(data),
                    templateRevision: Number(element.dataset.revision) || undefined });
                await refresh();
                if (!element.isConnected) return;
                if (!byId(state.nodes, created.id)) {
                    closeEditor();
                    notify("Node saved. Refresh Nodes to finish setup.", true);
                } else if (connection === "ssh") sshForm(created.id);
                else if (connection === "later") manageNode(created.id);
                else {
                    try {
                        const enrollment = await post(`/api/nodes/${created.id}/pairing`);
                        if (element.isConnected) pairing(enrollment, connection);
                    } catch (error) {
                        if (element.isConnected) {
                            manageNode(created.id);
                            notify("Node saved. " + error.message, true);
                        }
                    }
                }
                return;
            }
            case "node-account":
                await post(`/api/nodes/${id}/account`, values);
                await refresh();
                manageNode(id);
                notify("Worker settings saved");
                return;
            case "ssh-key": {
                const host = await post(`/api/nodes/${id}/ssh-key`, {
                    host: values.host.trim(), port: Number(values.port), username: values.username.trim()
                });
                if (element.isConnected) sshConfirm(id, host);
                return;
            }
            case "ssh-install":
                element.elements.password.value = "";
                await post(`/api/nodes/${id}/ssh-install`, values);
                await refresh();
                if (element.isConnected) manageNode(id);
                return;
            case "account":
                await post(id ? `/api/accounts/${id}` : "/api/accounts", {
                    ...values, enabled: data.has("enabled"), workerKey: data.has("workerKey")
                });
                break;
            case "secret":
                await post("/api/secrets", { ...values, nodeIds: data.getAll("nodeIds") });
                break;
            case "classifier":
                await post("/api/classifier", { ...values, accountId: values.accountId === "env" ? null : values.accountId });
                break;
            case "source-repository":
                await post("/api/source-repository", values);
                break;
            case "demo":
            case "job": {
                values.expectedSourceRepository ||= null;
                if (element.dataset.form === "demo") {
                    values.liveSample = values.nodeId !== "fixture";
                    values.publishDemo = data.has("publishDemo");
                }
                const job = await post("/api/jobs", values);
                await refresh();
                if (element.isConnected) jobDetails(job.id);
                return;
            }
            case "assign":
                await post(`/api/jobs/${id}/route`, values);
                await refresh();
                jobDetails(id);
                return;
            case "cost":
                if (!window.confirm(`Record $${values.usd} for this run? This amount cannot be overwritten.`)) return;
                await post(`/api/jobs/${id}/cost`, { usd: Number(values.usd) });
                await refresh();
                notify("Provider charge recorded");
                return;
        }
        closeEditor();
        await refresh();
        notify("Saved");
    } catch (error) {
        errorBox.textContent = error.message;
        errorBox.hidden = false;
    } finally {
        delete element.dataset.busy;
        submit.textContent = label;
        submit.disabled = false;
        if (element.isConnected && element.dataset.form === "node") updateNodeForm(element);
        if (element.isConnected && element.dataset.form === "demo") updateDemo();
    }
});

function closeEditor() {
    if (selectedJob() || location.hash === "#jobs/demo") history.replaceState(null, "", "#jobs");
    document.querySelector("#editor")?.replaceChildren();
    editor = null;
    paint();
    window.scrollTo(0, listScroll);
    const trigger = editorTrigger && matchingControl(document.querySelector("#view"), editorTrigger);
    (trigger ?? document.querySelector(".heading button"))?.focus({ preventScroll: true });
}

function downloadCompose() {
    const content = document.querySelector("#compose").textContent;
    const url = URL.createObjectURL(new Blob([content], { type: "text/yaml" }));
    const anchor = Object.assign(document.createElement("a"), { href: url, download: "compose.worker.yml" });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

app.addEventListener("click", async event => {
    const link = event.target.closest(".topbar a");
    if (editor && link?.hash === location.hash && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        closeEditor();
        return;
    }
    const target = event.target.closest("button[data-action]");
    if (!target) return;
    const { action, id } = target.dataset;
    if (!target.closest("#editor")) editorTrigger = target;
    target.disabled = true;
    try {
        switch (action) {
            case "bench-import": document.querySelector("#bench-file").click(); break;
            case "map-next":
            case "map-back":
                mapPage = (mapPage + (action === "map-next" ? 1 : -1) + Math.ceil(state.nodes.length / 4)) % Math.ceil(state.nodes.length / 4);
                paint();
                break;
            case "clear-nodes":
                nodeFilter = "all";
                nodeQuery = "";
                rendered = "";
                paint();
                document.querySelector("#node-query")?.focus({ preventScroll: true });
                break;
            case "filter":
            case "clear-filter":
                jobFilter = id || "all";
                if (!id) jobQuery = "";
                rendered = "";
                paint();
                document.querySelector('.filters [aria-pressed="true"]')?.focus({ preventScroll: true });
                break;
            case "new-node": nodeForm(id || "general"); break;
            case "new-template": templateForm(); break;
            case "edit-template": templateForm(state.templates[id], id); break;
            case "copy-template": templateForm(state.templates[id]); break;
            case "node-template": {
                const node = byId(state.nodes, id);
                templateForm({ ...nodeProfile(node), ...node });
                break;
            }
            case "delete-template":
                if (!window.confirm("Delete this template? Existing nodes will keep their settings and routing keywords.")) break;
                await post(`/api/templates/${id}/remove`, { revision: Number(target.form.dataset.revision) });
                closeEditor();
                await refresh();
                notify("Template deleted");
                break;
            case "manage-node": manageNode(id); break;
            case "ssh-setup": sshForm(id); break;
            case "browse-models": await browseModels(target.closest(".model-field")); break;
            case "model-page": {
                const panel = target.closest(".model-browser");
                renderModels(panel, Number(id));
                panel.querySelector('[data-model-results] button')?.focus();
                break;
            }
            case "choose-model": chooseModel(target.closest(".model-field"), id); break;
            case "new-account": accountForm(); break;
            case "edit-account": accountForm(byId(state.accounts, id)); break;
            case "new-secret": secretForm(); break;
            case "edit-secret": secretForm(byId(state.secrets, id)); break;
            case "classifier": classifierForm(); break;
            case "source-repository": sourceRepositoryForm(); break;
            case "reset-source":
                await post("/api/source-repository", { reset: true });
                closeEditor();
                await refresh();
                notify("Default source repository restored");
                break;
            case "new-job": jobForm(); break;
            case "demo":
                if (page !== "jobs") {
                    history.pushState(null, "", "#jobs");
                    showPage();
                }
                demoForm(id || "fixture");
                break;
            case "retry": {
                const job = byId(state.jobs, id);
                if (job.liveSample || job.demo) demoForm(job.liveSample ? job.nodeId : "fixture", job.scenarioId);
                else jobForm(job);
                break;
            }
            case "publish":
                if (!window.confirm(`Open a pull request in ${state.demoRepository} with this verified patch?`)) break;
                await post(`/api/jobs/${id}/publish`);
                await refresh();
                break;
            case "view-patch": {
                const preview = document.querySelector("#patch-preview");
                preview.hidden = !preview.hidden;
                target.setAttribute("aria-expanded", String(!preview.hidden));
                target.innerHTML = icon("patch") + (preview.hidden ? "View patch" : "Hide patch");
                if (preview.hidden || preview.firstChild) break;
                const response = await fetch(`/api/jobs/${id}/patch`, { signal: AbortSignal.timeout(15000) }).catch(() => null);
                if (!response?.ok) {
                    preview.hidden = true;
                    target.innerHTML = icon("patch") + "View patch";
                    target.setAttribute("aria-expanded", "false");
                    if (response?.status === 401) showLogin("Your session expired. Sign in to view the patch.");
                    throw new Error("Could not load the patch. Try again.");
                }
                const patch = document.createElement("pre");
                patch.tabIndex = 0;
                patch.setAttribute("aria-label", "Verified patch");
                const lines = (await response.text()).split("\n");
                patch.innerHTML = lines.map(line => {
                    const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "";
                    return `<span class="${kind}">${h(line)}</span>`;
                }).join("\n");
                preview.append(patch);
                patch.focus();
                break;
            }
            case "job-details": jobDetails(id); break;
            case "close": closeEditor(); break;
            case "download-compose": downloadCompose(); break;
            case "enroll-method": selectEnrollment(id); break;
            case "copy-command": {
                const command = document.querySelector(id === "docker" ? "#docker-command" : "#worker-command");
                try {
                    await navigator.clipboard.writeText(command.textContent);
                    notify("Command copied");
                } catch {
                    window.getSelection().selectAllChildren(command);
                    notify("Command selected. Use your device’s Copy action.");
                }
                break;
            }
            case "pairing": {
                const current = editor;
                const data = await post(`/api/nodes/${id}/pairing`);
                if (editor === current) pairing(data);
                break;
            }
            case "delete-secret":
                if (!window.confirm("Remove this secret from future worker jobs?")) break;
                await post(`/api/secrets/${id}/remove`);
                closeEditor();
                await refresh();
                break;
            case "pause":
            case "revoke":
                if (action === "revoke" && !window.confirm("Revoke this worker's access? Automatic fixture runs can move to another worker. Other active runs will fail.")) break;
                await post(`/api/nodes/${id}/${action}`);
                await refresh();
                manageNode(id);
                break;
            case "auto-route":
            case "cancel-job":
                await post(`/api/jobs/${id}/${action === "auto-route" ? "route" : "cancel"}`);
                await refresh();
                jobDetails(id);
                break;
            case "remove-classifier":
                await post("/api/classifier", { remove: true });
                closeEditor();
                await refresh();
                break;
            case "logout":
                await post("/api/logout");
                showLogin();
                break;
            case "refresh":
                await refresh();
                break;
        }
    } catch (error) {
        notify(error.message, true);
    } finally {
        target.disabled = false;
    }
});

window.addEventListener("hashchange", () => {
    if (!state) return;
    showPage();
    window.scrollTo(0, 0);
    if (selectedJob() && !byId(state.jobs, selectedJob())) refresh();
});
window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !editor || event.defaultPrevented) return;
    const browse = document.querySelector(".model-browser:not([hidden])");
    if (browse) {
        const toggle = browse.closest(".model-field").querySelector('[data-action="browse-models"]');
        toggle.click();
        toggle.focus();
    } else closeEditor();
});
const signIn = location.hash.match(/^#login\/([\w-]{43})(?:\/([a-f0-9]{16}))?$/);
if (signIn) {
    history.replaceState(null, "", signIn[2] ? `#jobs/${signIn[2]}` : "#fleet");
    try {
        await post("/api/login", { code: signIn[1] });
        await refresh();
    } catch (error) {
        showLogin(error.message);
    }
} else await refresh();
setInterval(() => { if (state) refresh(false); }, 3000);
setInterval(() => {
    if (editor?.kind !== "job-details") return;
    const job = byId(state.jobs, editor.id);
    if (job && !job.finishedAt) document.querySelector("#run-time").textContent = elapsed(job);
}, 1000);
