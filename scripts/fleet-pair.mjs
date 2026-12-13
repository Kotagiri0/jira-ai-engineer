// End-to-end test with real workers. Optional NanoPi mode uses the existing Alpine cache read-only.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { loadConfig } from "../src/config.js";
import { createFleetServer } from "../src/fleet/server.js";
import { token } from "../src/fleet/state.js";

const nano = process.argv.includes("--nano");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-pair-"));
const password = token();
const config = loadConfig({ env: { JAI_ADMIN_TOKEN: password, JAI_RUNTIME_ROOT: dir } });
config.server.host = "127.0.0.1";
config.server.port = 0;
config.fleet = {};
const panel = await createFleetServer(config);
const { port } = panel.address();
const origin = "http://127.0.0.1:" + port;
const children = [];
let cookie;
async function api(route, data) {
    const headers = { origin, "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    const r = await fetch(origin + "/api/" + route, {
        method: data ? "POST" : "GET", headers, body: JSON.stringify(data), signal: AbortSignal.timeout(10000)
    });
    assert.ok(r.ok, route + " returned " + r.status);
    if (!cookie) cookie = r.headers.get("set-cookie").split(";")[0];
    return r.json();
}

function remoteWorker(id, code) {
    const remote = `set -eu
a=/opt/deepseek-harness/alpine
cache=$a/home/jai/.local/share/jira-ai-engineer/cache/work
uid=$(/usr/sbin/chroot "$a" /usr/bin/id -u jai)
gid=$(/usr/sbin/chroot "$a" /usr/bin/id -g jai)
test "$uid" -gt 0
exec /usr/sbin/chroot --userspec="$uid:$gid" / "$a/lib/ld-musl-aarch64.so.1" --library-path "$a/lib:$a/usr/lib" "$a/usr/bin/bwrap" \
 --unshare-all --share-net --die-with-parent --new-session --clearenv --setenv HOME /tmp --setenv PATH /usr/bin:/bin \
 --ro-bind "$a/usr" /usr --ro-bind "$a/bin" /bin --ro-bind "$a/lib" /lib --proc /proc --dev /dev --tmpfs /tmp \
 --ro-bind "$a/etc/passwd" /etc/passwd --ro-bind "$a/etc/group" /etc/group --ro-bind "$cache" /cache \
 --chdir /tmp -- /usr/bin/timeout 600 /bin/sh -ec 'tar xzf -; mkdir .work; ln -s /cache/deps .work/deps; cp -R /cache/upstream-eslint .work/; exec node --env-file=pair.env bin/jai.js worker'`;
    fs.writeFileSync(path.join(dir, "pair.env"), [
        "JAI_NODE_ID=" + id, "JAI_PAIRING_CODE=" + code, "JAI_PANEL_URL=" + origin, "SIE_ENABLED=0"
    ].join("\n"), { mode: 0o600 });
    const archive = execFileSync("tar", ["-czf", "-", "bin", "src", "scenarios", "fixtures", "config/default.json",
        "package.json", "-C", dir, "pair.env"], {
        maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" }
    });
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "-o", "ExitOnForwardFailure=yes",
        "-R", "127.0.0.1:" + port + ":127.0.0.1:" + port, "nano", remote], { stdio: ["pipe", "inherit", "inherit"] });
    child.stdin.on("error", () => {});
    child.stdin.end(archive);
    return child;
}

async function start(name, remote = false) {
    const { id } = await api("nodes", { name, template: "general" });
    const { code } = await api("nodes/" + id + "/pairing", {});
    const root = path.join(dir, id);
    const child = remote ? remoteWorker(id, code) : spawn(process.execPath, ["bin/jai.js", "worker"], {
        stdio: "inherit", env: { PATH: process.env.PATH, HOME: process.env.HOME, JAI_NODE_ID: id, JAI_PAIRING_CODE: code,
            JAI_PANEL_URL: origin, JAI_RUNTIME_ROOT: root, JAI_WORKSPACE_ROOT: path.join(root, "workspaces"), SIE_ENABLED: "0" }
    });
    children.push(child);
    return id;
}
async function until(predicate, seconds = 90) {
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
        const { nodes, jobs } = await api("dashboard");
        if (children.some((child, i) => child.exitCode !== null && nodes[i]?.paired && !nodes[i].paused)) {
            throw Error("A paired worker exited unexpectedly");
        }
        const failed = jobs.find(job => job.status === "failed");
        if (failed) throw Error(failed.reason || "Worker failed");
        if (predicate(nodes, jobs)) return jobs;
        await wait(200);
    }
    throw Error("Timed out waiting for workers");
}

try {
    await api("login", { token: password });
    const a = await start("Primary");
    const b = await start(nano ? "NanoPi" : "Secondary", nano);
    await until(nodes => nodes.every(node => node.online && node.platform));
    const { id } = await api("jobs", { scenarioId: "case-21436-eqeqeq-typeof-autofix" });
    const other = await api("jobs", { scenarioId: "case-21385-no-unsafe-optional-chaining" });
    const running = await until((_, jobs) => jobs.every(job => job.status === "running"));
    assert.equal(running.find(job => job.id === id).nodeId, a);
    assert.equal(running.find(job => job.id === other.id).nodeId, b);
    console.log("Parallel assignments", id, other.id);
    await api("nodes/" + a + "/revoke", {});
    const finished = await until((_, jobs) => jobs.every(job => job.status === "verified"), 480);
    const job = finished.find(item => item.id === id);
    assert.ok(finished.every(item => item.draft && item.result.checks.length));
    assert.equal(job.id, id);
    assert.equal(job.nodeId, b);
    assert.deepEqual(job.interruptions.map(entry => entry.nodeId), [a]);
    assert.ok(job.draft && job.result.checks.length);
    console.log("Verified after handoff", id, a, "->", b, job.result.checks.length, "checks");
} finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    panel.closeAllConnections();
    panel.close();
    fs.rmSync(dir, { recursive: true, force: true });
}
