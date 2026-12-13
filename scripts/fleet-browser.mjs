import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { loadConfig } from "../src/config.js";
import { createFleetServer } from "../src/fleet/server.js";
import { token } from "../src/fleet/state.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-browser-"));
const password = token();
const config = loadConfig({ env: { JAI_RUNTIME_ROOT: dir, JAI_ADMIN_TOKEN: password } });
config.server.host = "127.0.0.1";
config.server.port = 0;
config.fleet = {};
const server = await createFleetServer(config);
const origin = "http://127.0.0.1:" + server.address().port;
const errors = [];
let browser;
try {
    browser = await chromium.launch({ channel: "chrome" });
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    page.setDefaultTimeout(13000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", r => {
        if (r.status() >= 400 && !(r.url().endsWith("/api/dashboard") && r.status() === 401)) {
            errors.push(r.url() + " " + r.status());
        }
    });
    const post = async (route, data = {}, credential) => {
        const headers = credential ? { authorization: "Bearer " + credential } : { origin };
        const response = await page.request.post(origin + "/api/" + route, { headers, data });
        assert.ok(response.ok(), route + " " + response.status());
        return response.json();
    };
    const click = name => page.getByRole("button", { name, exact: true }).first().click();
    const shot = async name => {
        if (!process.env.FLEET_SHOTS) return;
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: path.join(process.env.FLEET_SHOTS, name + ".png"), fullPage: true, animations: "disabled" });
    };
    assert.equal((await page.request.get(origin + "/api/benchmarks")).status(), 401);
    await page.goto(origin);
    await page.getByLabel("Admin token").fill(password);
    await click("Sign in");
    await page.getByText("No nodes yet").waitFor();
    await click("Run demo");
    await click("Start demo");
    await page.getByText("Waiting for worker").first().waitFor();
    const jobId = new URL(page.url()).hash.split("/").at(-1);
    const nodes = [];
    for (const [name, platform] of [["Atlas", "darwin / arm64"], ["NanoPi", "linux / arm64"],
        ["CI runner", "linux / x64"], ["Build server", "linux / arm64"]]) {
        const { id } = await post("nodes", { name, template: "general" });
        const { code } = await post("nodes/" + id + "/pairing");
        const credential = token();
        const worker = (action, data) => post("worker/" + id + "/" + action, data, credential);
        await worker("pair", { code, credential });
        const { job } = await worker("poll", { platform, tools: ["node"] });
        nodes.push({ id, worker, job });
    }
    assert.equal(nodes[0].job.id, jobId);
    await post("nodes/" + nodes[2].id + "/pause");
    await post("nodes/" + nodes[3].id + "/revoke");
    await post("nodes/" + nodes[0].id + "/revoke");
    const { job } = await nodes[1].worker("poll", { platform: "linux / arm64", tools: ["node"] });
    assert.equal(job.id, jobId);
    await nodes[1].worker("renew", { ...job, progress: [{ stage: "verification", at: new Date().toISOString() }] });
    await page.getByText("Worker history").waitFor();
    await shot("history");
    await page.goto(origin + "/#fleet");
    await page.locator(".endpoint.running").waitFor();
    assert.ok(await page.locator(".network").evaluate(el => el.getAnimations({ subtree: true }).length > 0));
    await shot("fleet");
    await page.locator(".endpoint.running").click();
    await page.locator("#worker-info").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#node-query").fill("nano");
    assert.equal(await page.locator(".workers tbody tr").count(), 1);
    await page.locator("#node-query").fill("");
    await post("nodes", { name: "Long worker name ".repeat(3), template: "web" });
    await click("Next");
    await page.locator(".endpoint").filter({ hasText: "Long worker" }).waitFor();
    await click("Previous");
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await page.locator(".network").evaluate(el => el.getAnimations({ subtree: true }).length), 0);
    const patchDigest = createHash("sha256").update("sample").digest("hex");
    const baseSha = "a".repeat(40);
    const report = { id: "jai-0123456789abcdef", harness: "5.0.2", dataset: "fleet-eslint", kind: "fixture",
        model: "fixture", created: new Date().toISOString(), rows: [{ instance: "jai__" + job.scenarioId,
            sourceRun: "test-run", sha: patchDigest, base: baseSha, outcome: "resolved", infra: false,
            ambiguous: false, FAIL_TO_PASS: [1, 1], PASS_TO_PASS: [2, 2] }] };
    await page.goto(origin + "/#bench");
    await page.getByText("Run a benchmark").waitFor();
    assert.equal((await page.request.get(origin + "/api/jobs/" + job.id + "/swebench")).status(), 409);
    assert.equal((await page.request.post(origin + "/api/benchmarks", { data: report })).status(), 403);
    await page.locator("#bench-file").setInputFiles({ name: "fleet.json", mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(report)) });
    await page.getByText("100% of submitted instances resolved.", { exact: false }).waitFor();
    await shot("benchmark");
    for (const width of [320, 390, 768, 861, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const section of ["fleet", "jobs", "bench", "account", "key", "route"]) {
            await page.goto(origin + "/#" + section);
            await page.locator('main[data-page="' + section + '"]').waitFor();
            if (section === "fleet" && width === 390) await shot("phone");
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + " " + section);
        }
    }
    await nodes[1].worker("complete", { id: job.id, claim: job.claim, status: "verified", patch: "sample", body: "draft",
        summary: { runId: "test-run", baseSha, patchDigest, checks: [] } });
    const exported = await page.request.get(origin + "/api/jobs/" + job.id + "/swebench");
    assert.match(exported.headers()["content-disposition"], /attachment; filename="jai-[a-f0-9]{16}\.json"/);
    assert.equal((await exported.json()).model_patch, "sample");
    await page.goto(origin + "/#jobs/" + job.id);
    await click("View patch");
    await page.getByLabel("Verified patch").waitFor();
    await page.getByRole("link", { name: "Export for SWE-bench" }).waitFor();
    await page.goto(origin + "/#bench");
    await page.getByRole("link", { name: "View ticket" }).waitFor();
    await page.getByRole("link", { name: "View ticket" }).click();
    await page.getByRole("link", { name: "Export for SWE-bench" }).waitFor();
    await page.goto(origin + "/#fleet");
    await click("Create node");
    const name = page.getByLabel("Node name", { exact: true });
    assert.equal(await name.inputValue(), "general-01");
    await page.getByRole("radio", { name: "Web development" }).check();
    assert.equal(await name.inputValue(), "web-01");
    assert.match(await page.locator("#tool-summary").textContent(), /Python, Chromium/);
    await name.fill("ATLAS");
    await page.getByText("This name is in use.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Create & get command" }).isDisabled(), true);
    await name.fill("Studio");
    await page.getByRole("radio", { name: "General maintenance" }).check();
    assert.equal(await name.inputValue(), "Studio");
    await page.getByLabel("Agent", { exact: true }).selectOption("codex");
    assert.equal(await page.getByRole("radio", { name: "Local command" }).count(), 0);
    assert.ok(await page.getByRole("button", { name: "Create & get Compose file" }).isDisabled());
    await page.getByLabel("Agent", { exact: true }).selectOption("fixture");
    await page.getByRole("radio", { name: "Local command" }).check();
    await page.getByRole("radio", { name: "Web development" }).check();
    await shot("create-node");
    for (const width of [320, 390, 768, 861, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        if (width === 390) await shot("create-node-phone");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + " node setup");
    }
    await click("Create & get command");
    await page.getByRole("heading", { name: "Connect Studio" }).waitFor();
    const command = await page.locator("#worker-command").textContent();
    const code = command.match(/JAI_PAIRING_CODE=([\w-]+)/)[1];
    const id = command.match(/JAI_NODE_ID=([a-f0-9]+)/)[1];
    await click("Docker Compose");
    const download = page.waitForEvent("download");
    await click("Download compose.worker.yml");
    const file = await download;
    assert.equal(file.suggestedFilename(), "compose.worker.yml");
    const compose = fs.readFileSync(await file.path(), "utf8");
    assert.ok(compose.includes(code) && compose.includes(id) && compose.includes("node python chromium"));
    await page.setViewportSize({ width: 320, height: 840 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await click("Local command");
    assert.equal(await page.locator("#worker-command").textContent(), command);
    await post("worker/" + id + "/pair", { code, credential: token() });
    await page.locator("#worker-info").waitFor();
    await click("Back to Nodes");
    await click("Create node");
    await page.getByRole("radio", { name: "Connect later" }).check();
    await click("Save node");
    await page.getByRole("heading", { name: "general-01" }).waitFor();
    await click("Back to Nodes");
    await click("Create node");
    assert.equal(await name.inputValue(), "general-02");
    await page.getByRole("radio", { name: "Docker Compose" }).check();
    await click("Create & get Compose file");
    await page.getByRole("heading", { name: "Connect general-02" }).waitFor();
    await page.getByRole("button", { name: "Download compose.worker.yml" }).waitFor();
    await click("Add another node");
    assert.equal(await name.inputValue(), "general-03");
    await page.getByLabel("Agent", { exact: true }).selectOption("openrouter");
    await page.getByRole("link", { name: "Accounts (new tab)" }).waitFor();
    await post("accounts", { agent: "openrouter", name: "Local test", workerKey: true, model: "test/model" });
    await page.getByLabel("Provider account").selectOption({ label: "Local test" });
    assert.equal(await name.inputValue(), "general-03");
    assert.ok(await page.getByRole("button", { name: "Create & get command" }).isEnabled());
    // Exercise the hosted setup entry point without contacting a real SSH server.
    await page.route("**/api/dashboard", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), sshEnabled: true } });
    });
    await page.reload();
    await click("Create node");
    await page.getByRole("radio", { name: "SSH setup" }).check();
    await click("Create & set up SSH");
    await page.getByLabel("Server address").waitFor();
    assert.equal(await page.getByLabel("SSH port").inputValue(), "22");
    assert.equal(await page.getByLabel("SSH password").count(), 0);
    assert.deepEqual(errors, []);
    console.log("Browser checks passed: node setup, enrollment, queue, failover, filtering, 6 widths, SWE-bench import and export, reduced motion and patch preview.");
} finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
}
