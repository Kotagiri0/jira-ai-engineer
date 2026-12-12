import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Fleet, check, digest } from './state.mjs';
import { Gateway } from './gateway.mjs';
import { generate, baseURL } from './launch.mjs';

const pages = {
    '/icon.svg': ['icon.svg', 'image/svg+xml'],
    '/': ['index.html', 'text/html'],
    '/style.css': ['style.css', 'text/css'],
    '/app.js': ['app.js', 'text/javascript']
};
function send(res, code, object, type = 'application/json') {
    res.writeHead(code, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
        'Referrer-Policy': 'no-referrer'
    });
    res.end(type === 'application/json' ? JSON.stringify(object) : object);
}
async function body(req, limit) {
    check(req.headers['content-type']?.split(';')[0] === 'application/json', 'JSON required', 415);
    let len = 0,
        buf = [];
    for await (const b of req) {
        len += b.length;
        check(len <= limit, 'Request too large', 413);
        buf.push(b);
    }
    let data;
    try {
        data = JSON.parse(Buffer.concat(buf).toString());
    } catch {
        check(false, 'Invalid JSON');
    }
    check(data && typeof data === 'object' && !Array.isArray(data), 'Expected object');
    return data;
}
function server(fn) {
    return http.createServer({ requestTimeout: 30000, headersTimeout: 12000 }, async (req, res) => {
        try {
            await fn(req, res);
        } catch (e) {
            if (res.headersSent) return res.end();
            const denied = e.code === 'TICKET_BLOCKED';
            send(res, e.status ?? (denied ? 403 : 500), {
                error: e.status || denied ? e.message : 'Ошибка контроллера'
            });
        }
    });
}

export function createFleet({ dir, ttl, now, request, publicURL, password = '', workerPort = 7481, dockerURL } = {}) {
    const fleet = new Fleet(dir ?? fileURLToPath(new URL('../var/fleet', import.meta.url)), { ttl, now });
    const gateway = new Gateway(fleet, request);
    const urls = publicURL
        ? { native: baseURL(publicURL), docker: baseURL(publicURL) }
        : {
              native: 'http://127.0.0.1:' + workerPort,
              docker: dockerURL ? baseURL(dockerURL) : 'http://host.docker.internal:' + workerPort
          };
    const admin = server(async (req, res) => {
        check(/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? ''), 'Invalid host', 403);
        if (password) {
            const expected = 'Basic ' + Buffer.from('admin:' + password).toString('base64');
            if (!timingSafeEqual(Buffer.from(digest(req.headers.authorization ?? '')), Buffer.from(digest(expected)))) {
                res.setHeader('WWW-Authenticate', 'Basic realm="Agent Fleet"');
                return send(res, 401, { error: 'Войдите как admin' });
            }
        }
        check(!req.headers.origin || req.headers.origin === 'http://' + req.headers.host, 'Invalid origin', 403);
        const route = req.url;
        if (req.method === 'GET' && Object.hasOwn(pages, route)) {
            const [file, type] = pages[route];
            return send(res, 200, fs.readFileSync(new URL('./public/' + file, import.meta.url)), type);
        }
        check(req.headers['x-fleet'] === '1', 'Missing dashboard header', 403);
        if (req.method === 'GET' && route === '/api/state') return send(res, 200, { ...fleet.view(), urls });
        check(req.method === 'POST', 'Unknown route', 404);
        const b = await body(req, 60000);
        let data = { ok: true };
        switch (route) {
            case '/api/presets':
                data = fleet.addPreset(b);
                break;
            case '/api/nodes': {
                const spec = fleet.db.presets.find((x) => x.id === b.preset);
                check(spec, 'Неизвестный пресет');
                const url = baseURL(b.url || urls[spec.runtime]);
                data = generate(fleet.enroll(b), url);
                break;
            }
            case '/api/manage': {
                const url = b.url ? baseURL(b.url) : null;
                const enrollment = fleet.manage(b.id, b.action);
                if (enrollment) data = generate(enrollment, url ?? urls[enrollment.node.spec.runtime]);
                break;
            }
            case '/api/jobs':
                data = { id: fleet.enqueue(b) };
                break;
            case '/api/cancel':
                fleet.cancel(b.id);
                break;
            case '/api/providers':
                gateway.add(b);
                break;
            case '/api/route':
                gateway.update(b);
                break;
            case '/api/reconcile':
                gateway.reconcile(b);
                break;
            default:
                check(false, 'Unknown route', 404);
        }
        send(res, 200, data);
    });
    const worker = server(async (req, res) => {
        check(req.method === 'POST', 'Unknown route', 404);
        const key = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
        check(key, 'Authentication required', 401);
        const chat = req.url === '/infer',
            codex = req.url === '/v1/responses';
        if (chat || codex) {
            const j = fleet.current(key);
            check(codex ? j.kind === 'codex' : ['jira', 'agent'].includes(j.kind), 'Неверный тип задания', 403);
            const result = await gateway.infer(key, await body(req, codex ? 300000 : 2048));
            return codex ? send(res, 200, result.stream, 'text/event-stream') : send(res, 200, result);
        }
        const b = await body(req, 180000);
        const n = fleet.authenticate(key);
        if (req.url === '/poll') return send(res, 200, fleet.poll(n, b));
        if (req.url === '/beat') fleet.beat(n, b.lease);
        else if (req.url === '/done') fleet.finish(n, b);
        else check(false, 'Unknown route', 404);
        send(res, 200, { ok: true });
    });
    return { fleet, gateway, admin, worker };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    process.umask(0o077);
    const env = process.env,
        adminPort = Number(env.FLEET_PORT || 7480),
        workerPort = Number(env.FLEET_WORKER_PORT || 7481);
    const host = env.FLEET_ADMIN_HOST || '127.0.0.1';
    check(
        host === '127.0.0.1' || env.FLEET_ADMIN_PASSWORD?.length >= 16,
        'Для Docker задайте FLEET_ADMIN_PASSWORD от 16 символов'
    );
    const { fleet, admin, worker } = createFleet({
        dir: env.FLEET_DIR && path.resolve(env.FLEET_DIR),
        publicURL: env.FLEET_PUBLIC_URL,
        password: env.FLEET_ADMIN_PASSWORD,
        workerPort,
        dockerURL: env.FLEET_DOCKER_URL
    });
    admin.listen(adminPort, host, () => console.log('Agent Fleet · http://127.0.0.1:' + adminPort));
    worker.listen(workerPort, env.FLEET_WORKER_HOST || '127.0.0.1', () => console.log('Node API · ' + workerPort));
    setInterval(() => fleet.sweep(), 2000).unref();
}
