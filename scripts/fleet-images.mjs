// Smoke-test the built panel and two unprivileged workers without exposing host ports.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const suffix = randomBytes(6).toString("hex");
const panel = "fleet-panel-" + suffix;
const started = [];
const projects = new Map();
function docker(args, input) {
    return execFileSync("docker", args, { input, encoding: "utf8", timeout: 60000 }).trim();
}
function run(name, args) {
    const id = docker(["run", "--detach", "--name", name, "--init", "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true", ...args]);
    started.push(id);
}
// The helper reads the disposable panel credential in the container. Pairing codes
// travel over stdin and are never included in command lines or build output.
function admin(route, data) {
    const script = `
        import fs from "node:fs";
        const base = "http://127.0.0.1:7317";
        const { route, data } = JSON.parse(fs.readFileSync(0));
        const headers = { origin: base, "content-type": "application/json" };
        const login = await fetch(base + "/api/login", {method:"POST", headers,
            body: JSON.stringify({token:fs.readFileSync("var/fleet/admin-token","utf8").trim()})});
        if (!login.ok) throw Error("Login failed");
        headers.cookie = login.headers.get("set-cookie").split(";")[0];
        const response = await fetch(base + "/api/" + route, {headers, method:data?"POST":"GET",body:JSON.stringify(data)});
        if (!response.ok) throw Error("Request failed: " + response.status);
        console.log(await response.text());
    `;
    return JSON.parse(docker(["exec", "-i", panel, "node", "--input-type=module", "-e", script],
        JSON.stringify({ route, data })));
}
function compose(id, ...args) {
    return docker(["compose", "--env-file", "/dev/null", "-f", "-", ...args], projects.get(id));
}
try {
    run(panel, ["fleet-panel:check"]);
    docker(["exec", panel, "node", "--input-type=module", "-e", `
        for(let i=0;i<50;i++) {
            const health = await fetch("http://127.0.0.1:7317/health").then(r=>r.json(),()=>null);
            if(health?.ok && (!process.env.JAI_REVISION || health.revision === process.env.JAI_REVISION)) process.exit(0);
            await new Promise(resolve=>setTimeout(resolve,200));
        }
        process.exit(1);
    `]);
    function enroll(id) {
        const { compose: yaml } = admin("nodes/" + id + "/pairing", {});
        // Share the panel's loopback in CI. Keep the generated project, volume and worker settings.
        const file = yaml.replace(/    build:/, `    image: fleet-worker:check
    network_mode: "container:${panel}"
    build:`).replace(/JAI_PANEL_URL: .+/, 'JAI_PANEL_URL: "http://127.0.0.1:7317"');
        projects.set(id, file);
        compose(id, "config", "--quiet");
        compose(id, "up", "-d", "--no-build", "--pull", "never");
    }
    async function connected() {
        for (let i = 0; i < 30; i++) {
            const { nodes } = admin("dashboard");
            if (nodes.length === 2 && nodes.every(n => n.online && n.platform && !n.blocker && n.availableTools.includes("node"))) return;
            await wait(1000);
        }
        throw Error("Both Compose workers must be ready");
    }
    for (const name of ["east", "west"]) {
        const { id } = admin("nodes", { name, template: "general" });
        enroll(id);
    }
    await connected();
    const [first] = projects.keys();
    compose(first, "stop", "-t", "2");
    admin("nodes/" + first + "/revoke", {});
    enroll(first);
    await connected();
    const board = admin("dashboard");
    const guard = board.scenarios.find(s => s.id.startsWith("guard-"));
    await admin("jobs", { scenarioId: guard.id });
    assert.equal(admin("dashboard").jobs[0].status, "blocked");
    console.log("Both Compose workers connected and one re-enrolled with its existing volume. Guard ticket blocked before dispatch.");
} finally {
    const cleanup = [
        ...Array.from(projects.keys(), id => () => compose(id, "down", "-v", "-t", "2")),
        ...started.reverse().map(id => () => docker(["rm", "-f", "-v", id]))
    ];
    for (const remove of cleanup) {
        try { remove(); } catch (error) {
            console.error("Could not remove a test resource", error.message);
            process.exitCode = 1;
        }
    }
}
