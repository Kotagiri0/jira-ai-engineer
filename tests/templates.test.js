import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createFleetServer } from "../src/fleet/server.js";
import { FleetService } from "../src/fleet/service.js";
import { FleetState, token } from "../src/fleet/state.js";
import { chooseNode } from "../src/fleet/routing.js";
import { toolNames } from "../src/fleet/profiles.js";
import { matchingKeywords } from "../src/fleet/ui/keywords.js";

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jai-templates-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({ env: { JAI_RUNTIME_ROOT: dir, JAI_ADMIN_TOKEN: token() } });
    config.fleet = {};
    config.server.port = 0;
    return new FleetService(config, new FleetState(config));
}

const template = {
    name: "Data engineering", description: "Handle SQL migrations.", tools: ["python", "postgres", "python"],
    keywords: [" SQL ", "sql", "database  migration"]
};

test("custom template defaults persist and remain independent of live nodes", async t => {
    const fleet = fixture(t);
    const key = token();
    const { id: accountId } = fleet.saveAccount({ name: "Engineering", agent: "openrouter", model: "test/small", key });
    const data = { ...template, agent: "opencode", accountId, model: "test/large", key: "ignored" };
    const { id, revision } = fleet.saveTemplate(data);
    const reopened = new FleetService(fleet.config, new FleetState(fleet.config));
    const profile = reopened.dashboard().templates[id];
    assert.deepEqual(profile.tools, ["node", "python", "postgres"]);
    assert.deepEqual(profile.keywords, ["sql", "database migration"]);
    assert.equal(profile.key, undefined);
    assert.ok(!JSON.stringify(reopened.dashboard()).includes(key));
    const initial = reopened.createNode({ name: "Analytics", template: id });
    const overridden = reopened.createNode({ name: "Lite", template: id, tools: ["jq"], agent: "fixture" });
    const updated = reopened.saveTemplate({ ...data, revision, name: "Storage", keywords: ["storage"], tools: ["sqlite"] }, id);
    assert.throws(() => reopened.createNode({ name: "Stale", template: id, templateRevision: revision }), { status: 409 });
    assert.throws(() => reopened.saveTemplate({ ...data, revision }, id), { status: 409 });
    assert.throws(() => reopened.deleteTemplate(id, revision), { status: 409 });
    reopened.createNode({ name: "Later", template: id });
    reopened.deleteTemplate(id, updated.revision);
    assert.throws(() => reopened.createNode({ name: "Gone", template: id }));
    const after = new FleetService(fleet.config, new FleetState(fleet.config));
    const dashboard = after.dashboard();
    assert.equal(dashboard.templates[id], undefined);
    const [old, lite, later] = dashboard.nodes;
    assert.equal(old.profile.name, data.name);
    assert.deepEqual(old.profile.keywords, profile.keywords);
    assert.equal(old.agent, "opencode");
    assert.equal(old.model, "test/large");
    assert.equal(old.accountId, accountId);
    assert.equal(lite.id, overridden.id);
    assert.equal(lite.accountId, null);
    assert.equal(lite.model, null);
    assert.deepEqual(lite.tools, ["node", "jq"]);
    assert.equal(later.profile.name, "Storage");
    assert.deepEqual(later.tools, ["node", "sqlite"]);
    const pairing = after.nodeAction(initial.id, "pairing", {}, "local", "remote");
    assert.match(pairing.compose, /JAI_TOOLS: "node python postgres"/);
    assert.match(pairing.compose, /JAI_AGENT: "opencode"/);
    assert.ok(!pairing.compose.includes(key));
    assert.equal((await chooseNode({ title: "SQL", description: "" }, [later, old])).nodeId, old.id);
});

test("template validation protects built-ins, tool arguments, provider boundaries and disabled accounts", t => {
    const fleet = fixture(t);
    assert.throws(() => fleet.deleteTemplate("web", 1), { status: 409 });
    assert.throws(() => fleet.saveTemplate(template, "general"), { status: 409 });
    for (const body of [
        { name: "   " }, { name: " web development " }, { tools: ["node", "--help"] },
        { tools: ["python\njava"] }, { tools: ["constructor"] }, { tools: [[]] },
        { agent: "no-agent" }, { agent: "fixture", model: "vendor/m" },
        { keywords: Array(25).fill("go") }, { keywords: ["x".repeat(49)] }, { keywords: [1] }
    ]) assert.throws(() => fleet.saveTemplate({ ...template, ...body }));
    const account = { agent: "codex", name: "Team", model: "test", key: token() };
    const { id: accountId } = fleet.saveAccount(account);
    assert.throws(() => fleet.saveTemplate({ ...template, accountId, agent: "opencode" }), /enabled account/);
    const { id } = fleet.saveTemplate({ ...template, agent: "codex", accountId });
    assert.throws(() => fleet.saveTemplate({ ...template, name: "DATA ENGINEERING" }), { status: 409 });
    fleet.saveAccount({ ...account, enabled: false }, accountId);
    assert.throws(() => fleet.createNode({ name: "No credentials", template: id }), /enabled account/);
    const deferred = fleet.saveTemplate({ ...template, name: "Decide later", agent: "opencode" });
    assert.throws(() => fleet.createNode({ name: "Missing", template: deferred.id }), /provider account/);
    assert.throws(() => fleet.createNode({ name: "Invalid", template: "__proto__" }), /template/);
    assert.equal(fleet.dashboard().nodes.length, 0);
});

test("literal keyword preview, fallback routing and Jev share saved profile data", async () => {
    assert.deepEqual(matchingKeywords(["C++", "rust", "[db]", "go", "a.*", "проект"], "Trust C++ [db] ago ПРОЕКТ"), ["C++", "[db]", "проект"]);
    const nodes = [
        { id: "general", template: "general", agent: "codex", tools: ["node"] },
        { id: "web", template: "web", agent: "codex", tools: ["node", "chromium"] },
        { id: "a", template: "one", profile: { ...template, keywords: ["sql"] }, tools: ["node"], agent: "codex" },
        { id: "b", template: "two", profile: { ...template, keywords: ["sql", "database migration"] }, tools: ["node", "postgres"], agent: "opencode", accountId: "private" }
    ];
    const ticket = { title: "Browser issue", description: "Database migration", labels: ["SQL"] };
    const chosen = await chooseNode(ticket, nodes);
    assert.equal(chosen.nodeId, "b");
    assert.equal((await chooseNode({ ...ticket, description: "" }, nodes)).nodeId, "a");
    assert.equal((await chooseNode({ ...ticket, description: "", labels: [] }, nodes)).nodeId, "web");
    assert.equal((await chooseNode({ title: "Other" }, nodes)).nodeId, "general");
    const fallback = await chooseNode(ticket, nodes, { key: "test", fetcher: async () => new Response(null, { status: 503 }) });
    assert.equal(fallback.nodeId, "b");
    let criteria;
    const review = await chooseNode(ticket, nodes, { key: "test", fetcher: async (url, opts) => {
        criteria = JSON.parse(opts.body).questions.node.criteria;
        return Response.json({ answers: { node: { type: "choice", choice: "review" } } });
    } });
    assert.match(criteria.b, /Data engineering.*SQL migrations.*database.*postgres.*opencode/);
    assert.doesNotMatch(criteria.b, /private/);
    assert.equal(review.method, "review");
});

test("CLI model defaults can be overridden without bypassing Codex spending limits", t => {
    const fleet = fixture(t);
    const provider = { agent: "codex", name: "Team", model: "small", key: token(), inputRate: 1, outputRate: 2 };
    const { id: accountId } = fleet.saveAccount(provider);
    const defaults = { ...template, agent: "codex", accountId, model: "large" };
    const { id } = fleet.saveTemplate(defaults);
    const { id: nodeId } = fleet.createNode({ name: "CLI", template: id });
    assert.equal(fleet.dashboard().nodes[0].model, "large");
    const credential = token();
    fleet.pair(nodeId, { code: fleet.nodeAction(nodeId, "pairing", {}, "local", "remote").code, credential });
    fleet.worker(nodeId, credential, "poll", { live: true, installed: ["codex"] });
    fleet.saveAccount({ ...provider, budget: 5 }, accountId);
    assert.match(fleet.dashboard().nodes[0].blocker, /default model/);
    assert.throws(() => fleet.createNode({ name: "Oops", template: id }), /default model/);
    fleet.nodeAction(nodeId, "account", { accountId, model: "" });
    assert.equal(fleet.dashboard().nodes[0].blocker, null);
    fleet.createNode({ name: "Clear default", template: id, model: null });
    assert.equal(fleet.dashboard().nodes[1].model, null);
});

test("catalog tools have Docker build rules and template endpoints require a same-origin admin", async t => {
    const dockerfile = fs.readFileSync(new URL("../Dockerfile.worker", import.meta.url), "utf8");
    for (const tool of Object.keys(toolNames)) assert.ok(dockerfile.includes(" " + tool + ")"), tool);
    const { config } = fixture(t);
    const server = await createFleetServer(config);
    t.after(() => server.close());
    const origin = "http://127.0.0.1:" + server.address().port;
    const headers = { origin, "content-type": "application/json" };
    const post = (route, body) => fetch(origin + route, { headers, method: "POST", body: JSON.stringify(body) });
    assert.equal((await post("/api/templates", template)).status, 401);
    const login = await post("/api/login", { token: config.env.JAI_ADMIN_TOKEN });
    headers.cookie = login.headers.get("set-cookie").split(";")[0];
    headers.origin = "https://unrelated.example";
    assert.equal((await post("/api/templates", template)).status, 403);
    headers.origin = origin;
    const create = await post("/api/templates", template);
    assert.equal(create.status, 201);
    const { id, revision } = await create.json();
    const path = "/api/templates/" + id;
    const update = await post(path, { ...template, revision, name: "New name" });
    assert.equal(update.status, 200);
    const next = await update.json();
    assert.equal((await post(path + "/remove", next)).status, 200);
    assert.equal((await post(path + "/remove", next)).status, 404);
    assert.equal((await post("/api/templates/web/remove", {})).status, 409);
});
