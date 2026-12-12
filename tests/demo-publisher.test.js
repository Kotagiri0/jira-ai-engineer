import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { FleetService } from "../src/fleet/service.js";
import { FleetState, token } from "../src/fleet/state.js";
import { git } from "../src/workspace/manager.js";

const file = "lib/rules/eqeqeq.js";
const scenarioId = "case-21436-eqeqeq-typeof-autofix";
const repository = "owner/demo";
const patch = [
    "diff --git a/lib/rules/eqeqeq.js b/lib/rules/eqeqeq.js",
    "--- a/lib/rules/eqeqeq.js", "+++ b/lib/rules/eqeqeq.js", "@@ -1 +1 @@", "-old", "+new", ""
].join("\n");
const summary = { files: [file], checks: [
    { name: "regression", phase: "before" }, { name: "adjacent-rule-behavior", phase: "before" },
    { name: "regression", phase: "after" }, { name: "adjacent-rule-behavior", phase: "after" },
    { name: "upstream-rule-tests", phase: "after" }
].map(check => ({ ...check, status: "verified" })) };

async function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jai-publish-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const repo = path.join(dir, "demo-repo");
    fs.mkdirSync(path.join(repo, "lib/rules"), { recursive: true });
    git(repo, ["init", "--quiet"]);
    fs.writeFileSync(path.join(repo, file), "old\n");
    git(repo, ["add", file]);
    git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "Sample"]);
    const base = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    fs.writeFileSync(path.join(repo, file), "uncommitted edit\n");
    const key = token();
    const config = loadConfig({ env: { JAI_RUNTIME_ROOT: dir, JAI_DEMO_GITHUB_TOKEN: key } });
    config.fleet = { demo: { repository, base } };
    const fleet = new FleetService(config, new FleetState(config));
    const { id: nodeId } = fleet.createNode({ name: "Test", agent: "fixture", tools: ["node"], template: "general" });
    const credential = token();
    fleet.pair(nodeId, { credential, code: fleet.nodeAction(nodeId, "pairing", {}, "local", "remote").code });
    const { id } = await fleet.submit({ scenarioId, publishDemo: true });
    assert.equal(fleet.dashboard().jobs[0].sampleSource, undefined);
    const assignment = fleet.worker(nodeId, credential, "poll", {});
    assert.deepEqual(assignment.job.sampleSource, { file, content: "old\n" });
    assert.ok(!JSON.stringify(assignment).includes(key));
    fleet.worker(nodeId, credential, "complete", {
        id, claim: assignment.job.claim, status: "verified", patch, summary, body: "untrusted worker text"
    });
    return { fleet, id, key, base };
}

test("a verified sample opens a single PR with only the allowed file, even after a lost response", async t => {
    const { fleet, id, base, key } = await setup(t);
    const writes = [];
    let existing;
    fleet.publisher.fetcher = async (url, options) => {
        assert.equal(options.headers.authorization, "Bearer " + key);
        const root = "https://api.github.com/repos/" + repository;
        assert.ok(url.startsWith(root));
        const endpoint = url.slice(root.length);
        if (!endpoint) return Response.json({ full_name: repository, default_branch: "main", private: true });
        if (endpoint.startsWith("/pulls?")) return Response.json(existing ? [existing] : []);
        if (endpoint === "/git/ref/heads/main") return Response.json({ object: { sha: base } });
        const payload = JSON.parse(options.body);
        writes.push(endpoint);
        if (endpoint === "/git/refs") {
            assert.equal(payload.sha, base);
            assert.equal(payload.ref, "refs/heads/jai/eqeqeq-" + id);
            return Response.json({ object: { sha: base } });
        }
        if (endpoint === "/contents/" + file) {
            assert.equal(Buffer.from(payload.content, "base64").toString(), "new\n");
            assert.equal(payload.branch, "jai/eqeqeq-" + id);
            return Response.json({});
        }
        assert.equal(endpoint, "/pulls");
        assert.ok(!payload.body.includes("untrusted worker text"));
        assert.equal(payload.draft, true);
        assert.equal(payload.base, "main");
        existing = { number: 12, draft: true };
        throw new Error("Connection lost " + key);
    };
    const first = fleet.publishDemo(id);
    assert.equal((await fleet.publishDemo(id)).status, "publishing");
    assert.equal((await first).status, "failed");
    assert.ok(!JSON.stringify(fleet.dashboard()).includes(key));
    const result = await fleet.publishDemo(id);
    assert.equal(result.url, "https://github.com/owner/demo/pull/12");
    assert.deepEqual(await fleet.publishDemo(id), result);
    assert.deepEqual(writes, ["/git/refs", "/contents/" + file, "/pulls"]);
});

test("incomplete checks, unrelated files, public repositories and changed baselines cannot be published", async t => {
    const { fleet, id } = await setup(t);
    let publicRepo = true;
    const methods = [];
    fleet.publisher.fetcher = async (url, options) => {
        methods.push(options.method);
        if (url.includes("/pulls?")) return Response.json([]);
        if (url.endsWith("/heads/main")) return Response.json({ object: { sha: "different" } });
        return Response.json({ full_name: repository, private: !publicRepo, default_branch: "main" });
    };
    const job = fleet.store.data.jobs[0];
    const publish = result => fleet.publisher.publish({ ...job, result });
    assert.equal((await publish({ summary: { ...summary, checks: [] }, patch })).status, "failed");
    assert.equal((await publish({ summary, patch: patch.replaceAll("eqeqeq.js", "other.js") })).status, "failed");
    assert.equal((await fleet.publisher.publish({ ...job, demo: false, webhook: true })).status, "failed");
    assert.equal(methods.length, 0);
    assert.match((await fleet.publishDemo(id)).error, /private repository/);
    publicRepo = false;
    assert.match((await fleet.publishDemo(id)).error, /baseline/);
    assert.deepEqual(methods, ["GET", "GET", "GET", "GET"]);
    const waiting = await fleet.submit({ scenarioId });
    await assert.rejects(fleet.publishDemo(waiting.id), /verified demo/);
    assert.equal(fleet.dashboard().jobs[0].publication, undefined);
});
