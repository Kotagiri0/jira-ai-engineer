import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { ModelCatalog } from "./model-catalog.js";
import { FleetService, requireThat } from "./service.js";
import { FleetState, same, token } from "./state.js";
import { BenchmarkStore, exportDraft } from "./benchmarks.js";
import { SshSetup } from "./ssh-setup.js";

const loopback = new Set(["127.0.0.1", "localhost", "::1"]);
const assets = {
    "/": ["index.html", "text/html"],
    "/fleet.css": ["fleet.css", "text/css"],
    "/fleet.js": ["fleet.js", "text/javascript"],
    "/keywords.js": ["keywords.js", "text/javascript"],
    "/fonts/geist.woff2": ["fonts/geist.woff2", "font/woff2"],
    "/fonts/geist-mono.woff2": ["fonts/geist-mono.woff2", "font/woff2"],
    "/mark.svg": ["mark.svg", "image/svg+xml"],
    "/lucide.svg": ["lucide.svg", "image/svg+xml"]
};

async function readBody(request) {
    requireThat(request.headers["content-type"]?.split(";")[0] === "application/json", "Expected application/json.", 415);
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        requireThat(size <= 256 * 1024, "Request is too large.", 413);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function parse(raw) {
    try {
        const value = JSON.parse(raw);
        if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
        // Reject malformed JSON with the same response as a non-object body.
    }
    requireThat(false, "Expected a JSON object.");
}

function panelOrigin(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw new Error("JAI_PANEL_URL must be an HTTPS origin.");
    }
    return url.origin;
}

export async function createFleetServer(config) {
    const publicOrigin = config.env.JAI_PANEL_URL ? panelOrigin(config.env.JAI_PANEL_URL) : null;
    if (!loopback.has(config.server.host) && (!publicOrigin || (config.env.JAI_ADMIN_TOKEN?.length ?? 0) < 24)) {
        throw new Error("Remote binding requires JAI_PANEL_URL and a JAI_ADMIN_TOKEN of at least 24 characters.");
    }
    const store = new FleetState(config);
    const fleet = new FleetService(config, store);
    const benchmarks = new BenchmarkStore(config.varRoot);
    const setup = new SshSetup(fleet, publicOrigin);
    const sessions = new Map();
    const signIns = new Map();
    const models = new ModelCatalog();
    const publishIfReady = job => {
        if (job?.status !== "verified" || job.publication?.status !== "pending") return;
        fleet.publishDemo(job.id).catch(() => console.error("Could not start demo publication for job", job.id));
    };

    const server = http.createServer(async (request, response) => {
        response.setHeader("cache-control", "no-store");
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("referrer-policy", "no-referrer");
        response.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
        const send = (status, type, body) => {
            response.writeHead(status, { "content-type": type.startsWith("font/") ? type : `${type}; charset=utf-8` });
            response.end(body);
        };
        const json = (status, body) => send(status, "application/json", JSON.stringify(body));

        try {
            // Railway's health probe uses its own Host header. Keep this response static.
            if (request.method === "GET" && request.url === "/health") {
                const revision = config.env.JAI_REVISION;
                return json(200, /^[a-f0-9]{40}$/.test(revision ?? "") ? { ok: true, revision } : { ok: true });
            }
            const port = server.address().port;
            const localHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
            const host = request.headers.host;
            const behindProxy = publicOrigin && host === new URL(publicOrigin).host;
            const localWorker = host === `host.docker.internal:${port}` && request.url?.startsWith("/api/worker/");
            requireThat(behindProxy || (loopback.has(config.server.host) && (localHosts.includes(host) || localWorker)), "Unknown panel host.", 421);
            const origin = behindProxy ? publicOrigin : `http://${host}`;
            const url = new URL(request.url, origin);
            requireThat(url.origin === origin, "Invalid request address.");
            const pathname = url.pathname;
            const post = request.method === "POST";
            if (request.method === "GET" && Object.hasOwn(assets, pathname)) {
                const [file, type] = assets[pathname];
                return send(200, type, fs.readFileSync(new URL(`./ui/${file}`, import.meta.url)));
            }
            if (post && pathname === "/api/jira") {
                const secret = config.env.JAI_JIRA_WEBHOOK_SECRET;
                const scenarioId = config.env.JAI_JIRA_SCENARIO;
                const project = config.env.JAI_JIRA_PROJECT;
                requireThat(secret && scenarioId && project, "Jira webhook is not configured.", 503);
                const raw = await readBody(request);
                const signature = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
                requireThat(same(request.headers["x-hub-signature"], signature), "Invalid webhook signature.", 401);
                const event = parse(raw);
                const key = event.issue?.key;
                if (event.webhookEvent !== "jira:issue_created" || typeof key !== "string"
                    || !key.startsWith(`${project}-`)) return json(200, { ignored: true });
                return json(202, await fleet.submit({ issueKey: key, scenarioId }, true));
            }
            const worker = post && pathname.match(/^\/api\/worker\/([a-f0-9]{16})\/(pair|poll|renew|complete)$/);
            if (worker) {
                const [, nodeId, action] = worker;
                const body = parse(await readBody(request));
                if (action === "pair") return json(200, fleet.pair(nodeId, body));
                const credential = request.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
                const result = fleet.worker(nodeId, credential, action, body);
                if (action === "complete") publishIfReady(store.data.jobs.find(job => job.id === body.id));
                return json(200, result);
            }

            const cookie = (request.headers.cookie ?? "").match(/(?:^|;\s*)jai_session=([\w-]{43})(?:;|$)/)?.[1];
            const session = sessions.get(cookie);
            if (post) requireThat(request.headers.origin === origin, "Invalid request origin.", 403);
            if (post && pathname === "/api/login") {
                const body = parse(await readBody(request));
                const local = !publicOrigin && loopback.has(config.server.host) && localHosts.includes(host);
                if (body.code !== undefined) {
                    const expires = signIns.get(body.code);
                    signIns.delete(body.code);
                    requireThat(local && expires > Date.now(), "Sign-in link expired. Run npm run panel:open again.", 401);
                } else {
                    requireThat(typeof body.token === "string" && same(store.admin, body.token.trim()), "Invalid admin token.", 401);
                    if (body.oneTime === true) {
                        requireThat(local, "Browser sign-in links are only available on a local panel.", 403);
                        const code = token();
                        if (signIns.size >= 5) signIns.delete(signIns.keys().next().value);
                        signIns.set(code, Date.now() + 30_000);
                        return json(200, { code });
                    }
                }
                for (const [key, expires] of sessions) if (expires <= Date.now()) sessions.delete(key);
                if (sessions.size >= 100) sessions.delete(sessions.keys().next().value);
                const sessionId = token();
                sessions.set(sessionId, Date.now() + 8 * 60 * 60_000);
                response.setHeader("set-cookie", `jai_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${behindProxy ? "; Secure" : ""}`);
                return json(200, {});
            }
            requireThat(session > Date.now(), "Sign in to the panel.", 401);
            if (post && pathname === "/api/logout") {
                sessions.delete(cookie);
                response.setHeader("set-cookie", "jai_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
                return json(200, {});
            }
            if (request.method === "GET") {
                if (pathname === "/api/dashboard") {
                    const dashboard = fleet.dashboard(url.searchParams.get("job"));
                    dashboard.sshEnabled = Boolean(behindProxy);
                    for (const node of dashboard.nodes) node.setup = setup.status.get(node.id);
                    return json(200, dashboard);
                }
                if (pathname === "/api/models") {
                    try {
                        return json(200, await models.list());
                    } catch {
                        return json(502, { error: "OpenRouter’s catalog is unavailable. Try again or enter a model ID." });
                    }
                }
                if (pathname === "/api/benchmarks") return json(200, benchmarks.reports);
                const draft = pathname.match(/^\/api\/jobs\/([a-f0-9]{16})\/swebench$/);
                if (draft) {
                    const data = exportDraft(store.data.jobs.find(job => job.id === draft[1]));
                    response.setHeader("content-disposition", `attachment; filename="jai-${draft[1]}.json"`);
                    return json(200, data);
                }
                const artifact = pathname.match(/^\/api\/jobs\/([a-f0-9]{16})\/(draft|patch)$/);
                if (artifact) {
                    const value = store.data.jobs.find(job => job.id === artifact[1])?.result?.[artifact[2] === "draft" ? "body" : "patch"];
                    requireThat(value, "Artifact not found.", 404);
                    const extension = artifact[2] === "draft" ? "md" : "patch";
                    response.setHeader("content-disposition", `attachment; filename="jai-${artifact[1]}.${extension}"`);
                    return send(200, "text/plain", value);
                }
            }
            if (post) {
                const body = parse(await readBody(request));
                if (pathname === "/api/benchmarks") return json(201, benchmarks.add(body));
                if (pathname === "/api/templates") return json(201, fleet.saveTemplate(body));
                const template = pathname.match(/^\/api\/templates\/([a-z0-9]+)(\/remove)?$/);
                if (template) return json(200, template[2]
                    ? fleet.deleteTemplate(template[1], body.revision)
                    : fleet.saveTemplate(body, template[1]));
                if (pathname === "/api/nodes") return json(201, fleet.createNode(body));
                const node = pathname.match(/^\/api\/nodes\/([a-f0-9]{16})\/(pause|pairing|revoke|account|ssh-key|ssh-install)$/);
                if (node) {
                    const [, id, action] = node;
                    if (action.startsWith("ssh-")) {
                        requireThat(behindProxy, "SSH setup needs a public HTTPS panel.", 403);
                        if (action === "ssh-key") return json(200, await setup.inspect(id, cookie, body));
                        return json(202, setup.start(id, cookie, body));
                    }
                    if (action === "revoke" || action === "pairing") setup.challenges.delete(id);
                    if (action !== "pause" && action !== "revoke") {
                        requireThat(!setup.status.get(id)?.running, "Wait for SSH setup to finish.", 409);
                    }
                    if (action === "pairing" || action === "revoke") setup.status.delete(id);
                    const workerOrigin = publicOrigin ?? `http://host.docker.internal:${port}`;
                    return json(200, fleet.nodeAction(id, action, body, origin, workerOrigin));
                }
                const account = pathname.match(/^\/api\/accounts(?:\/([a-f0-9]{16}))?$/);
                if (account) return json(200, fleet.saveAccount(body, account[1]));
                if (pathname === "/api/secrets") return json(200, fleet.saveSecret(body));
                const secret = pathname.match(/^\/api\/secrets\/([a-f0-9]{16})\/remove$/);
                if (secret) return json(200, fleet.deleteSecret(secret[1]));
                if (pathname === "/api/classifier") return json(200, fleet.saveClassifier(body));
                if (pathname === "/api/source-repository") return json(200, fleet.saveSourceRepository(body));
                if (pathname === "/api/jobs") return json(202, await fleet.submit(body));
                const job = pathname.match(/^\/api\/jobs\/([a-f0-9]{16})\/(route|cancel|cost|publish)$/);
                if (job?.[2] === "publish") return json(200, await fleet.publishDemo(job[1]));
                if (job?.[2] === "cost") return json(200, fleet.recordCost(job[1], body.usd));
                if (job) return json(200, job[2] === "route" ? await fleet.route(job[1], body.nodeId) : fleet.cancel(job[1]));
            }
            return json(404, { error: "Not found." });
        } catch (error) {
            if (response.destroyed) return;
            if (!error.status) console.error("Fleet request failed", error.name, error.code ?? "");
            return json(error.status ?? 500, { error: error.status ? error.message : "The panel could not complete this request." });
        }
    });
    server.requestTimeout = 30_000;
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.server.port, config.server.host, resolve);
    });
    for (const job of store.data.jobs) {
        if (job.publication?.status === "publishing") job.publication.status = "pending";
        publishIfReady(job);
    }
    console.log(`Fleet dashboard: ${publicOrigin ?? `http://localhost:${server.address().port}`}`);
    if (!publicOrigin) console.log("Run npm run panel:open to sign in locally.");
    console.log(config.env.JAI_ADMIN_TOKEN ? "Admin token is configured in JAI_ADMIN_TOKEN."
        : `Admin token file: ${config.varRoot}/fleet/admin-token`);
    return server;
}
