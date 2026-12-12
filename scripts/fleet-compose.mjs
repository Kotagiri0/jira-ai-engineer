// Run on a disposable Docker host with ports 7480/7481 and jai-fleet-workers free.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const extended = process.argv.includes('--dev');
const password = randomBytes(24).toString('hex');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-compose-'));
const workerFile = path.join(dir, 'compose.yaml');
const project = 'fleet-check-' + randomBytes(6).toString('hex');
function compose(file, ...args) {
    execFileSync('docker', ['compose', '-p', project + (file === workerFile ? '-worker' : ''), '-f', file, ...args], {
        stdio: 'inherit',
        env: { ...process.env, FLEET_ADMIN_PASSWORD: password, FLEET_PUBLIC_URL: '' }
    });
}
const controller = (...args) => compose('compose.fleet.yaml', ...args);
const api = 'http://127.0.0.1:7480/api/';
async function call(route, body) {
    const headers = {
        connection: 'close',
        authorization: 'Basic ' + Buffer.from('admin:' + password).toString('base64'),
        'x-fleet': '1',
        'content-type': 'application/json'
    };
    const r = await fetch(api + route, {
        headers,
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) throw Error(route + ' HTTP ' + r.status);
    return r.json();
}
async function ready(id) {
    for (let i = 0; i < 50; i++) {
        const state = await call('state').catch(() => null);
        if (state && !id) return;
        const job = state?.jobs.find((j) => j.id === id);
        if (job?.state === 'failed') throw Error('Worker failed');
        if (job?.state === 'done') {
            if (job.kind === 'probe') assert.match(job.result, /linux .*Node v24/);
            console.log(job.id, job.result);
            return job.result;
        }
        await wait(1000);
    }
    throw Error('Timed out waiting for ' + (id || 'controller'));
}

let started = false;
try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    assert.equal(
        execFileSync('docker', ['network', 'ls', '--filter', 'name=^jai-fleet-workers$', '-q'], {
            encoding: 'utf8'
        }).trim(),
        '',
        'Use a Docker host without an existing fleet network'
    );
    controller('config', '-q');
    started = true;
    controller('up', '-d', '--build');
    await ready();
    assert.equal((await fetch(api + 'state')).status, 401);
    for (const preset of extended ? ['web', 'base', 'dev'] : ['web', 'dev', 'base']) {
        const { content } = await call('nodes', { name: 'CI ' + preset, preset });
        fs.writeFileSync(workerFile, content, { mode: 0o600 });
        compose(workerFile, 'config', '-q');
    }
    compose(workerFile, 'up', '-d', '--build');
    const { id } = await call('jobs', { kind: 'probe' });
    const result = await ready(id);
    if (extended) {
        assert.match(result, /python/);
        assert.match(result, /codex/);
        const prompt = 'Agent Fleet';
        const hashJob = await call('jobs', { kind: 'python', prompt });
        assert.equal(JSON.parse(await ready(hashJob.id)).sha256, createHash('sha256').update(prompt).digest('hex'));
        if (result.includes('chromium')) {
            const browserJob = await call('jobs', { kind: 'browser' });
            assert.equal(await ready(browserJob.id), 'Chromium · DOM OK');
        } else {
            console.log('Chromium unavailable in this container, DOM check skipped');
        }
    }
    controller('restart');
    await ready(id);
    await ready((await call('jobs', { kind: 'probe' })).id);
} finally {
    try {
        if (fs.existsSync(workerFile)) compose(workerFile, 'down', '--rmi', 'local');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        if (started) controller('down', '-v', '--rmi', 'local');
    }
}
