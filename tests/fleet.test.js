import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createFleetServer } from "../src/fleet/server.js";
import { CliProvider } from "../src/fleet/cli-provider.js";
import { FleetService } from "../src/fleet/service.js";
import { buildPatchMessages, buildPlanMessages } from "../src/llm/prompts.js";
import { ModelCatalog } from "../src/fleet/model-catalog.js";
import { chooseNode } from "../src/fleet/routing.js";
import { FleetState, priceUsage, token } from "../src/fleet/state.js";

test("signed Jira intake routes a single job and delivers credentials only to the scoped worker", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jai-fleet-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const jira = http.createServer((request, response) => {
        assert.match(request.url, /ENG-42$/);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
            key: "ENG-42",
            fields: { summary: "Fix an equality rule", description: "Handle comparison.\nAcceptance criteria\n- Preserve comparison behavior." }
        }));
    });
    await new Promise(resolve => jira.listen(0, "127.0.0.1", resolve));
    t.after(() => jira.close());
    const adminToken = token();
    const webhookSecret = token();
    const config = loadConfig({ env: {
        JAI_RUNTIME_ROOT: dir, JAI_ADMIN_TOKEN: adminToken,
        JIRA_BASE_URL: `http://127.0.0.1:${jira.address().port}`, JIRA_EMAIL: "jira@example.test", JIRA_API_TOKEN: token(),
        JAI_JIRA_WEBHOOK_SECRET: webhookSecret, JAI_JIRA_PROJECT: "ENG", JAI_JIRA_SCENARIO: "case-21436-eqeqeq-typeof-autofix"
    } });
    config.server.port = 0;
    const panel = await createFleetServer(config);
    t.after(() => panel.close());
    const origin = `http://127.0.0.1:${panel.address().port}`;
    const request = (route, body, headers = {}) => fetch(origin + route, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    assert.deepEqual(await (await request("/health")).json(), { ok: true });
    const home = await request("/");
    assert.match(home.headers.get("content-security-policy"), /font-src 'self'/);
    assert.match(await home.text(), /href="\/mark.svg"/);
    assert.match((await request("/mark.svg")).headers.get("content-type"), /^image\/svg\+xml/);
    for (const font of ["geist", "geist-mono"]) {
        const response = await request(`/fonts/${font}.woff2`);
        assert.equal(response.headers.get("content-type"), "font/woff2");
        assert.equal(Buffer.from(await response.arrayBuffer()).toString("ascii", 0, 4), "wOF2");
    }
    assert.equal((await request("/api/dashboard")).status, 401);
    for (const action of ["ssh-key", "ssh-install"]) {
        assert.equal((await request(`/api/nodes/0000000000000000/${action}`, {}, { origin })).status, 401);
    }
    assert.equal((await request("/api/source-repository", { repository: "team/project" }, { origin })).status, 401);
    assert.equal((await request("/api/login", { token: adminToken })).status, 403);
    const login = await request("/api/login", { token: adminToken }, { origin });
    const admin = { origin, cookie: login.headers.get("set-cookie").split(";")[0] };
    const call = (route, body) => request(route, body, admin).then(async response => {
        assert.ok(response.ok, `${route} returned ${response.status}`);
        return response.json();
    });
    const apiKey = token();
    const secretValue = token();
    assert.equal((await request("/api/source-repository", { repository: "https://example.test/team/project" }, admin)).status, 400);
    await call("/api/source-repository", { repository: "https://github.com/team/project.git" });
    assert.equal((await call("/api/dashboard")).sourceRepository, "team/project");
    const { id: accountId } = await call("/api/accounts", {
        agent: "codex", name: "Team", model: "test-model", key: apiKey, budget: 1, inputRate: 1, outputRate: 10
    });
    const { id: nodeId } = await call("/api/nodes", { name: "Worker", template: "general", agent: "codex", tools: ["node"], accountId });
    assert.equal((await call("/api/dashboard")).sshEnabled, false);
    for (const action of ["ssh-key", "ssh-install"]) {
        assert.equal((await request(`/api/nodes/${nodeId}/${action}`, {}, admin)).status, 403);
    }
    const pairing = await call(`/api/nodes/${nodeId}/pairing`, {});
    await call("/api/secrets", { name: "SIE_API_KEY", value: secretValue, nodeIds: [nodeId] });
    const credential = token();
    const route = `/api/worker/${nodeId}`;
    const headers = { authorization: `Bearer ${credential}` };
    assert.equal((await request(`${route}/pair`, { code: pairing.code, credential })).status, 200);
    assert.equal((await request(`${route}/pair`, { code: pairing.code, credential: token() })).status, 401);
    assert.equal((await request(`${route}/poll`, { live: true }, { authorization: `Bearer ${token()}` })).status, 401);
    await request(`${route}/poll`, { live: true }, headers);
    const event = { webhookEvent: "jira:issue_created", issue: { key: "ENG-42" } };
    const signature = "sha256=" + crypto.createHmac("sha256", webhookSecret).update(JSON.stringify(event)).digest("hex");
    assert.equal((await request("/api/jira", event)).status, 401);
    const created = await (await request("/api/jira", event, { "x-hub-signature": signature })).json();
    const duplicate = await (await request("/api/jira", event, { "x-hub-signature": signature })).json();
    assert.deepEqual(duplicate, { id: created.id, duplicate: true });
    await call("/api/source-repository", { repository: "team/another-project" });
    const assignment = await (await request(`${route}/poll`, { live: true }, headers)).json();
    assert.equal(assignment.job.id, created.id);
    assert.equal(assignment.job.sourceRepository, "team/project");
    assert.equal(assignment.account.key, apiKey);
    assert.equal(assignment.secrets.SIE_API_KEY, secretValue);
    assert.deepEqual(await (await request(`${route}/poll`, { live: true }, headers)).json(), {});
    const result = {
        id: created.id, claim: assignment.job.claim, status: "verified", body: "Draft PR", patch: "Patch",
        usage: { measured: true, inputTokens: 2000, outputTokens: 3000 }
    };
    assert.equal((await request(`${route}/complete`, { ...result, claim: token() }, headers)).status, 409);
    assert.equal((await request(`${route}/complete`, result, headers)).status, 200);
    assert.equal((await request(`${route}/complete`, result, headers)).status, 200);
    const dashboard = await call("/api/dashboard");
    assert.equal(dashboard.accounts[0].spent, 0.032);
    assert.equal(dashboard.jobs[0].status, "verified");
    const artifact = await request(`/api/jobs/${created.id}/draft`, undefined, admin);
    assert.equal(await artifact.text(), "Draft PR");
    const persisted = fs.readFileSync(path.join(dir, "fleet", "state.json"), "utf8");
    for (const secret of [apiKey, secretValue, credential, pairing.code]) {
        assert.ok(!JSON.stringify(dashboard).includes(secret));
        assert.ok(!persisted.includes(secret));
    }
    const liveDemo = await call("/api/jobs", { scenarioId: "case-21436-eqeqeq-typeof-autofix", liveSample: true, nodeId });
    const liveAssignment = await (await request(`${route}/poll`, { live: true }, headers)).json();
    assert.equal(liveAssignment.job.id, liveDemo.id);
    assert.equal(liveAssignment.job.liveSample, true);
    assert.equal(liveAssignment.job.sourceRepository, "team/another-project");
    assert.equal(liveAssignment.job.demo, false);
    assert.equal(liveAssignment.job.ticket.fixture, true);
    const update = { id: liveDemo.id, claim: liveAssignment.job.claim, progress: [
        { stage: "plan", at: "2026-12-11T15:00:00.000Z" },
        { stage: "patch", attempt: 2, at: "2026-12-11T15:00:01.000Z", secret: secretValue },
        { stage: "invalid", at: "2026-12-11T15:00:02.000Z" }
    ] };
    assert.equal((await request(`${route}/renew`, update, headers)).status, 200);
    const details = (await call("/api/dashboard")).jobs.find(job => job.id === liveDemo.id);
    assert.deepEqual(details.progress.map(item => item.title), ["Planning the change", "Generating the patch"]);
    assert.equal(details.progress[1].attempt, 2);
    assert.ok(!JSON.stringify(details.progress).includes(secretValue));

    const nextDemo = await call("/api/jobs", { scenarioId: "case-21436-eqeqeq-typeof-autofix", liveSample: true, nodeId });
    const queuedDemo = (await call("/api/dashboard")).jobs.find(job => job.id === nextDemo.id);
    assert.equal(queuedDemo.status, "queued");
    assert.match(queuedDemo.reason, /current run/);
    assert.deepEqual(await (await request(`${route}/poll`, { live: true }, headers)).json(), {});
    const routerKey = token();
    const router = await call("/api/accounts", {
        agent: "openrouter", name: "Router", model: "openrouter/openai/gpt-4.1", key: routerKey
    });
    const opencode = await call("/api/nodes", {
        name: "OpenCode worker", agent: "opencode", template: "web", tools: ["node"], accountId: router.id,
        model: "anthropic/claude-sonnet-4"
    });
    await call("/api/classifier", { accountId: router.id, model: "~typesafe/jev-latest" });
    const openRouterBoard = await call("/api/dashboard");
    assert.equal(openRouterBoard.nodes.find(node => node.id === opencode.id).model, "anthropic/claude-sonnet-4");
    assert.equal(openRouterBoard.accounts.find(account => account.id === router.id).model, "openai/gpt-4.1");
    assert.deepEqual(openRouterBoard.classifier, { model: "~typesafe/jev-latest", accountId: router.id });
    assert.ok(!JSON.stringify(openRouterBoard).includes(routerKey));
});

test("Jev can select an eligible node and uncertain results remain unassigned", async () => {
    const nodes = [
        { id: "general", template: "general", tools: ["node"], agent: "codex" },
        { id: "web", template: "web", tools: ["node", "chromium"], agent: "claude" }
    ];
    const ticket = { title: "Fix the browser UI", description: "", labels: [] };
    const response = (choice, confidence) => async (url, request) => {
        assert.equal(url, "https://openrouter.ai/api/alpha/decisions");
        assert.deepEqual(Object.keys(JSON.parse(request.body).questions.node.criteria), ["general", "web", "review"]);
        return Response.json({ answers: { node: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } } });
    };
    assert.equal((await chooseNode(ticket, nodes, { key: "test", fetcher: response("web", 0.9) })).nodeId, "web");
    assert.equal((await chooseNode(ticket, nodes, { key: "test", fetcher: response("outside", 0.9) })).method, "review");
    assert.equal((await chooseNode(ticket, nodes, { key: "test", fetcher: response("web", 0.42) })).method, "review");
    assert.equal((await chooseNode(ticket, nodes)).nodeId, "web");
});


test("model catalog normalizes text model pricing and shares concurrent catalog loads", async () => {
    let calls = 0;
    const catalog = new ModelCatalog(async () => {
        calls++;
        const architecture = { input_modalities: ["text", "image"], output_modalities: ["text"] };
        return Response.json({ data: [
            { id: "vendor/model", name: "Model", architecture, context_length: 128000,
                pricing: { prompt: "0.000002", completion: "0.000008" }, supported_parameters: ["tools"] },
            { id: "typesafe/jev-router", architecture }
        ] });
    });
    const [first, second] = await Promise.all([catalog.list(), catalog.list()]);
    assert.equal(first, second);
    assert.equal(calls, 1);
    assert.equal(first.models.length, 1);
    const [model] = first.models;
    assert.equal(model.inputRate, 2);
    assert.equal(model.outputRate, 8);
    assert.equal(model.image, true);
    assert.equal(model.tools, true);
});

function localFleet(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jai-fleet-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({ env: { JAI_RUNTIME_ROOT: dir, JAI_ADMIN_TOKEN: token() } });
    config.server.port = 0;
    return new FleetService(config, new FleetState(config));
}

test("the fleet remembers the source separately from the demo PR target and snapshots it on submission", async t => {
    const fleet = localFleet(t);
    const initial = fleet.dashboard();
    const scenarioId = "case-21436-eqeqeq-typeof-autofix";
    fleet.saveSourceRepository({ repository: "  my-team/rules.js  " });
    const reopened = new FleetService(fleet.config, new FleetState(fleet.config));
    const dashboard = reopened.dashboard();
    assert.equal(dashboard.sourceRepository, "my-team/rules.js");
    assert.equal(dashboard.demoRepository, initial.demoRepository);
    assert.equal(dashboard.sourceOverridden, true);
    await assert.rejects(reopened.submit({ scenarioId, expectedSourceRepository: "another/team" }), { status: 409 });
    await reopened.submit({ scenarioId, sourceRepository: "untrusted/input" });
    reopened.saveSourceRepository({ reset: true });
    const restored = reopened.dashboard();
    assert.equal(restored.sourceRepository, initial.sourceRepository);
    assert.equal(restored.sourceOverridden, false);
    assert.equal(restored.jobs[0].sourceRepository, "my-team/rules.js");
    assert.equal(restored.jobs[0].publication, undefined);
});

test("worker-managed OpenRouter credentials stay off the panel and must be present for live claims", async t => {
    const fleet = localFleet(t);
    const account = { agent: "openrouter", model: "vendor/model", name: "Local", workerKey: true };
    assert.throws(() => fleet.saveAccount({ ...account, key: "unexpected" }), /only on the worker/);
    const { id: accountId } = fleet.saveAccount(account);
    fleet.saveAccount({ ...account, workerKey: false, budget: 1 }, accountId);
    assert.equal(fleet.dashboard().accounts[0].workerKey, true);
    assert.equal(fleet.store.data.accounts[0].value, null);
    assert.throws(() => fleet.saveClassifier({ accountId, model: "~typesafe/jev-latest" }), /panel key/);
    const { id } = fleet.createNode({ name: "Mac", template: "general", tools: ["node"], agent: "opencode", accountId });
    const enrollment = fleet.nodeAction(id, "pairing", {}, "local", "remote");
    assert.match(enrollment.compose, /OPENROUTER_API_KEY/);
    const credential = token();
    fleet.pair(id, { code: enrollment.code, credential });
    const poll = hasOpenRouterKey => fleet.worker(id, credential, "poll", { live: true, installed: ["opencode"], hasOpenRouterKey });
    const job = { scenarioId: "case-21436-eqeqeq-typeof-autofix", nodeId: id, liveSample: true };
    poll(false);
    await assert.rejects(fleet.submit(job), /OPENROUTER_API_KEY/);
    poll(true);
    await fleet.submit(job);
    assert.deepEqual(poll(false), {});
    assert.deepEqual(poll(true).account, { workerKey: true, model: account.model });
});

test("local browser sign-in requires the admin token and cannot be replayed", async t => {
    const { config } = localFleet(t);
    const server = await createFleetServer(config);
    t.after(() => server.close());
    const origin = "http://127.0.0.1:" + server.address().port;
    const login = body => fetch(origin + "/api/login", {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    assert.equal((await login({ oneTime: true, token: token() })).status, 401);
    const issued = await login({ oneTime: true, token: config.env.JAI_ADMIN_TOKEN });
    assert.equal(issued.headers.get("set-cookie"), null);
    const { code } = await issued.json();
    assert.notEqual(code, config.env.JAI_ADMIN_TOKEN);
    const first = await login({ code });
    assert.equal(first.status, 200);
    assert.match(first.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    assert.equal((await login({ code })).status, 401);
    const stale = await (await login({ oneTime: true, token: config.env.JAI_ADMIN_TOKEN })).json();
    const later = Date.now() + 31000;
    t.mock.method(Date, "now", () => later);
    assert.equal((await login(stale)).status, 401);
});

test("OpenCode forwards strict plan and edit schemas and totals usage from CLI events", async t => {
    const account = { key: token(), model: "vendor/model" };
    const catalog = t.mock.method(ModelCatalog.prototype, "lookup", async () => ({
        name: "Test", structured: true, reasoningEffort: true, context: 65536, inputRate: 1, outputRate: 4
    }));
    const requests = [];
    const run = (binary, args, { cwd, env }) => {
        assert.equal(binary, "opencode");
        assert.ok(args.includes("openrouter/" + account.model));
        assert.equal(env.OPENROUTER_API_KEY, account.key);
        const file = fs.readFileSync(path.join(cwd, "opencode.json"), "utf8");
        assert.ok(!file.includes(account.key));
        const config = JSON.parse(file);
        assert.equal(config.permission["*"], "deny");
        const model = config.provider.openrouter.models[account.model];
        assert.deepEqual(model.cost, { input: 1, output: 4 });
        assert.equal(model.options.reasoning.effort, "low");
        const { json_schema: schema } = model.options.response_format;
        assert.equal(schema.strict, true);
        assert.equal(schema.schema.additionalProperties, false);
        requests.push(schema);
        return { code: 0, stdout: [
            { type: "text", part: { text: '{"ok":' } },
            { type: "text", part: { text: "true}" } },
            { type: "step_finish", part: { reason: "stop", tokens: { input: 20, cache: { read: 8 }, output: 5, reasoning: 1 }, cost: 0.001 } }
        ].map(value => JSON.stringify(value)).join("\n") };
    };
    const provider = new CliProvider("opencode", account, run);
    const plan = buildPlanMessages({ ticket: {}, candidates: [], snippets: [], tools: [], maxFiles: 5 });
    const edits = buildPatchMessages({ ticket: {}, plan: {}, files: [{ path: "lib/rules/test.js", content: "x" }], maxBytes: 1000, exactEdits: true });
    assert.deepEqual(await provider.plan(plan), { ok: true });
    assert.deepEqual(await provider.proposePatch(edits), { ok: true });
    assert.equal(catalog.mock.callCount(), 2);
    assert.deepEqual(requests.map(schema => schema.name), ["maintenance_plan", "maintenance_patch"]);
    assert.equal(requests[0].schema.properties.checks.items.additionalProperties, false);
    assert.deepEqual(requests[1].schema.properties.edits.items.properties.path.enum, ["lib/rules/test.js"]);
    assert.deepEqual(provider.usage, { measured: true, inputTokens: 56, outputTokens: 12, usd: 0.002 });
});

test("OpenCode rejects partial output and reports provider errors without raw content", async t => {
    t.mock.method(ModelCatalog.prototype, "lookup", async () => null);
    const secret = token();
    const events = [
        { type: "text", part: { text: '{"ok":true}' } },
        { type: "step_finish", part: { reason: "length" } }
    ];
    const provider = new CliProvider("opencode", { key: token(), model: "vendor/custom" },
        () => ({ code: 0, stdout: events.map(value => JSON.stringify(value)).join("\n") + '\n{"broken":"' + secret }));
    const input = { messages: [] };
    await assert.rejects(provider.plan(input), { kind: "invalid_json" });
    events[1].part.reason = "stop";
    events[0].part.text = '{"patch":"';
    await assert.rejects(provider.proposePatch(input), { kind: "invalid_json" });
    events.push({ type: "error", error: { data: { statusCode: 402, message: secret } } });
    await assert.rejects(provider.plan(input), error => /credits/.test(error.message) && !error.message.includes(secret));
});

test("busy workers queue on a shared cap and availability follows the actual claim rules", async t => {
    const fleet = localFleet(t);
    const account = { agent: "openrouter", name: "Test", model: "vendor/model", key: token(), budget: 1 };
    const { id: accountId } = fleet.saveAccount(account);
    const sample = { liveSample: true, scenarioId: "case-21436-eqeqeq-typeof-autofix" };
    const worker = name => {
        const { id } = fleet.createNode({ name, agent: "opencode", tools: ["node"], template: "general", accountId });
        const credential = token();
        fleet.pair(id, { code: fleet.nodeAction(id, "pairing", {}, "local", "remote").code, credential });
        return {
            id, view: () => fleet.dashboard().nodes.find(node => node.id === id),
            poll: (live = true, installed = ["opencode"]) => fleet.worker(id, credential, "poll", { live, installed }),
            finish: (job, usage) => fleet.worker(id, credential, "complete", { id: job.id, claim: job.claim, status: "failed", usage }),
            submit: () => fleet.submit({ ...sample, nodeId: id })
        };
    };
    const a = worker("A"), b = worker("B");
    a.poll(false);
    assert.match(a.view().blocker, /JAI_NODE_LIVE/);
    a.poll(true, []);
    assert.match(a.view().blocker, /Install OpenCode/);
    await assert.rejects(a.submit(), /Install OpenCode/);
    a.poll();
    b.poll();
    await a.submit();
    const first = a.poll().job;
    assert.throws(() => fleet.recordCost(first.id, 0), /completed live run/);
    const second = await b.submit();
    assert.equal(b.view().waitingFor, first.id);
    assert.equal(b.view().blocker, null);
    assert.deepEqual(b.poll(), {});
    assert.match(fleet.dashboard().jobs[0].reason, /capped account/);
    fleet.nodeAction(b.id, "pause");
    await assert.rejects(fleet.route(second.id, b.id), /paused/);
    assert.match(fleet.dashboard().jobs[0].reason, /paused/);
    fleet.nodeAction(b.id, "pause");
    a.finish(first, { usd: 1 });
    assert.match(fleet.dashboard().jobs[0].reason, /spending cap/);
    await assert.rejects(b.submit(), /spending cap/);
    assert.deepEqual(b.poll(), {});
    fleet.saveAccount({ ...account, budget: 2 }, accountId);
    const claimed = b.poll().job;
    assert.equal(claimed.id, second.id);
    b.finish(claimed, {});
    assert.match(a.view().blocker, /no cost data/);
    assert.equal(a.view().costReviewJobId, claimed.id);
    assert.equal(b.view().costReviewJobId, claimed.id);
    assert.equal(fleet.dashboard().accounts[0].unpricedJobId, claimed.id);
    assert.throws(() => fleet.recordCost(claimed.id, -1), /provider charge/);
    assert.throws(() => fleet.recordCost(claimed.id, null), /provider charge/);
    fleet.recordCost(claimed.id, 0.25);
    assert.equal(a.view().costReviewJobId, undefined);
    assert.equal(a.view().blocker, null);
    assert.equal(fleet.dashboard().accounts[0].spent, 1.25);
    assert.equal(fleet.dashboard().jobs[0].usage.source, "manual");
    assert.throws(() => fleet.recordCost(claimed.id, 0), /completed live run/);
    fleet.saveAccount({ ...account, enabled: false }, accountId);
    assert.match(a.view().blocker, /enabled provider/);
    fleet.store.data.nodes[0].lastSeen = Date.now() - 40000;
    assert.match(a.view().blocker, /offline/);
});

test("OpenCode estimated spend distinguishes paid CLI placeholders from free models and reported bills", () => {
    const usage = { measured: true, inputTokens: 1000, outputTokens: 500, usd: 0 };
    const rates = { input: 1, output: 4 };
    assert.deepEqual(priceUsage("opencode", rates, usage), { inputTokens: 1000, outputTokens: 500, usd: 0.003, source: "estimated" });
    assert.equal(priceUsage("opencode", { input: 0, output: 0 }, usage).usd, 0);
    assert.equal(priceUsage("openrouter", rates, usage).usd, 0);
    assert.equal(priceUsage("opencode", null, { measured: true }).usd, null);
});
