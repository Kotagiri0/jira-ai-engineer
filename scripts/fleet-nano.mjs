// Disposable two-host check for the FriendlyWrt / Alpine setup in scripts/nano-check.sh.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createFleet } from '../fleet/server.mjs';
import { generate } from '../fleet/launch.mjs';

const remote = `set -eu
a=/opt/deepseek-harness/alpine
uid=$(/usr/sbin/chroot "$a" /usr/bin/id -u jai)
gid=$(/usr/sbin/chroot "$a" /usr/bin/id -g jai)
test "$uid" -gt 0
exec /usr/sbin/chroot --userspec="$uid:$gid" / "$a/lib/ld-musl-aarch64.so.1" --library-path "$a/lib:$a/usr/lib" "$a/usr/bin/bwrap" \
 --unshare-all --share-net --die-with-parent --new-session --clearenv --setenv HOME /tmp --setenv PATH /usr/bin:/bin \
 --ro-bind "$a/usr" /usr --ro-bind "$a/bin" /bin --ro-bind "$a/lib" /lib --proc /proc --dev /dev --tmpfs /tmp \
 --chdir /tmp -- /usr/bin/timeout 150 /usr/bin/node --input-type=module -`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-nano-'));
const { fleet, worker } = createFleet({ dir });
const children = [];
function launch(name, cmd, args, port) {
    const enrollment = fleet.enroll({ name, preset: 'native' });
    const child = spawn(cmd, args, { stdio: ['pipe', 'inherit', 'inherit'] });
    children.push(child);
    child.stdin.on('error', () => {});
    child.stdin.end(generate(enrollment, 'http://127.0.0.1:' + port).content);
    return { node: enrollment.node, child };
}
async function until(description, condition) {
    const end = Date.now() + 55000;
    while (!condition()) {
        if (Date.now() > end) throw Error('Timeout: ' + description);
        await wait(250);
        fleet.sweep();
    }
}
async function transfer(from, to, interrupt) {
    fleet.manage(to.node.id, 'pause');
    const id = fleet.enqueue({ kind: 'health', attempts: 2 });
    const job = fleet.db.jobs[0];
    await until('first assignment', () => fleet.active(from.node)?.id === id);
    fleet.manage(to.node.id, 'resume');
    interrupt();
    await until('failover', () => fleet.active(to.node)?.id === id);
    await until('completion', () => job.state === 'done');
    assert.deepEqual(
        job.history.map((h) => h.name),
        [from.node.name, to.node.name]
    );
    assert.match(job.result, new RegExp('^' + to.node.meta.platform));
    console.log(id, job.history, job.result);
}
try {
    worker.listen(0, '127.0.0.1');
    await once(worker, 'listening');
    const port = worker.address().port;
    const local = launch('Local', process.execPath, ['--input-type=module', '-'], port);
    const nano = launch(
        'NanoPi',
        'ssh',
        [
            '-o',
            'BatchMode=yes',
            '-o',
            'ExitOnForwardFailure=yes',
            '-o',
            'ConnectTimeout=12',
            '-R',
            '127.0.0.1:17482:127.0.0.1:' + port,
            'nano',
            remote
        ],
        17482
    );
    await until('registration', () => [local, nano].every((w) => fleet.status(w.node) === 'ready'));
    assert.equal(nano.node.meta.platform, 'linux / arm64');
    await transfer(local, nano, () => local.child.kill('SIGSTOP'));
    local.child.kill('SIGCONT');
    await until('local reconnect', () => fleet.status(local.node) === 'ready');
    await transfer(nano, local, () => fleet.manage(nano.node.id, 'revoke'));
} finally {
    for (const child of children) {
        if (child.exitCode === null) {
            child.kill('SIGCONT');
            child.kill();
        }
    }
    worker.close();
    worker.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
}
