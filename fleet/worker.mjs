// Standalone worker. The generated launcher prepends its private enrollment.
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const cfg = typeof enrollment === 'undefined' ? JSON.parse(process.env.FLEET_NODE) : enrollment;
const instance = randomUUID();
const endpoint = process.env.FLEET_ENDPOINT || cfg.url;
const bins = {
    python: 'python3',
    chromium: process.env.FLEET_CHROMIUM || 'chromium',
    codex: 'codex',
    xcode: 'xcodebuild'
};
const installed = cfg.tools.filter(
    (tool) =>
        tool === 'node' ||
        (tool === 'xcode' && process.platform !== 'darwin'
            ? false
            : spawnSync(bins[tool], [tool === 'xcode' ? '-version' : '--version'], { timeout: 10000, stdio: 'ignore' })
                  .status === 0)
);
const meta = { tools: installed, platform: process.platform + ' / ' + process.arch, version: process.version };
const api = async (route, body, key = cfg.key, timeout = 10000) => {
    const response = await fetch(endpoint + route, {
        method: 'POST',
        redirect: 'error',
        headers: {
            Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout)
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(Error(data.error ?? 'HTTP ' + response.status), { status: response.status });
    return data;
};

function command(bin, args, signal, { cwd, env = {}, input = '', timeout = 60000 } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, {
            cwd,
            signal,
            timeout,
            killSignal: 'SIGKILL',
            env: {
                PATH: process.env.PATH,
                HOME: cwd ?? os.tmpdir(),
                LANG: 'C.UTF-8',
                ...env
            },
            stdio: 'pipe'
        });
        let log = '';
        const append = (b) => {
            log = (log + b.toString()).slice(-24000);
        };
        child.stdout.on('data', append);
        child.stderr.on('data', append);
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.on('error', reject);
        child.on('close', (code) =>
            code === 0 ? resolve(log.trim()) : reject(Error(bin + ' · ' + code + ' · ' + log.slice(-420)))
        );
    });
}
async function execute(job, signal, cwd) {
    switch (job.kind) {
        case 'probe':
            return [
                os.hostname(),
                meta.platform,
                'Node ' + process.version,
                ...installed.slice(1),
                os.cpus().length + ' CPU',
                Math.round((os.totalmem() / 2 ** 30) * 10) / 10 + ' GiB RAM'
            ].join(' · ');
        case 'health': {
            const delay = monitorEventLoopDelay({ resolution: 20 });
            delay.enable();
            try {
                await sleep(12000, null, { signal });
                return [
                    meta.platform,
                    'Node ' + process.version,
                    'p95 · ' + (delay.percentile(95) / 1e6).toFixed(2) + ' ms',
                    'RSS · ' + (process.memoryUsage().rss / 2 ** 20).toFixed(1) + ' MiB'
                ].join(' · ');
            } finally {
                delay.disable();
            }
        }
        case 'python':
            return command(
                bins.python,
                [
                    '-I',
                    '-c',
                    'import sys,hashlib,json; s=sys.stdin.buffer.read(); print(json.dumps(dict(python=sys.version.split()[0], bytes=len(s), sha256=hashlib.sha256(s).hexdigest())))'
                ],
                signal,
                { input: job.prompt, cwd }
            );
        case 'browser': {
            const html =
                'data:text/html,' + encodeURIComponent('<title>Agent Fleet</title><p id="proof">browser-ok</p>');
            const output = await command(
                bins.chromium,
                [
                    '--headless',
                    '--disable-gpu',
                    '--disable-background-networking',
                    '--no-first-run',
                    '--user-data-dir=' + cwd + '/browser',
                    '--dump-dom',
                    html
                ],
                signal,
                { cwd }
            );
            if (!output.includes('<p id="proof">browser-ok</p>'))
                throw Error('Chromium did not render the test document');
            return 'Chromium · DOM OK';
        }
        case 'ios': {
            if (process.platform !== 'darwin') throw Error('macOS required');
            const project = process.env.FLEET_IOS_PROJECT,
                scheme = process.env.FLEET_IOS_SCHEME;
            if (!project || !scheme) return command('xcodebuild', ['-showsdks'], signal, { cwd });
            if (!path.isAbsolute(project) || !project.endsWith('.xcodeproj') || scheme.startsWith('-'))
                throw Error('Invalid local Xcode settings');
            return command(
                'xcodebuild',
                [
                    '-project',
                    project,
                    '-scheme',
                    scheme,
                    '-sdk',
                    'iphonesimulator',
                    '-derivedDataPath',
                    path.join(cwd, 'build'),
                    '-disableAutomaticPackageResolution',
                    'CODE_SIGNING_ALLOWED=NO',
                    'build'
                ],
                signal,
                { cwd, timeout: 480000 }
            );
        }
        case 'agent':
        case 'jira': {
            const answer = await api('/infer', {}, job.lease, 280000);
            return answer.provider + ' · ' + answer.model + '\n\n' + answer.text;
        }
        case 'codex': {
            const out = path.join(cwd, 'answer.txt');
            const config = [
                'model_provider="fleet"',
                'model_providers.fleet.name="Fleet"',
                'model_providers.fleet.base_url=' + JSON.stringify(endpoint + '/v1'),
                'model_providers.fleet.env_key="FLEET_LEASE"',
                'model_providers.fleet.wire_api="responses"',
                'model_providers.fleet.request_max_retries=0',
                'model_providers.fleet.stream_max_retries=0',
                'web_search="disabled"'
            ];
            await command(
                'codex',
                [
                    'exec',
                    '--skip-git-repo-check',
                    '--ephemeral',
                    '--ignore-user-config',
                    '-s',
                    'read-only',
                    ...config.flatMap((item) => ['-c', item]),
                    '-o',
                    out,
                    '-'
                ],
                signal,
                { cwd, timeout: 480000, input: job.prompt, env: { CODEX_HOME: cwd, FLEET_LEASE: job.lease } }
            );
            return fs.readFileSync(out, 'utf8').slice(0, 32000);
        }
        default:
            throw Error('Unknown task');
    }
}
async function handle(job) {
    const controller = new AbortController();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jai-'));
    const timer = setInterval(async () => {
        try {
            await api('/beat', { lease: job.lease });
        } catch (error) {
            if ([401, 403, 409].includes(error.status)) controller.abort();
        }
    }, 5000);
    const safe = (text) =>
        String(text).replaceAll(cfg.key, '[redacted]').replaceAll(job.lease, '[redacted]').slice(0, 32000);
    try {
        let body;
        try {
            body = { result: safe(await execute(job, controller.signal, cwd)) };
        } catch (error) {
            body = { error: safe(error.message), retry: !error.status && job.kind !== 'codex' && job.kind !== 'ios' };
        }
        if (!controller.signal.aborted) await api('/done', { lease: job.lease, ...body });
    } finally {
        clearInterval(timer);
        fs.rmSync(cwd, { recursive: true, force: true });
    }
}

// --version can succeed even when this host cannot create a browser sandbox.
if (installed.includes('chromium')) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jai-browser-'));
    try {
        await execute({ kind: 'browser' }, AbortSignal.timeout(20000), dir);
    } catch {
        installed.splice(installed.indexOf('chromium'), 1);
        console.error('Chromium unavailable: check the browser sandbox and FLEET_CHROMIUM');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
console.log('Agent Fleet · ' + meta.platform + ' · ' + installed.join(', '));
while (true) {
    try {
        const job = await api('/poll', { instance, meta });
        if (job.lease) await handle(job);
        else await sleep(2200);
    } catch (error) {
        console.error('Controller · ' + (error.status ?? 'offline'));
        if (error.status === 401) process.exit(1);
        await sleep(5000);
    }
}
