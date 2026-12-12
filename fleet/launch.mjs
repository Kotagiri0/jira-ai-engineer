import fs from 'node:fs';
import { check } from './state.mjs';

const worker = fs.readFileSync(new URL('./worker.mjs', import.meta.url), 'utf8');

export function baseURL(url) {
    let u;
    try {
        u = new URL(url);
    } catch {
        check(false, 'Некорректный адрес контроллера');
    }
    check(
        !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            u.pathname === '/' &&
            (u.protocol === 'https:' ||
                (u.protocol === 'http:' &&
                    ['127.0.0.1', 'localhost', 'host.docker.internal', 'fleet-controller', '[::1]'].includes(
                        u.hostname
                    ))),
        'Для удалённых нод нужен HTTPS без пути, пароля и параметров'
    );
    return u.origin;
}
export function generate({ node, key }, url) {
    const cfg = { key, url: baseURL(url), tools: node.spec.tools };
    if (node.spec.runtime === 'native') {
        return {
            name: 'node-' + node.id.slice(0, 8) + '.mjs',
            content: 'const enrollment=' + JSON.stringify(cfg) + ';\n' + worker
        };
    }
    const packages = ['ca-certificates', 'git', 'tini'];
    if (cfg.tools.includes('python')) packages.push('python3', 'python3-venv', 'python3-pip');
    if (cfg.tools.includes('chromium')) packages.push('chromium', 'fonts-liberation');
    const dockerfile = [
        'FROM node:24-bookworm-slim',
        'RUN apt-get update && apt-get install -y --no-install-recommends ' +
            packages.join(' ') +
            ' && rm -rf /var/lib/apt/lists/*',
        ...(cfg.tools.includes('codex') ? ['RUN npm install -g @openai/codex@0.169.0'] : []),
        'WORKDIR /app',
        'RUN echo ' + Buffer.from(worker).toString('base64') + ' | base64 -d > /app/worker.mjs',
        'USER node',
        'ENTRYPOINT ["/usr/bin/tini","--","node","/app/worker.mjs"]'
    ].join('\n');
    const compose = {
        name: 'jai-' + node.id.slice(0, 8),
        services: {
            worker: {
                build: { context: '.', dockerfile_inline: dockerfile },
                environment: { FLEET_NODE: JSON.stringify(cfg) },
                restart: 'unless-stopped',
                read_only: true,
                cap_drop: ['ALL'],
                security_opt: ['no-new-privileges:true'],
                tmpfs: ['/tmp:rw,nosuid,nodev,size=768m,mode=1777'],
                pids_limit: 256,
                mem_limit: '2g',
                cpus: 2,
                shm_size: '256m',
                extra_hosts: ['host.docker.internal:host-gateway']
            }
        }
    };
    if (new URL(cfg.url).hostname === 'fleet-controller') {
        compose.networks = { default: { name: 'jai-fleet-workers', external: true } };
    }
    return { name: 'compose-' + node.id.slice(0, 8) + '.yaml', content: JSON.stringify(compose, null, 2) + '\n' };
}
