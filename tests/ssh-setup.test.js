import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import ssh2 from "ssh2";
import { loadConfig } from "../src/config.js";
import { FleetService } from "../src/fleet/service.js";
import { FleetState, token } from "../src/fleet/state.js";
import { connectSSH, resolveHost, SshSetup } from "../src/fleet/ssh-setup.js";

test("SSH targets must resolve exclusively to public IPv4 addresses", async () => {
    for (const host of ["127.0.0.1", "169.254.169.254", "10.1.1.1", "172.16.0.1", "192.168.10.1", "100.64.1.1", "0.0.0.0", "224.1.1.1", "::1", "host;echo"]) {
        await assert.rejects(resolveHost(host), /public IPv4/);
    }
    await assert.rejects(resolveHost("node.example", async () => ["8.8.8.8", "127.0.0.1"]), /public IPv4/);
    assert.equal(await resolveHost("node.example", async () => ["8.8.8.8"]), "8.8.8.8");
});

async function localServer(t, execute) {
    const password = token();
    const attempts = [];
    const clients = new Set();
    const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync("ed25519").private] }, client => {
        clients.add(client);
        client.on("close", () => clients.delete(client));
        client.on("error", () => {}); // The key check deliberately ends the first handshake.
        client.on("authentication", auth => {
            attempts.push(auth.method);
            if (auth.method === "password" && auth.username === "root" && auth.password === password) auth.accept();
            else auth.reject(["password"]);
        });
        client.on("ready", () => client.on("session", accept => {
            accept().on("exec", (start, reject, info) => {
                const channel = start();
                const data = [];
                channel.on("data", chunk => data.push(chunk));
                channel.on("end", () => {
                    const status = execute(info.command, Buffer.concat(data));
                    if (status) channel.stderr.write("private error: " + password);
                    channel.exit(status);
                    channel.end();
                });
            });
        }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        for (const client of clients) client.end();
        server.close();
    });
    const target = { address: "127.0.0.1", port: server.address().port, username: "root" };
    return { password, attempts, target };
}

test("SSH inspection sends no password and a changed host key aborts before authentication", async t => {
    const { password, attempts, target } = await localServer(t);
    const fingerprint = await connectSSH(target);
    assert.match(fingerprint, /^SHA256:.{43}$/);
    await assert.rejects(connectSSH({ ...target, fingerprint: fingerprint + "x" }, password), /host key changed/);
    assert.deepEqual(attempts, []);
    await assert.rejects(connectSSH({ ...target, fingerprint }, "incorrect"), /sign-in failed/);
    assert.deepEqual(attempts, ["password"]);
});

test("SSH setup streams the build context, starts a worker and verifies enrollment", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jai-ssh-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({ env: { JAI_RUNTIME_ROOT: dir, JAI_ADMIN_TOKEN: token() } });
    const fleet = new FleetService(config, new FleetState(config));
    const template = fleet.saveTemplate({ name: "Database tests", tools: ["python", "postgres", "jq"] });
    const { id } = fleet.createNode({ name: "Linux", template: template.id });
    const write = (file, contents) => fs.writeFileSync(path.join(dir, file), "#!/bin/sh\n" + contents, { mode: 0o700 });
    // The test shell can only find these executables. Never call system Docker, sudo or apt.
    fs.symlinkSync("/bin/sh", path.join(dir, "sh"));
    write("id", "echo 0");
    write("uname", "echo Linux");
    write("docker", `
        echo "$@" >> commands
        case "$1" in
            info) exit 0 ;;
            container) exit 1 ;;
            build) /bin/cat > upload.tgz ;;
            run) echo "$JAI_PANEL_URL $JAI_NODE_ID $JAI_PAIRING_CODE" > worker ;;
            *) exit 99 ;;
        esac`);
    let mode;
    const commands = [];
    const { password, target } = await localServer(t, (command, input) => {
        commands.push(command);
        const result = spawnSync("/bin/sh", ["-c", command], { cwd: dir, input, env: { PATH: dir }, timeout: 5000 });
        if (result.status !== 0) return result.status ?? 99;
        if (mode === "revoke" && command.endsWith("jai build")) {
            setup.status.delete(id);
            fleet.nodeAction(id, "revoke", {});
        }
        if (command.endsWith("jai start")) {
            if (mode === "fail") return 1;
            const [, nodeId, code] = fs.readFileSync(path.join(dir, "worker"), "utf8").trim().split(" ");
            fleet.pair(nodeId, { code, credential: token() });
        }
        return 0;
    });
    const origin = "https://panel.example";
    const setup = new SshSetup(fleet, origin, (options, secret) => connectSSH({ ...options, ...target }, secret));
    const session = token();
    const inspect = () => setup.inspect(id, session, { host: "8.8.8.8" });
    const first = await inspect();
    assert.throws(() => setup.start(id, token(), { challenge: first.challenge, password }), /host key again/);
    setup.challenges.get(id).expires = 0;
    assert.throws(() => setup.start(id, session, { challenge: first.challenge, password }), /host key again/);
    const install = async scenario => {
        mode = scenario;
        const { challenge } = await inspect();
        setup.start(id, session, { challenge, password });
        const status = setup.status.get(id);
        assert.throws(() => setup.start(id, session, { challenge, password }), /already in progress/);
        for (let i = 0; i < 250 && status.running; i++) await delay(20);
        assert.equal(status.running, false, status.message);
        return status;
    };
    await install("revoke");
    assert.equal(fs.existsSync(path.join(dir, "worker")), false);
    assert.equal(fleet.store.data.nodes[0].pairing, null);
    const failure = await install("fail");
    assert.match(failure.message, /Could not start the Docker worker/);
    assert.equal(failure.message.includes(password), false);
    assert.equal(fleet.store.data.nodes[0].pairing, null);
    const success = await install("pair");
    assert.equal(success.message, "Worker installed and paired.");
    assert.equal(fleet.dashboard().nodes[0].paired, true);
    await assert.rejects(inspect(), /already paired/);
    const [url, nodeId, code] = fs.readFileSync(path.join(dir, "worker"), "utf8").trim().split(" ");
    assert.equal(url, origin);
    assert.equal(nodeId, id);
    const args = fs.readFileSync(path.join(dir, "commands"), "utf8");
    assert.match(args, /JAI_AGENT=fixture --build-arg JAI_TOOLS=node python postgres jq/);
    assert.match(args, /--restart unless-stopped/);
    const archive = execFileSync("tar", ["-tzf", path.join(dir, "upload.tgz")], { encoding: "utf8" });
    for (const name of ["Dockerfile.worker", "bin/jai.js", "config/default.json", "src/fleet/worker.js", "fixtures/"]) {
        assert.ok(archive.split("\n").includes(name), name);
    }
    assert.doesNotMatch(archive, /var\/|config\/local|\.env|node_modules/);
    const persisted = fs.readFileSync(path.join(dir, "fleet", "state.json"), "utf8");
    for (const secret of [password, code]) {
        assert.equal([args, ...commands, persisted, JSON.stringify(fleet.dashboard())].some(item => item.includes(secret)), false);
    }
});
