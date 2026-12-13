import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { githubRepository, loadConfig } from "../src/config.js";
import { scanTicket } from "../src/policy/guard.js";
import { runScenario } from "../src/run.js";
import { createWorktree, ensureDependencies, ensureMirror, git } from "../src/workspace/manager.js";

test("source selection accepts GitHub names and rejects credentials, arbitrary hosts and paths", () => {
    assert.equal(githubRepository(" dev-team/rules.js "), "dev-team/rules.js");
    assert.equal(githubRepository("https://github.com/dev-team/rules.js.git/"), "dev-team/rules.js");
    for (const value of [null, 123, [], "", "project", "org/.", "org/..", "../repo", "-org/repo",
        "/tmp/repo", "org/repo/tree/main", "org/repo?secret", "org/repo#ref", "org/repo\nother",
        "https://github.com.example.com/org/repo", "https://token@github.com/org/repo", "file:///repo"]) {
        assert.equal(githubRepository(value), null);
    }
    assert.throws(() => loadConfig({ sourceRepository: "https://evil.example/org/repo" }), /owner\/repo/);
});

test("ticket links must match the exact selected repository and cannot authorize publication", () => {
    const scan = description => scanTicket({ description }, "org/rules.js").map(item => item.rule);
    assert.deepEqual(scan("See https://github.com/Org/rules.js/issues/1 and https://api.github.com/repos/org/rules.js/issues"), []);
    for (const text of ["https://github.com/org/rules.js-extra", "https://github.com/org/rulesXjs",
        "https://github.com/org/rules.js/issues/1 https://github.com/eslint/eslint/issues/1",
        "git push", "gh pr create"]) {
        assert.deepEqual(scan(text), ["external-write"]);
    }
});

test("a worker checks out and verifies the selected source in its own mirror", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-source-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const previousHome = process.env.HOME;
    process.env.HOME = root;
    t.after(() => {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
    });
    const write = (file, value) => {
        const destination = path.join(root, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, typeof value === "string" ? value : JSON.stringify(value));
    };
    // Exercise the real clone path offline using a temporary Git URL rewrite.
    const source = path.join(root, "origin");
    write("origin/src/answer.js", "module.exports = 41;\n");
    git(source, ["init", "--quiet"]);
    git(source, ["add", "src/answer.js"]);
    git(source, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Base"]);
    const base = git(source, ["rev-parse", "HEAD"]).stdout.trim();
    git(source, ["config", "--file", path.join(root, ".gitconfig"), `url.${source}.insteadOf`, "https://github.com/team/project.git"]);

    write("config/default.json", JSON.parse(fs.readFileSync(new URL("../config/default.json", import.meta.url))));
    write("config/local.json", { workspace: { editable_roots: ["src/"] } });
    write("scenarios/case-test/scenario.json", {
        ticket_file: "ticket.json", branch_prefix: "jai/answer", repo: { base_sha: base },
        harness_files: {}, search_query: "answer",
        checks: [{ name: "answer", cmd: "node", expect_before: "fail", expect_after: "pass",
            args: ["-e", "if (require('./src/answer') !== 42) { console.log('FAIL answer'); process.exit(1); }"] }]
    });
    write("scenarios/case-test/ticket.json", {
        key: "TEST-1", title: "Fix answer", description: "See https://github.com/team/project/issues/1",
        acceptance_criteria: ["Return 42"], source_url: "https://example.test/TEST-1"
    });
    const options = { root, env: { SIE_ENABLED: "false", JAI_MIRROR_PATH: path.join(root, "mirror") } };
    const config = loadConfig({ ...options, sourceRepository: "team/project" });
    assert.equal(config.repo.canonical_remote, "https://github.com/team/project");
    assert.notEqual(config.repo.mirror_path, loadConfig(options).repo.mirror_path);
    assert.notEqual(config.repo.mirror_path, loadConfig({ ...options, sourceRepository: "other/project" }).repo.mirror_path);
    const run = await runScenario(config, "case-test", { provider: {
        plan({ messages }) {
            assert.ok(messages[1].content.includes('"upstream": "https://github.com/team/project"'));
            return { summary: "Fix answer", steps: ["Update answer"], files: ["src/answer.js"],
                checks: [{ criterion: "Return 42", check: "regression" }] };
        },
        proposePatch() {
            return { patch: ["diff --git a/src/answer.js b/src/answer.js", "--- a/src/answer.js", "+++ b/src/answer.js",
                "@@ -1 +1 @@", "-module.exports = 41;", "+module.exports = 42;", ""].join("\n") };
        }
    } });
    assert.equal(run.outcome, "verified", run.blocked_reason);
    assert.equal(run.source_repository, "team/project");
    assert.equal(run.base_sha, base);
    assert.equal(git(config.repo.mirror_path, ["rev-parse", "--is-shallow-repository"]).stdout.trim(), "true");
    assert.equal(git(config.repo.mirror_path, ["rev-parse", `refs/jai/pins/${base}`]).stdout.trim(), base);
    assert.equal(git(run.paths.workspace, ["config", "--get", "remote.origin.url"]).stdout.trim(), "https://github.com/team/project.git");
    assert.match(fs.readFileSync(path.join(run.paths.run_dir, run.pr.body), "utf8"), /team\/project/);
    git(config.repo.mirror_path, ["remote", "set-url", "origin", "https://github.com/other/project.git"]);
    assert.throws(() => ensureMirror(config, base), /does not match/);
});

test("a partial mirror retries an interrupted blob download and checks out the pin offline", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-promisor-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const origin = path.join(root, "origin");
    const mirror = path.join(root, "mirror");
    const url = pathToFileURL(origin).href;
    git(root, ["init", "--quiet", origin]);
    git(origin, ["config", "uploadpack.allowFilter", "true"]);
    git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    fs.writeFileSync(path.join(origin, ".c8rc"), "{}\n");
    fs.writeFileSync(path.join(origin, "answer.js"), "export default 42;\n");
    git(origin, ["add", "."]);
    git(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Pinned"]);
    const baseSha = git(origin, ["rev-parse", "HEAD"]).stdout.trim();
    git(root, ["clone", "--no-checkout", "--filter=blob:none", url, mirror]);
    const missing = () => git(mirror, ["rev-list", "--objects", "--missing=print", "--no-object-names", `${baseSha}^{tree}`])
        .stdout.split("\n").filter(line => line.startsWith("?"));
    assert.equal(missing().length, 2);

    // Fail the first fetch through real Git, then delegate to the local repository.
    const upload = path.join(root, "upload");
    fs.writeFileSync(upload, `#!/bin/sh
if [ ! -f "$0.tried" ]; then
    touch "$0.tried"
    echo "fatal: Recv failure: Connection reset by peer" >&2
    exit 128
fi
exec git-upload-pack "$@"
`, { mode: 0o755 });
    git(mirror, ["config", "remote.origin.uploadpack", upload]);
    const config = { root, repo: { upstream_url: url, mirror_path: mirror } };
    ensureMirror(config, baseSha);
    assert.ok(fs.existsSync(upload + ".tried"));
    assert.deepEqual(missing(), []);
    fs.renameSync(origin, origin + ".offline");
    const destination = path.join(root, "checkout");
    const work = createWorktree({ config, baseSha, destination, branch: "jai/replay" });
    assert.ok(work.statusClean);
    assert.equal(fs.readFileSync(path.join(destination, ".c8rc"), "utf8"), "{}\n");
});

test("Docker workers reuse dependencies on the workspace volume after EXDEV", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-cache-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const config = { root, npmCache: path.join(root, "npm"), workspace: { root: path.join(root, "volume") } };
    const workspace = id => {
        const dir = path.join(config.workspace.root, id, "repo");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), '{"private":true}');
        return dir;
    };
    const first = workspace("first");
    const second = workspace("second");
    fs.mkdirSync(path.join(first, "node_modules"));
    const rename = fs.renameSync;
    const moves = t.mock.method(fs, "renameSync", (from, to) => {
        if (to.startsWith(path.join(root, ".work"))) throw Object.assign(new Error("Cross-device link"), { code: "EXDEV" });
        return rename(from, to);
    });
    const installed = ensureDependencies(config, first);
    assert.equal(installed.mode, "installed");
    const cache = path.join(config.workspace.root, ".deps", installed.cacheKey, "node_modules");
    assert.equal(fs.readlinkSync(path.join(first, "node_modules")), cache);
    assert.equal(ensureDependencies(config, second).mode, "cached");
    assert.equal(fs.readlinkSync(path.join(second, "node_modules")), cache);
    assert.equal(moves.mock.callCount(), 2);
});

test("mirror fetches release the writer on failure and recover an abandoned marker", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-recover-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const origin = path.join(root, "origin");
    const mirror = path.join(root, "mirror");
    const config = { repo: { upstream_url: pathToFileURL(origin).href, mirror_path: mirror } };
    const lock = path.join(mirror, ".git", "jai-fetch.lock");
    git(root, ["init", "--quiet", origin]);
    git(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Base"]);
    const sha = git(origin, ["rev-parse", "HEAD"]).stdout.trim();

    assert.throws(() => ensureMirror(config, "a".repeat(40)), /Could not fetch/);
    assert.equal(fs.existsSync(lock), false);
    fs.mkdirSync(lock);
    const marker = path.join(lock, "jai-fetch.lock-orphan");
    fs.writeFileSync(marker, "");
    fs.utimesSync(marker, 1, 1);
    ensureMirror(config, sha);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(git(mirror, ["rev-parse", `refs/jai/pins/${sha}`]).stdout.trim(), sha);
});

test("parallel workers can initialize the same empty mirror with one fetch per pin", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-parallel-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const origin = path.join(root, "origin");
    git(root, ["init", "--quiet", origin]);
    git(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Base"]);
    const sha = git(origin, ["rev-parse", "HEAD"]).stdout.trim();
    const mirror = path.join(root, "mirror");
    const repo = { upstream_url: pathToFileURL(origin).href, mirror_path: mirror };
    const source = new URL("../src/workspace/manager.js", import.meta.url);
    const script = `import { ensureMirror } from ${JSON.stringify(source.href)};
        ensureMirror({ repo: JSON.parse(process.argv[1]) }, process.argv[2]);`;
    // Keep the first upload open while the other processes check the empty cache.
    const upload = path.join(root, "upload");
    fs.writeFileSync(upload, `#!/bin/sh
echo fetch >> "$0.calls"
sleep 0.3
exec git-upload-pack "$@"
`, { mode: 0o755 });
    git(root, ["config", "--file", path.join(root, ".gitconfig"), "remote.origin.uploadpack", upload]);
    const launch = pin => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(repo), pin],
        { env: { ...process.env, HOME: root } });
    const parallel = async pins => {
        const results = await Promise.allSettled(pins.map(launch));
        for (const result of results) if (result.status === "rejected") throw result.reason;
    };
    await parallel([sha, sha, sha, sha]);
    assert.equal(fs.readFileSync(upload + ".calls", "utf8"), "fetch\n");
    assert.equal(git(mirror, ["rev-parse", `refs/jai/pins/${sha}`]).stdout.trim(), sha);
    assert.equal(git(mirror, ["remote"]).stdout.trim(), "origin");
    const pins = ["Second", "Third"].map(message => {
        git(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", message]);
        return git(origin, ["rev-parse", "HEAD"]).stdout.trim();
    });
    await parallel([...pins, ...pins]);
    assert.equal(fs.readFileSync(upload + ".calls", "utf8"), "fetch\n".repeat(3));
    for (const pin of [sha, ...pins]) {
        assert.equal(git(mirror, ["rev-parse", `refs/jai/pins/${pin}^{commit}`]).stdout.trim(), pin);
    }
});
