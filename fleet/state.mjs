import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { atomicWriteJson } from '../src/util/fsx.js';
import { assertTicketAllowed } from '../src/policy/guard.js';

export const token = () => randomBytes(32).toString('hex');
export const digest = (s) => createHash('sha256').update(s).digest('hex');
export function check(condition, message, status = 400) {
    if (!condition) throw Object.assign(new Error(message), { status });
}
export const tools = ['node', 'python', 'chromium', 'codex', 'xcode'];
export const kinds = {
    probe: 'node',
    health: 'node',
    python: 'python',
    browser: 'chromium',
    ios: 'xcode',
    agent: 'node',
    jira: 'node',
    codex: 'codex'
};
export const basePresets = [
    { id: 'base', name: 'Node.js', runtime: 'docker', tools: ['node'] },
    { id: 'web', name: 'Web QA', runtime: 'docker', tools: ['node', 'python', 'chromium'] },
    { id: 'dev', name: 'Code Lab', runtime: 'docker', tools: ['node', 'python', 'codex', 'chromium'] },
    { id: 'ios', name: 'iOS · Mac', runtime: 'native', tools: ['node', 'xcode'] },
    { id: 'native', name: 'Native', runtime: 'native', tools: ['node'] }
];
export function label(value) {
    check(typeof value === 'string' && /^[\p{L}\d][\p{L}\d ._·-]{0,47}$/u.test(value.trim()), 'Проверьте название');
    return value.trim();
}
export function preset({ name, runtime, tools: requested }) {
    check(
        ['docker', 'native'].includes(runtime) && Array.isArray(requested) && requested.every((t) => tools.includes(t)),
        'Неизвестный тип среды'
    );
    check(runtime === 'native' || !requested.includes('xcode'), 'Xcode требует macOS');
    return { name: label(name), runtime, id: randomUUID(), tools: [...new Set(['node', ...requested])] };
}

export class Fleet {
    constructor(dir, { now = Date.now, ttl = 25000 } = {}) {
        this.now = now;
        this.ttl = ttl;
        this.dir = dir;
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.file = path.join(dir, 'state.json');
        this.db = fs.existsSync(this.file)
            ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
            : { nodes: [], jobs: [], presets: structuredClone(basePresets), providers: [], ledger: [], events: [] };
        for (const n of this.db.nodes) n.seen = null;
        for (const row of this.db.ledger) if (row.status === 'pending') row.status = 'unknown';
        for (const j of this.db.jobs) if (j.state === 'running') this.retry(j, 'Перезапуск контроллера');
        this.save();
    }
    save() {
        atomicWriteJson(this.file, this.db);
    }
    event(text) {
        this.db.events.unshift({ time: this.now(), text });
        this.db.events.length = Math.min(100, this.db.events.length);
    }
    addPreset(body) {
        const p = preset(body);
        check(!this.db.presets.some((x) => x.name === p.name), 'Такой пресет уже есть');
        this.db.presets.push(p);
        this.save();
        return p;
    }
    enroll({ name, preset: id }) {
        const spec = this.db.presets.find((p) => p.id === id);
        check(spec, 'Пресет не найден');
        const key = token();
        const n = {
            id: randomUUID(),
            name: label(name),
            spec,
            hash: digest(key),
            seen: null,
            paused: false,
            meta: null
        };
        check(!this.db.nodes.some((other) => other.name === n.name), 'Имя ноды занято');
        this.db.nodes.push(n);
        this.event('Создана нода ' + n.name);
        this.save();
        return { node: n, key };
    }
    authenticate(key) {
        const n = this.db.nodes.find((n) => n.hash === digest(key));
        check(n, 'Доступ отозван', 401);
        return n;
    }
    status(n) {
        if (n.paused) return 'paused';
        if (n.seen === null || this.now() - n.seen >= this.ttl) return 'offline';
        return this.active(n) ? 'busy' : 'ready';
    }
    active(n) {
        return this.db.jobs.find((j) => j.node === n.id && j.state === 'running');
    }
    manage(id, action) {
        const n = this.db.nodes.find((n) => n.id === id);
        check(n, 'Нода не найдена', 404);
        check(['pause', 'resume', 'revoke', 'rotate'].includes(action), 'Неизвестная операция');
        let key;
        if (action === 'pause' || action === 'resume') n.paused = action === 'pause';
        else {
            const active = this.active(n);
            if (active) this.retry(active, 'Доступ ноды изменён');
            n.seen = null;
            n.instance = null;
            if (action === 'revoke') this.db.nodes = this.db.nodes.filter((x) => x !== n);
            else {
                key = token();
                n.hash = digest(key);
            }
        }
        this.event(
            n.name +
                ' · ' +
                { pause: 'пауза', resume: 'возобновлена', rotate: 'ключ заменён', revoke: 'доступ отозван' }[action]
        );
        this.save();
        return key ? { node: n, key } : null;
    }
    enqueue({ kind, prompt = '', preset = '', attempts = 3 }) {
        check(Object.hasOwn(kinds, kind), 'Неизвестная задача');
        check(typeof prompt === 'string' && prompt.length <= 12000, 'Лимит описания 12 000 символов');
        if (['agent', 'jira', 'codex'].includes(kind)) check(prompt.trim(), 'Добавьте описание');
        if (kind === 'jira') assertTicketAllowed({ key: 'FLEET', description: prompt });
        check(Number.isInteger(attempts) && attempts >= 1 && attempts <= 5, 'От 1 до 5 попыток');
        if (preset)
            check(
                this.db.presets.some((p) => p.id === preset && p.tools.includes(kinds[kind])),
                'Несовместимый пресет'
            );
        const job = {
            id: randomUUID(),
            kind,
            prompt,
            preset,
            attempts,
            created: this.now(),
            state: 'queued',
            history: []
        };
        this.db.jobs.unshift(job);
        this.event('В очереди · ' + kind + ' · ' + job.id.slice(0, 8));
        this.save();
        return job.id;
    }
    cancel(id) {
        const j = this.db.jobs.find((j) => j.id === id);
        check(['queued', 'running'].includes(j?.state), 'Задача уже завершена', 409);
        j.state = 'cancelled';
        j.finished = this.now();
        delete j.lease;
        if (j.history.length) j.history.at(-1).ended ??= this.now();
        this.event('Отменена · ' + id.slice(0, 8));
        this.save();
    }
    retry(j, reason) {
        Object.assign(j.history.at(-1), { ended: this.now(), error: reason });
        delete j.lease;
        j.state = j.history.length >= j.attempts ? 'failed' : 'queued';
        if (j.state === 'failed') j.finished = this.now();
        this.event(j.id.slice(0, 8) + ' · ' + reason + (j.state === 'queued' ? ' · повтор' : ' · попытки закончились'));
    }
    sweep() {
        let changed = false;
        for (const j of this.db.jobs)
            if (j.state === 'running' && (j.until <= this.now() || j.deadline <= this.now())) {
                this.retry(j, j.deadline <= this.now() ? 'Таймаут задачи' : 'Нода перестала отвечать');
                changed = true;
            }
        if (changed) this.save();
    }
    compatible(n, j) {
        return !n.paused && (!j.preset || n.spec.id === j.preset) && n.meta?.tools.includes(kinds[j.kind]);
    }
    poll(n, { instance, meta }) {
        this.sweep();
        check(typeof instance === 'string' && instance.length <= 64 && instance.length > 8, 'Некорректный экземпляр');
        check(
            n.seen === null || this.now() - n.seen >= this.ttl || n.instance === instance,
            'Этот ключ уже занят другой нодой',
            409
        );
        check(
            Array.isArray(meta?.tools) && meta.tools.includes('node') && typeof meta.platform === 'string',
            'Нет сведений о среде'
        );
        check(n.spec.runtime !== 'docker' || meta.platform.startsWith('linux'), 'Нужен Linux');
        const previous = n.seen;
        n.seen = this.now();
        n.instance = instance;
        n.meta = {
            platform: meta.platform.slice(0, 64),
            tools: n.spec.tools.filter((t) => meta.tools.includes(t)),
            version: String(meta.version).slice(0, 30)
        };
        if (previous === null || n.seen - previous >= this.ttl) {
            this.event(n.name + ' · на связи');
            this.save();
        }
        if (n.paused || this.active(n)) return {};
        const job = this.db.jobs
            .slice()
            .reverse()
            .find((j) => {
                if (j.state !== 'queued' || !this.compatible(n, j)) return false;
                if (j.node !== n.id) return true;
                return !this.db.nodes.some(
                    (other) => other !== n && this.compatible(other, j) && this.status(other) === 'ready'
                );
            });
        if (!job) return {};
        const lease = token();
        Object.assign(job, {
            state: 'running',
            node: n.id,
            lease: digest(lease),
            until: this.now() + this.ttl,
            deadline: this.now() + 600000
        });
        job.history.push({ name: n.name, start: this.now() });
        this.event(n.name + ' · ' + job.kind + ' · попытка ' + job.history.length);
        this.save();
        return { id: job.id, kind: job.kind, prompt: job.prompt, lease };
    }
    current(lease) {
        this.sweep();
        check(typeof lease === 'string' && /^[a-f0-9]{64}$/.test(lease), 'Неверный токен задачи', 400);
        const hash = digest(lease);
        const j = this.db.jobs.find((j) => j.state === 'running' && j.lease === hash);
        check(j, 'Задача передана другой ноде или завершена', 409);
        return j;
    }
    beat(n, lease) {
        const j = this.current(lease);
        check(n.id === j.node, 'Неверная нода', 403);
        n.seen = this.now();
        j.until = n.seen + this.ttl;
        return j;
    }
    finish(n, { lease, result, error, retry }) {
        const j = this.beat(n, lease);
        if (error && retry === true) this.retry(j, String(error).slice(0, 180));
        else {
            j.state = error ? 'failed' : 'done';
            j.finished = this.now();
            j.result = String(error || result || '').slice(0, 32000);
            delete j.lease;
            j.history.at(-1).ended = this.now();
            this.event(n.name + ' · ' + j.id.slice(0, 8) + (error ? ' · ошибка' : ' · готово'));
        }
        this.save();
    }
    view() {
        this.sweep();
        return {
            now: this.now(),
            ttl: this.ttl,
            presets: this.db.presets,
            events: this.db.events,
            nodes: this.db.nodes.map(({ hash, instance, ...n }) => ({
                ...n,
                status: this.status(n),
                active: this.active(n)?.id
            })),
            jobs: this.db.jobs.map(({ lease, answer, ...j }) => j),
            providers: this.db.providers,
            ledger: this.db.ledger
        };
    }
}
