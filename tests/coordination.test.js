import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { FleetService } from "../src/fleet/service.js";
import { addMeasurement, FleetState, priceUsage, token } from "../src/fleet/state.js";

const scenarioId = "case-21436-eqeqeq-typeof-autofix";
function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-coordination-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({ env: { JAI_RUNTIME_ROOT: dir } });
    const fleet = new FleetService(config, new FleetState(config));
    const add = (name, settings = {}) => {
        const { id } = fleet.createNode({ name, template: "general", ...settings });
        const credential = token();
        fleet.pair(id, { code: fleet.nodeAction(id, "pairing", {}, "local", "remote").code, credential });
        const call = (action, data) => fleet.worker(id, credential, action, data);
        return { id, claim: options => call("poll", options), poll: (options = {}) => call("poll", options).job,
            finish: job => call("complete", { ...job, status: "verified" }),
            renew: job => call("renew", job), revoke: () => fleet.nodeAction(id, "revoke") };
    };
    return { fleet, add, config, submit: () => fleet.submit({ scenarioId }), jobs: () => fleet.store.data.jobs };
}

test("waiting fixtures start on connection, move after expiry and reject all stale messages", async t => {
    const { add, submit, jobs, fleet } = setup(t);
    const { id } = await submit();
    const first = add("Mac");
    const a = first.poll();
    assert.equal(a.id, id);
    const second = add("Nano");
    jobs()[0].leaseUntil = Date.now();
    assert.equal(first.poll(), undefined);
    const b = second.poll();
    assert.equal(b.id, id);
    assert.notEqual(a.claim, b.claim);
    assert.throws(() => first.finish(a), { status: 409 });
    assert.throws(() => first.renew(a), { status: 409 });
    second.finish(b);
    second.finish(b);
    const job = fleet.dashboard().jobs[0];
    assert.equal(job.status, "verified");
    assert.equal(job.interruptions[0].nodeId, first.id);
    assert.ok(!JSON.stringify(job).includes(a.claim));
});

test("polling balances equivalent workers, drains paused queues and honors pins", async t => {
    const { add, submit, jobs, fleet } = setup(t);
    const a = add("A"), b = add("B");
    const one = await submit(), two = await submit();
    assert.deepEqual(jobs().map(j => j.nodeId), [a.id, b.id]);
    fleet.nodeAction(a.id, "pause");
    const stolen = b.poll();
    assert.equal(stolen.id, one.id);
    assert.equal(b.poll(), undefined);
    fleet.nodeAction(a.id, "pause");
    await fleet.route(two.id, b.id);
    assert.equal(a.poll(), undefined);
    b.finish(stolen);
    assert.equal(b.poll().id, two.id);
    b.revoke();
    assert.equal(jobs()[1].status, "failed");
    assert.equal(a.poll(), undefined);
});

test("review, cancelled and explicitly assigned tickets cannot be stolen", async t => {
    const { add, submit, fleet, jobs } = setup(t);
    const a = add("A"), b = add("B");
    const first = await submit();
    await fleet.route(first.id, a.id);
    a.revoke();
    assert.equal(jobs()[0].routing.method, "review");
    assert.equal(b.poll(), undefined);
    const second = await submit();
    fleet.cancel(second.id);
    assert.equal(b.poll(), undefined);
});

test("expired runs stop after three attempts and clear progress between owners", async t => {
    const { add, submit, jobs } = setup(t);
    const a = add("Runner");
    await submit();
    for (let i = 0; i < 3; i++) {
        const claim = a.poll();
        assert.ok(claim);
        assert.equal(jobs()[0].progress, undefined);
        a.renew({ ...claim, progress: [{ stage: "patch", at: new Date().toISOString() }] });
        jobs()[0].leaseUntil = 1;
    }
    assert.equal(a.poll(), undefined);
    assert.equal(jobs()[0].status, "failed");
    assert.equal(jobs()[0].interruptions.length, 3);
});

test("node capabilities take precedence over template promises, names are unique", async t => {
    const { add, submit, fleet } = setup(t);
    const a = add("Build", { tools: ["node", "python"] });
    assert.throws(() => add("build"), { status: 409 });
    fleet.scenarios.find(s => s.id === scenarioId).tools.push("python");
    a.poll({ tools: ["node", "go"] });
    await submit();
    assert.equal(a.poll({ tools: ["node"] }), undefined);
    assert.deepEqual(fleet.dashboard().nodes[0].availableTools, ["node"]);
    assert.ok(a.poll({ tools: ["node", "python"] }));
});

test("expired live jobs keep the charge on the original account and block a second claim", async t => {
    const { add, fleet, jobs } = setup(t);
    const { id: accountId } = fleet.saveAccount({ name: "Team", agent: "openrouter", model: "test/model", key: token(), budget: 5 });
    const a = add("A", { agent: "openrouter", accountId }), b = add("B", { agent: "openrouter", accountId });
    a.poll({ live: true });
    b.poll({ live: true });
    for (const nodeId of [a.id, b.id]) await fleet.submit({ scenarioId, nodeId, liveSample: true });
    const first = a.poll({ live: true });
    jobs()[0].leaseUntil = 1;
    assert.equal(b.poll({ live: true }), undefined);
    assert.equal(jobs()[0].status, "failed");
    assert.equal(fleet.dashboard().accounts[0].unpriced, 1);
    fleet.recordCost(first.id, 0.05);
    assert.equal(b.poll({ live: true }).id, jobs()[1].id);
});

test("restart clears stale availability and isolates the standalone state file", t => {
    const { add, config } = setup(t);
    add("A");
    const reopened = new FleetState(config);
    assert.equal(reopened.view().nodes[0].online, false);
    const legacy = JSON.stringify({ nodes: [{}], jobs: [], providers: [], ledger: [] });
    fs.writeFileSync(reopened.file, legacy);
    const isolated = new FleetState(config);
    isolated.change(data => { data.sourceRepository = "team/repo"; });
    assert.equal(fs.readFileSync(reopened.file, "utf8"), legacy);
    assert.equal(new FleetState(config).data.sourceRepository, "team/repo");
});

test("partial provider costs never masquerade as complete bills or zero-token estimates", () => {
    const total = { inputTokens: 0, outputTokens: 0 };
    const rates = { input: 1, output: 2 };
    addMeasurement(total, 10, 5, 0.1);
    addMeasurement(total, 20, 10);
    addMeasurement(total, 10, 5, 0.2);
    assert.equal(priceUsage("openrouter", null, total).usd, null);
    assert.equal(priceUsage("openrouter", rates, total).usd, 0.00008);
    addMeasurement(total, undefined, undefined);
    addMeasurement(total, 1, 1, 0.1);
    assert.equal(priceUsage("openrouter", rates, total).usd, null);
    assert.equal(priceUsage("codex", rates, { measured: true }).usd, null);
});

test("re-enrolling the same volume cannot restore a revoked token", t => {
    const { fleet } = setup(t);
    const { id } = fleet.createNode({ name: "Container", template: "general" });
    const issue = () => fleet.nodeAction(id, "pairing", {}, "local", "remote").code;
    const old = token(), fresh = token();
    fleet.pair(id, { code: issue(), credential: old });
    fleet.nodeAction(id, "revoke");
    const code = issue();
    assert.throws(() => fleet.pair(id, { code, credential: old }), { status: 409 });
    fleet.pair(id, { code, credential: fresh });
    assert.throws(() => fleet.worker(id, old, "poll", {}), { status: 401 });
    assert.deepEqual(fleet.worker(id, fresh, "poll", {}), {});
    assert.ok(!("revokedCredentials" in fleet.dashboard().nodes[0]));
});

test("waiting tickets with conflicting profiles surface a review instead of silently waiting", async t => {
    const { add, submit, jobs } = setup(t);
    await submit();
    const a = add("Web", { template: "web" }), b = add("Mobile", { template: "mobile" });
    assert.equal(a.poll(), undefined);
    assert.equal(jobs()[0].routing.method, "review");
    a.revoke();
    assert.equal(b.poll(), undefined);
});

test("rotating a provider key affects future claims and preserves charges across nodes", async t => {
    const { add, fleet } = setup(t);
    const settings = { name: "Team", agent: "openrouter", model: "test/model", budget: 1 };
    const first = token(), second = token();
    const { id: accountId } = fleet.saveAccount({ ...settings, key: first });
    const create = name => add(name, { agent: "openrouter", accountId });
    const a = create("A"), b = create("B");
    const live = { live: true };
    for (const worker of [a, b]) {
        worker.poll(live);
        await fleet.submit({ scenarioId, nodeId: worker.id, liveSample: true });
    }
    const before = a.claim(live);
    assert.equal(before.account.key, first);
    fleet.saveAccount({ ...settings, key: second }, accountId);
    assert.equal(b.poll(live), undefined);
    a.finish({ ...before.job, usage: { usd: 0.125 } });
    const after = b.claim(live);
    assert.equal(after.account.key, second);
    b.finish({ ...after.job, usage: { usd: 0.875 } });
    const board = fleet.dashboard();
    assert.equal(board.accounts[0].spent, 1);
    assert.ok(board.nodes.every(n => n.blocker.includes("cap reached")));
    const visible = JSON.stringify(board) + fs.readFileSync(fleet.store.file, "utf8");
    for (const key of [first, second]) assert.ok(!visible.includes(key));
});
