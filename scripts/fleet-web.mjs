import { chromium } from 'playwright';
import os from 'node:os';
import path from 'node:path';
import { createFleet } from '../fleet/server.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-web-'));
const calls = [];
const request = async (url, opt) => {
    calls.push([url, opt.headers.Authorization]);
    if (calls.length === 1) return new Response('', { status: 402 });
    return Response.json({
        choices: [{ message: { content: 'Ответ №' + calls.length } }],
        usage: calls.length === 2 ? { prompt_tokens: 120, completion_tokens: 10 } : null
    });
};
const { admin, worker, fleet } = createFleet({ dir, workerPort: 17981, request });
let browser, child, p;
const errors = [];
try {
    for (const [s, port] of [
        [admin, 0],
        [worker, 17981]
    ]) {
        s.listen(port, '127.0.0.1');
        await once(s, 'listening');
    }
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    p = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    p.setDefaultTimeout(20000);
    p.on('pageerror', (err) => errors.push(err.message));
    p.on('console', (e) => {
        if (e.type() === 'error') errors.push(e.location().url + ' ' + e.text());
    });
    const l = (s) => p.locator(s).first(),
        click = async (s) => l(s).click(),
        act = (a) => click('[data-act="' + a + '"]'),
        nav = (a) => click('nav a[href="#' + a + '"]'),
        field = (k) => l('#form [name="' + k + '"]'),
        submit = () => click('button[type=submit]'),
        fill = async (o) => {
            for (const [k, v] of Object.entries(o)) await field(k).fill(v);
        };
    await p.goto('http://127.0.0.1:' + admin.address().port);
    await nav('presets');
    await act('preset');
    await field('name').fill('Рабочая среда');
    await field('runtime').selectOption('native');
    await submit();
    await p.getByText('Рабочая среда', { exact: true }).waitFor();
    await nav('nodes');
    await act('node');
    await field('name').fill('QA runner');
    await field('preset').selectOption('native');
    assert.equal(await field('url').inputValue(), 'http://127.0.0.1:17981');
    const dl = p.waitForEvent('download');
    await submit();
    const file = await dl;
    child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end(fs.readFileSync(await file.path()));
    await click('#close');
    await p.getByText('Свободна').waitFor();
    await act('info');
    await act('pause');
    await p.getByText('Пауза').waitFor();
    await act('info');
    await act('resume');
    await p.getByText('Свободна').waitFor();
    await nav('providers');
    for (const [name, provider] of [
        ['Alpha', 'openai'],
        ['Beta', 'openrouter']
    ]) {
        await act('provider');
        await field('provider').selectOption(provider);
        await fill({ name, model: 'fake', key: 'test-key-' + name, input: '1', output: '2', budget: '1' });
        await submit();
        await p.getByText(name, { exact: true }).waitFor();
    }
    await nav('jobs');
    await act('job');
    await field('kind').selectOption('agent');
    await fill({ prompt: 'test', attempts: '2' });
    await submit();
    await act('task');
    await p.getByText(/Ответ №2/).waitFor();
    await click('#modal [data-act=job]');
    assert.equal(await field('attempts').inputValue(), '2');
    await submit();
    await nav('costs');
    await act('reconcile');
    await fill({ amount: '0.012345' });
    await submit();
    await p.getByText('$0.012485', { exact: true }).waitFor();
    assert.deepEqual(
        calls.map((x) => x[1]),
        ['Bearer test-key-Alpha', 'Bearer test-key-Beta', 'Bearer test-key-Beta']
    );
    assert.deepEqual(
        fleet.db.ledger.map((l) => l.status),
        ['manual', 'metered', 'rejected']
    );
    assert.equal(fleet.db.providers[1].held, 0);
    for (const width of [1366, 390, 320]) {
        await p.setViewportSize({ width, height: 900 });
        for (const a of ['home', 'jobs', 'presets', 'providers', 'costs', 'nodes']) {
            await nav(a);
            await l('nav a.selected[href="#' + a + '"]').waitFor();
            assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + ' ' + a);
        }
    }
    assert.deepEqual(errors, []);
    console.log('Dashboard, generated worker, API failover and reconciliation passed');
} finally {
    child?.kill();
    await browser?.close();
    for (const s of [admin, worker]) {
        s.close();
        s.closeAllConnections();
    }
    fs.rmSync(dir, { recursive: true, force: true });
}
