import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import ipaddr from "ipaddr.js";
import ssh2 from "ssh2";
import { RequestError, requireThat } from "./service.js";
import { digest, token } from "./state.js";

const script = readFileSync(new URL("./install-worker.sh", import.meta.url), "utf8");
const execute = promisify(execFile);
const failures = {
    20: "Use a root login or an account with passwordless sudo.",
    21: "Automatic setup requires Linux.",
    22: "This account needs an OpenRouter key in /etc/jai/openrouter.key on the server. You can also choose a panel-managed account.",
    23: "Install Docker first on this distribution. Automatic Docker installation supports Debian and Ubuntu.",
    24: "Could not install docker.io. Check package sources, locks and available space.",
    25: "Docker is unavailable. Check that the Docker service is running.",
    26: "This worker container already exists on the host. Check it before retrying or create a new node."
};
const failed = message => new RequestError(502, message);

export async function resolveHost(host, lookup = resolve4) {
    requireThat(typeof host === "string" && host.length <= 253 && host.split(".").every(part =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)), "Enter a public IPv4 address or hostname.");
    const addresses = isIPv4(host) ? [host] : await lookup(host).catch(() => []);
    requireThat(addresses.length && addresses.every(ip => isIPv4(ip) && ipaddr.parse(ip).range() === "unicast"),
        "Use a hostname that resolves to public IPv4 addresses or enter the public IPv4 address.");
    return addresses[0];
}

// The first connection stops at the key exchange. The second uses the same
// numeric address and must match the key before password authentication.
export function connectSSH(target, password) {
    return new Promise((resolve, reject) => {
        const client = new ssh2.Client();
        const unavailable = () => reject(failed("Could not connect over SSH. Check the address, port and firewall."));
        client.on("error", error => {
            if (error.level === "client-authentication") reject(failed("SSH sign-in failed. Check the login and password authentication settings."));
            else unavailable();
        });
        client.once("close", unavailable);
        client.once("ready", () => {
            client.config.password = undefined;
            resolve(client);
        });
        client.connect({
            host: target.address, port: target.port, username: target.username,
            readyTimeout: 12000, keepaliveInterval: 10000, keepaliveCountMax: 3,
            authHandler: ["password"], password,
            hostVerifier(key) {
                const fingerprint = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
                if (!target.fingerprint) {
                    resolve(fingerprint);
                    return false;
                }
                if (fingerprint !== target.fingerprint) {
                    reject(failed("The SSH host key changed. Verify the server identity before retrying."));
                    return false;
                }
                return true;
            }
        });
    });
}

async function workerBundle(root) {
    const { stdout } = await execute("tar", ["-czf", "-", "Dockerfile.worker", "package.json",
        "bin", "src", "scenarios", "fixtures", "config/default.json"], {
        cwd: root, encoding: "buffer", timeout: 15000, maxBuffer: 8 * 1024 * 1024,
        env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" }
    });
    return stdout;
}

// Only the bundled script and a fixed step name are commands. All parameters,
// including the one-time pairing code, travel as data on the encrypted channel.
function runStep(client, step, lines, errorMessage, archive) {
    const quoted = "'" + script.replaceAll("'", "'\\''") + "'";
    const shell = `if [ "$(id -u)" = 0 ]; then set --; else set -- sudo -n; fi; exec "$@" sh -c ${quoted} jai ${step}`;
    return new Promise((resolve, reject) => {
        const fail = () => reject(failed(errorMessage));
        client.exec(shell, (error, stream) => {
            if (error) return fail();
            // Never forward remote shell text to the dashboard or logs.
            stream.on("error", fail);
            stream.stderr.on("error", fail);
            stream.resume();
            stream.stderr.resume();
            stream.once("close", code => {
                if (code === 0) resolve();
                else reject(failed(failures[code] ?? errorMessage));
            });
            stream.write(lines.join("\n") + "\n");
            stream.end(archive);
        });
    });
}

export class SshSetup {
    constructor(fleet, origin, connect = connectSSH) {
        this.fleet = fleet;
        this.origin = origin;
        this.connect = connect;
        this.challenges = new Map();
        this.status = new Map();
    }

    available(id) {
        const node = this.fleet.store.data.nodes.find(item => item.id === id);
        requireThat(node, "Node not found.", 404);
        requireThat(!node.credential, "This node is already paired.", 409);
        requireThat(!this.status.get(id)?.running, "Setup is already in progress.", 409);
        return node;
    }

    async inspect(id, session, { host, port = 22, username = "root" }) {
        this.available(id);
        requireThat(Number.isInteger(port) && port > 0 && port <= 65535, "Enter a valid SSH port.");
        requireThat(typeof username === "string" && /^[a-z_][a-z0-9_.-]{0,63}$/i.test(username), "Enter a valid SSH login.");
        const address = await resolveHost(host);
        const target = { address, port, username };
        const fingerprint = await this.connect(target);
        const challenge = token();
        this.challenges.set(id, { session, challenge, target: { ...target, fingerprint }, expires: Date.now() + 300000 });
        return { ...target, fingerprint, challenge };
    }

    start(id, session, { challenge, password }) {
        const node = this.available(id);
        const check = this.challenges.get(id);
        requireThat(check && check.expires > Date.now() && check.session === session && check.challenge === challenge,
            "Check the SSH host key again before starting setup.", 409);
        requireThat(typeof password === "string" && password.length > 0 && password.length <= 4096, "Enter the SSH password.");
        this.challenges.delete(id);
        const status = { running: true, message: "Signing in over SSH…" };
        this.status.set(id, status);
        this.connect(check.target, password).then(client => this.install(node, client, status)).catch(error => {
            status.message = error instanceof RequestError ? error.message : "Installation failed. Check SSH and the Docker service.";
            status.failed = true;
        }).finally(() => { status.running = false; });
        return { started: true };
    }

    async install(node, client, status) {
        const { id } = node;
        const name = "jai-worker-" + id;
        const account = this.fleet.store.data.accounts.find(item => item.id === node.accountId);
        const key = account?.workerKey ? "worker" : "panel";
        let pairing;
        const deadline = setTimeout(() => client.destroy(), 15 * 60_000);
        try {
            if (this.status.get(id) !== status) return;
            status.message = "Checking the host and preparing Docker…";
            await runStep(client, "prepare", [name, key], "Could not prepare Docker. Check root access or passwordless sudo.");
            if (this.status.get(id) !== status) return;
            status.message = "Uploading and building the worker image…";
            await runStep(client, "build", [name, node.agent, node.tools.join(" ")],
                "Docker build failed. Check disk space and access to Docker Hub, apt and npm.", await workerBundle(this.fleet.config.root));
            if (this.status.get(id) !== status) return;
            status.message = "Starting the worker container…";
            pairing = this.fleet.nodeAction(id, "pairing", {}, this.origin, this.origin);
            await runStep(client, "start", [name, key, this.origin, id, pairing.code], "Could not start the Docker worker.");
            client.end();
            status.message = "Waiting for the worker to connect…";
            for (let attempt = 0; attempt < 60; attempt++) {
                if (this.status.get(id) !== status) return;
                if (this.fleet.store.data.nodes.find(item => item.id === id)?.credential) {
                    status.message = "Worker installed and paired.";
                    return;
                }
                await delay(1000);
            }
            throw failed(`The container started but did not pair. Check docker logs ${name} and outbound HTTPS access.`);
        } finally {
            clearTimeout(deadline);
            client.destroy();
            const hash = pairing && digest(pairing.code);
            if (hash && this.fleet.store.data.nodes.find(item => item.id === id)?.pairing?.hash === hash) {
                this.fleet.store.change(data => { data.nodes.find(item => item.id === id).pairing = null; });
            }
        }
    }
}
