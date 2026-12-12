import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { githubRepository, loadConfig } from "../src/config.js";
import { scanTicket } from "../src/policy/guard.js";
import { runScenario } from "../src/run.js";
import { ensureMirror, git } from "../src/workspace/manager.js";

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
    assert.equal(git(run.paths.workspace, ["config", "--get", "remote.origin.url"]).stdout.trim(), "https://github.com/team/project.git");
    assert.match(fs.readFileSync(path.join(run.paths.run_dir, run.pr.body), "utf8"), /team\/project/);
    git(config.repo.mirror_path, ["remote", "set-url", "origin", "https://github.com/other/project.git"]);
    assert.throws(() => ensureMirror(config, base), /does not match/);
});
