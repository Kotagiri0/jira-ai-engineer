import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { Fleet } from '../fleet/state.mjs';
import { Gateway } from '../fleet/gateway.mjs';
import { generate, baseURL } from '../fleet/launch.mjs';
import { createFleet } from '../fleet/server.mjs';

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let clock = 100;
    const f = new Fleet(dir, { now: () => clock, ttl: 100 });
    const add = (name, preset = 'native') => f.enroll({ name, preset }).node;
    const poll = (n, tools = ['node']) =>
        f.poll(n, { instance: n.id, meta: { platform: 'linux', version: '24', tools } });
    return {
        f,
        add,
        poll,
        dir,
        tick: (n) => {
            clock += n;
        }
    };
}
function route(g, name, provider = 'openai', budget = 1) {
    g.add({ name, provider, model: 'fake', key: 'test-secret-' + name, budget, input: 1, output: 2 });
}
const answer = () =>
    Response.json({ usage: { prompt_tokens: 120, completion_tokens: 10 }, choices: [{ message: { content: 'ok' } }] });

test('lease expires, a second worker takes over and stale results never win', (t) => {
    const { f, add, poll, tick } = fixture(t);
    const a = add('Worker A'),
        b = add('Worker B');
    f.enqueue({ kind: 'probe' });
    const one = poll(a);
    tick(80);
    assert.deepEqual(poll(b), {});
    tick(30);
    const two = poll(b);
    assert.equal(two.id, one.id);
    assert.notEqual(one.lease, two.lease);
    assert.throws(() => f.finish(a, { lease: one.lease, result: 'late' }), { status: 409 });
    assert.throws(() => f.finish(a, { lease: two.lease, result: 'wrong node' }), { status: 403 });
    f.finish(b, { lease: two.lease, result: 'accepted' });
    assert.equal(f.view().jobs[0].result, 'accepted');
    assert.deepEqual(
        f.view().jobs[0].history.map((h) => h.name),
        ['Worker A', 'Worker B']
    );
    assert.ok(!JSON.stringify(f.view()).includes(two.lease));
});

test('dispatch respects installed tools, queue order, pause and retry limits', (t) => {
    const { f, add, poll } = fixture(t);
    const a = add('Node A', 'web'),
        b = add('Node B', 'web');
    f.enqueue({ kind: 'python', attempts: 2 });
    const second = f.enqueue({ kind: 'probe' });
    const probe = poll(a);
    assert.equal(probe.id, second);
    f.manage(a.id, 'pause');
    f.finish(a, { lease: probe.lease, result: 'done' });
    assert.deepEqual(poll(a, ['node', 'python']), {});
    assert.deepEqual(poll(b), {});
    for (let i = 0; i < 2; i++) {
        const j = poll(b, ['node', 'python']);
        f.finish(b, { lease: j.lease, error: 'failed', retry: true });
    }
    assert.equal(f.db.jobs[1].state, 'failed');
    assert.throws(() => f.addPreset({ name: 'invalid', tools: ['xcode'], runtime: 'docker' }));
    assert.throws(() => f.enqueue({ kind: 'ios', preset: 'base' }));
    assert.throws(() => f.enqueue({ kind: 'jira', prompt: 'rm -rf /etc/data' }));
});

test('revocation and restart invalidate old tokens without losing work', (t) => {
    const { f, poll, dir } = fixture(t);
    const a = f.enroll({ name: 'Native', preset: 'native' });
    const key = f.manage(a.node.id, 'rotate').key;
    assert.throws(() => f.authenticate(a.key), { status: 401 });
    f.enqueue({ kind: 'probe' });
    const j = poll(f.authenticate(key));
    const rebooted = new Fleet(dir);
    assert.throws(() => rebooted.current(j.lease));
    assert.equal(rebooted.db.jobs[0].state, 'queued');
    rebooted.manage(a.node.id, 'revoke');
    assert.throws(() => rebooted.authenticate(key));
    assert.ok(!fs.readFileSync(rebooted.file, 'utf8').includes(key));
});

test('one node file contains only its own token and the selected preset', (t) => {
    const { f } = fixture(t);
    const a = f.enroll({ name: 'Full', preset: 'dev' }),
        b = f.enroll({ name: 'Plain', preset: 'base' });
    const read = (n) => JSON.parse(generate(n, 'https://fleet.example').content).services.worker;
    const full = read(a),
        plain = read(b);
    assert.match(full.build.dockerfile_inline, /python3.*chromium/);
    assert.match(full.build.dockerfile_inline, /@openai\/codex/);
    assert.ok(!full.build.dockerfile_inline.includes(a.key));
    assert.ok(!JSON.stringify(plain).includes(a.key));
    assert.doesNotMatch(plain.build.dockerfile_inline, /apt-get install .*python3/);
    assert.equal(JSON.parse(plain.environment.FLEET_NODE).key, b.key);
    assert.throws(() => baseURL('http://external.example'));
    assert.throws(() => baseURL('https://user:pass@fleet.example'));
});

test('provider 402 uses second key, records usage, replaying the same call is free', async (t) => {
    const { f, add, poll } = fixture(t);
    const calls = [];
    const g = new Gateway(f, async (url, o) => {
        calls.push(url);
        return calls.length === 1 ? new Response('', { status: 402 }) : answer();
    });
    route(g, 'First');
    route(g, 'Second', 'openrouter');
    f.enqueue({ kind: 'agent', prompt: 'hello' });
    const j = poll(add('Node'));
    for (let i = 0; i < 2; i++) assert.equal((await g.infer(j.lease)).text, 'ok');
    assert.deepEqual(calls, [
        'https://api.openai.com/v1/chat/completions',
        'https://openrouter.ai/api/v1/chat/completions'
    ]);
    assert.equal(f.db.providers[1].used, 140);
    assert.equal(f.db.providers[0].used, 0);
    assert.equal(f.db.ledger[1].http, 402);
    assert.ok(!JSON.stringify(f.view()).includes('test-secret'));
    assert.equal(fs.statSync(g.file(f.db.providers[0].id)).mode & 0o777, 0o600);
});

test('concurrent requests cannot reuse a reserved budget and unknown usage requires reconciliation', async (t) => {
    const { f, add, poll } = fixture(t);
    let release;
    const g = new Gateway(
        f,
        () =>
            new Promise((resolve) => {
                release = resolve;
            })
    );
    route(g, 'One', 'openai', 0.006);
    f.enqueue({ kind: 'agent', prompt: 'hello' });
    f.enqueue({ kind: 'agent', prompt: 'world' });
    const a = poll(add('A')),
        b = poll(add('B'));
    const req = g.infer(a.lease);
    await assert.rejects(g.infer(b.lease), { status: 503 });
    release(Response.json({ choices: [{ message: { content: 'ok' } }] }));
    await req;
    const row = f.db.ledger[0];
    assert.equal(row.status, 'unknown');
    assert.ok(f.db.providers[0].held > 0);
    g.reconcile({ id: row.id, amount: 0.001 });
    assert.equal(f.db.providers[0].used, 1000);
    assert.equal(f.db.providers[0].held, 0);
    assert.throws(() => g.reconcile({ id: row.id, amount: 0.001 }));
});

test('Codex uses a scoped Responses route with usage in streamed events', async (t) => {
    const { f, add, poll } = fixture(t);
    const g = new Gateway(f, async (url, options) => {
        assert.ok(url.endsWith('/responses'));
        const body = JSON.parse(options.body);
        assert.equal(body.model, 'fake');
        assert.equal(body.store, false);
        const event = { type: 'response.completed', response: { usage: { input_tokens: 52, output_tokens: 8 } } };
        return new Response('event: response.completed\ndata: ' + JSON.stringify(event) + '\n\n');
    });
    route(g, 'Codex');
    f.enqueue({ kind: 'codex', prompt: 'Review' });
    const j = poll(add('Code', 'dev'), ['node', 'codex']);
    const result = await g.infer(j.lease, { model: 'ignored', stream: true, input: 'example' });
    assert.match(result.stream, /response.completed/);
    assert.equal(f.db.providers[0].used, 68);
    f.cancel(j.id);
    await assert.rejects(g.infer(j.lease, { stream: true, input: 'example' }), { status: 409 });
});

test('admin and worker servers are separate and do not accept cross-origin requests', async (t) => {
    const { dir } = fixture(t);
    const { admin, worker } = createFleet({ dir });
    for (const s of [admin, worker]) {
        s.listen(0, '127.0.0.1');
        await once(s, 'listening');
        t.after(() => {
            s.close();
            s.closeAllConnections();
        });
    }
    const root = (s) => 'http://127.0.0.1:' + s.address().port;
    assert.equal((await fetch(root(worker) + '/api/state')).status, 404);
    assert.equal((await fetch(root(admin) + '/api/state')).status, 403);
    const headers = { 'X-Fleet': '1', 'Content-Type': 'application/json' };
    assert.equal(
        (await fetch(root(admin) + '/api/state', { headers: { ...headers, origin: 'https://other.invalid' } })).status,
        403
    );
    assert.equal((await fetch(root(admin) + '/api/state', { headers })).status, 200);
    assert.equal((await fetch(root(worker) + '/poll', { method: 'POST', headers, body: '{}' })).status, 401);
});

test('a replacement worker waits for the paid response and the old lease cannot collect it', async (t) => {
    const { f, add, poll, tick } = fixture(t);
    const a = add('Mac'),
        b = add('NanoPi');
    let release,
        calls = 0;
    const g = new Gateway(f, async () => {
        calls++;
        return new Promise((resolve) => {
            release = resolve;
        });
    });
    route(g, 'One');
    f.enqueue({ kind: 'agent', prompt: 'hello' });
    const first = poll(a);
    const stale = assert.rejects(g.infer(first.lease), { status: 409 });
    tick(101);
    const second = poll(b);
    const response = g.infer(second.lease);
    release(answer());
    await stale;
    assert.equal((await response).text, 'ok');
    assert.equal(calls, 1);
    assert.equal(f.db.ledger.length, 1);
    assert.equal(f.db.providers[0].used, 140);
    assert.equal(f.db.providers[0].held, 0);
});

test('routing honors key priority, budget, pause and deletion without erasing charges', async (t) => {
    const { f, add, poll } = fixture(t);
    const keys = [];
    const g = new Gateway(f, async (url, o) => {
        keys.push(o.headers.Authorization);
        return answer();
    });
    route(g, 'Alpha');
    route(g, 'Beta');
    const [a, b] = f.db.providers;
    const node = add('Worker');
    async function run() {
        f.enqueue({ kind: 'jira', prompt: 'Check the UI' });
        const { lease } = poll(node);
        const result = await g.infer(lease);
        f.finish(node, { lease, result: result.text });
    }
    await run();
    g.update({ id: b.id, action: 'first' });
    await run();
    g.update({ id: b.id, action: 'limit', budget: 0.00014 });
    await run();
    g.update({ id: b.id, action: 'limit', budget: 1 });
    g.update({ id: b.id, action: 'toggle' });
    await run();
    g.update({ id: b.id, action: 'toggle' });
    g.update({ id: a.id, action: 'remove' });
    await run();
    assert.deepEqual(
        keys,
        ['Alpha', 'Beta', 'Alpha', 'Alpha', 'Beta'].map((k) => 'Bearer test-secret-' + k)
    );
    assert.equal(fs.existsSync(g.file(a.id)), false);
    assert.equal(a.used, 420);
    assert.equal(b.used, 280);
    assert.equal(
        f.db.ledger.reduce((sum, row) => sum + row.cost, 0),
        700
    );
});

test('ambiguous errors keep their reserve across restart while a second route succeeds', async (t) => {
    const { f, add, poll, dir } = fixture(t);
    let calls = 0;
    const g = new Gateway(f, async () => {
        calls++;
        if (calls === 1) return new Response('', { status: 408 });
        if (calls === 2) return Response.json({ error: { code: 503 } });
        if (calls === 3) throw new Error('connection lost');
        return answer();
    });
    for (const name of ['Timeout', 'Unavailable', 'Network', 'Final']) route(g, name);
    f.enqueue({ kind: 'agent', prompt: 'hello' });
    const { lease } = poll(add('Runner'));
    assert.equal((await g.infer(lease)).provider, 'Final');
    const restarted = new Fleet(dir),
        gateway = new Gateway(restarted);
    const [last, ...unknown] = restarted.db.ledger;
    assert.equal(last.cost, 140);
    assert.equal(unknown.length, 3);
    for (const row of unknown) {
        const p = restarted.db.providers.find((p) => p.id === row.provider);
        assert.equal(row.status, 'unknown');
        assert.equal(p.held, row.estimate);
        assert.throws(() => gateway.update({ id: p.id, action: 'remove' }));
        gateway.reconcile({ id: row.id, amount: 0 });
        assert.equal(p.held, 0);
        assert.equal(p.used, 0);
    }
});

test('generated worker handles provider failover through HTTP without receiving provider keys', async (t) => {
    const { dir } = fixture(t);
    const calls = [];
    const upstream = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        calls.push({ auth: req.headers.authorization, prompt: JSON.parse(body).messages.at(-1).content });
        if (calls.length === 1) {
            res.writeHead(402);
            res.end();
            return;
        }
        res.end(await answer().text());
    });
    const listen = async (s) => {
        s.listen(0, '127.0.0.1');
        await once(s, 'listening');
        t.after(() => {
            s.close();
            s.closeAllConnections();
        });
        return 'http://127.0.0.1:' + s.address().port;
    };
    const url = await listen(upstream);
    const { worker, admin, fleet } = createFleet({ dir, request: (_, options) => fetch(url, options) });
    const endpoint = await listen(worker),
        dashboard = await listen(admin);
    async function api(route, body) {
        const r = await fetch(dashboard + '/api/' + route, {
            method: body ? 'POST' : 'GET',
            headers: { 'X-Fleet': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        assert.equal(r.status, 200);
        return r.json();
    }
    for (const name of ['First', 'Backup']) {
        await api('providers', {
            name,
            provider: 'openai',
            model: 'fake',
            key: 'test-secret-' + name,
            budget: 1,
            input: 1,
            output: 2
        });
    }
    const preset = await api('presets', { name: 'QA', runtime: 'native', tools: ['chromium'] });
    const file = await api('nodes', { name: 'Native', preset: preset.id, url: endpoint });
    assert.ok(!file.content.includes('test-secret'));
    await api('jobs', { kind: 'agent', prompt: 'hello' });
    const child = spawn(process.execPath, ['--input-type=module', '-'], {
        // Node answers --version but cannot render a DOM.
        env: { PATH: process.env.PATH, FLEET_CHROMIUM: process.execPath },
        stdio: ['pipe', 'ignore', 'ignore']
    });
    t.after(() => child.kill());
    child.stdin.end(file.content);
    for (let i = 0; i < 100 && fleet.db.jobs[0].state !== 'done'; i++) await wait(100);
    const state = await api('state');
    assert.deepEqual(state.nodes[0].meta.tools, ['node']);
    assert.equal(state.jobs[0].result, 'Backup · fake\n\nok');
    assert.deepEqual(
        calls,
        ['First', 'Backup'].map((name) => ({ auth: 'Bearer test-secret-' + name, prompt: 'hello' }))
    );
    assert.deepEqual(
        state.ledger.map((l) => [l.status, l.cost]),
        [
            ['metered', 140],
            ['rejected', 0]
        ]
    );
    assert.ok(!JSON.stringify(state).includes('test-secret'));
});
