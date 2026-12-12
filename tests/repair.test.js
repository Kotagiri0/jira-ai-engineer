import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, PROJECT_ROOT } from "../src/config.js";
import { reviewCommand } from "../src/publish.js";
import { RunStore } from "../src/state/store.js";
import { runScenario, searchWorkspace } from "../src/run.js";
import { git } from "../src/workspace/manager.js";

const scenarioId = "case-repair";
const target = "lib/rules/return-value.js";
const baseLine = "module.exports = () => 1;";

function patchFor(value) {
    return [
        `diff --git a/${target} b/${target}`,
        `--- a/${target}`,
        `+++ b/${target}`,
        "@@ -1 +1 @@",
        `-${baseLine}`,
        `+module.exports = () => ${value};`,
        ""
    ].join("\n");
}

function write(root, file, value) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, typeof value === "string" ? value : JSON.stringify(value));
}

function setup(t, repairPatch) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jai-repair-"));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const mirror = path.join(root, "mirror");
    write(mirror, target, baseLine + "\n");
    git(mirror, ["init", "--quiet"]);
    git(mirror, ["add", target]);
    git(mirror, ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "Base"]);
    const baseSha = git(mirror, ["rev-parse", "HEAD"]).stdout.trim();

    write(root, "config/default.json", fs.readFileSync(path.join(PROJECT_ROOT, "config/default.json"), "utf8"));
    write(root, `scenarios/${scenarioId}/ticket.json`, {
        key: "REPAIR-1",
        title: "Correct the rule's return value",
        description: "The rule returns the wrong value for the default input. Correct the result.",
        acceptance_criteria: ["The rule returns the expected value of three."],
        project: "Repair test",
        source_url: "https://example.test/tickets/REPAIR-1"
    });
    write(root, `scenarios/${scenarioId}/scenario.json`, {
        ticket_file: "ticket.json", branch_prefix: "jai/repair", repo: { base_sha: baseSha },
        search_query: "return-value module exports",
        harness_files: { ".jai/regression.cjs": "regression.cjs" },
        checks: [{
            name: "regression", cmd: "node", args: [".jai/regression.cjs"],
            expect_before: "fail", expect_after: "pass"
        }]
    });
    write(root, `scenarios/${scenarioId}/regression.cjs`, [
        `const value = require("../${target}")();`,
        'console.log(value === 3 ? "PASS expected return value" : "FAIL expected return value, got " + value);',
        "process.exitCode = Number(value !== 3);",
        ""
    ].join("\n"));
    write(root, `fixtures/${scenarioId}.json`, {
        plan: {
            summary: "Correct the rule's return value",
            files: [target],
            steps: ["Update the return value"],
            checks: [{ criterion: "AC1", check: "regression" }],
            risk: "Low"
        },
        patch: patchFor(2),
        repair_patch: repairPatch
    });
    const config = loadConfig({ root, env: { JAI_MIRROR_PATH: mirror, LLM_MODE: "fixture", SIE_ENABLED: "false" } });
    return { baseSha, config };
}

function readAttempt(run, attempt) {
    return JSON.parse(fs.readFileSync(path.join(run.paths.checks, `attempt-${attempt}.json`), "utf8"))[0];
}

test("rolls back a failing candidate and commits a passing retry", async t => {
    const { baseSha, config } = setup(t, patchFor(3));
    const run = await runScenario(config, scenarioId);
    assert.equal(run.outcome, "verified", run.blocked_reason);
    assert.equal(run.attempts, 2);
    assert.match(readAttempt(run, 1).stdout, /^FAIL expected return value, got 2/m);
    assert.equal(readAttempt(run, 1).status, "unexpected");
    assert.equal(readAttempt(run, 2).status, "verified");
    assert.equal(git(run.paths.workspace, ["rev-parse", "HEAD^"]).stdout.trim(), baseSha);
    assert.equal(git(run.paths.workspace, ["show", `HEAD:${target}`]).stdout, "module.exports = () => 3;\n");
    assert.equal(git(run.paths.workspace, ["status", "--porcelain"]).stdout, "");
    assert.equal(run.pr.state, "draft");
});

test("stops at the attempt budget with a clean worktree and no draft", async t => {
    const { baseSha, config } = setup(t, patchFor(4));
    const run = await runScenario(config, scenarioId);
    assert.equal(run.outcome, "failed");
    assert.match(run.blocked_reason, /exhausted the allowed patch attempts/);
    assert.equal(run.attempts, 1 + config.llm.max_repair_cycles);
    for (let attempt = 1; attempt <= run.attempts; attempt += 1) {
        assert.equal(readAttempt(run, attempt).exit_code, 1);
        assert.equal(readAttempt(run, attempt).status, "unexpected");
    }
    assert.equal(git(run.paths.workspace, ["rev-parse", "HEAD"]).stdout.trim(), baseSha);
    assert.equal(git(run.paths.workspace, ["status", "--porcelain"]).stdout, "");
    assert.equal(run.pr, null);
    assert.deepEqual(fs.readdirSync(run.paths.artifacts).filter(name => /^draft-pr\./.test(name)), []);
});

test("strict SIE failure stops before any patch or draft",async t=>{
    const {config}=setup(t,patchFor(3));
    config.requireSie=true;
    const run=await runScenario(config,scenarioId);
    assert.equal(run.outcome,"failed");
    assert.equal(run.attempts,0);
    assert.equal(run.sie.status,"disabled");
    assert.equal(run.pr,null);
});

test("replanning is recorded and repeated proposals reuse earlier evidence",async t=>{
    const {config}=setup(t,patchFor(2));
    const run=await runScenario(config,scenarioId);
    assert.ok(fs.existsSync(path.join(run.paths.artifacts,"replan.json")));
    assert.deepEqual(run.history.map(h=>h.category),["regression_persists","duplicate","duplicate"]);
    assert.equal(readAttempt(run,3).reused_from,1);
    assert.equal(run.pr,null);
});

test("a green baseline is not a verified repair",async t=>{
    const {config}=setup(t,patchFor(3));
    write(config.root,"scenarios/case-repair/regression.cjs",'console.log("PASS pre-existing")');
    const run=await runScenario(config,scenarioId);
    assert.equal(run.outcome,"failed");
    assert.match(run.blocked_reason,/already passes/);
    assert.equal(run.attempts,0);
    assert.equal(run.pr,null);
});

test("a change to the test harness is detected before accepting a patch",async t=>{
    const {config}=setup(t,patchFor(3));
    write(config.root,"scenarios/case-repair/regression.cjs",`
        if(require("../${target}")()===1){console.log("FAIL regression");process.exitCode=1}
        else require("node:fs").appendFileSync(__filename," ");
    `);
    const run=await runScenario(config,scenarioId);
    assert.equal(run.outcome,"blocked");
    assert.equal(run.pr,null);
    assert.match(run.blocked_reason,/evidence changed/);
});

test("review binds a decision to the exact preview and reconciles a lost GitHub response", async t => {
    const {config, baseSha} = setup(t, patchFor(3));
    const run = await runScenario(config, scenarioId);
    const store = new RunStore(config);
    config.github.allowed_repository = "team/eslint";
    config.github.base_branch = "demo";
    const options = {run: run.run_id};
    let connections = 0, pushes = 0, posts = 0, head, draft;
    const client = {
        push(data) { pushes++; head = data.commit; },
        api(url, body) {
            if (url === "repos/team/eslint") return {
                full_name:"team/eslint", fork:true, source:{full_name:"eslint/eslint"}, permissions:{push:true}
            };
            if (url.endsWith("/branches/demo")) return {commit:{sha:baseSha}};
            if (url.includes("/pulls?")) return draft ? [draft] : [];
            if (url.includes("/matching-refs/")) return [];
            if (url.includes("/branches/")) return {commit:{sha:head}};
            assert.equal(url, "repos/team/eslint/pulls");
            assert.equal(body.draft, true);
            assert.match(body.body, /Approved for draft publication only/);
            posts++;
            draft = {...body, state:"open", html_url:"https://example.test/42",
                head:{ref:body.head,sha:head,repo:{full_name:"team/eslint"}},
                base:{ref:body.base,sha:baseSha}};
            throw Error("Lost response");
        }
    };
    const review = (command, approve) => reviewCommand(config, command, {...options, approve}, () => {
        connections++;
        return client;
    });
    assert.throws(() => review("preview"), /Only verified live/);
    // Simulate live service metadata only within the disposable test store.
    store.updateRun(run.run_id, {mode:"live",runner:"docker",sie:{status:"ok"}});
    const {approval_id} = review("preview");
    assert.throws(() => review("publish",approval_id), /Explicit approval/);
    config.github.mode = "fork";
    assert.throws(() => review("publish","wrong"), /Explicit approval/);
    const file = path.join(run.paths.artifacts, "change.patch");
    const patch = fs.readFileSync(file);
    fs.appendFileSync(file,"changed");
    assert.throws(() => review("publish",approval_id), /Patch mismatch/);
    fs.writeFileSync(file,patch);
    const body = path.join(run.paths.artifacts, "draft-pr.md");
    fs.appendFileSync(body,"updated");
    assert.throws(() => review("publish",approval_id), /Explicit approval/);
    const renewed = review("preview").approval_id;
    assert.equal(connections,0);
    assert.throws(() => review("publish",renewed), /Lost response/);
    assert.equal(review("publish",renewed).url, draft.html_url);
    assert.equal(store.getRun(run.run_id).pr.url,draft.html_url);
    assert.equal(pushes,1);
    assert.equal(posts,1);
    assert.deepEqual(store.events(run.run_id).filter(e=>e.stage==="publication").map(e=>e.outcome),["failed","draft"]);
    assert.throws(() => review("reject"), /already recorded/);
});

test("rejection prevents publication even with the original approval digest", async t => {
    const {config} = setup(t,patchFor(3));
    const run = await runScenario(config, scenarioId);
    const store = new RunStore(config);
    Object.assign(config.github,{allowed_repository:"team/eslint",mode:"fork"});
    store.updateRun(run.run_id, {mode:"live",runner:"docker",sie:{status:"ok"}});
    const options = {run:run.run_id};
    options.approve = reviewCommand(config,"preview",options).approval_id;
    assert.equal(reviewCommand(config,"reject",options).status,"rejected");
    assert.throws(()=>reviewCommand(config,"publish",options,()=>assert.fail("Unexpected client")),/Only verified live/);
    assert.equal(store.getRun(run.run_id).approval.status,"rejected");
});

test("documentation finds its source and only editable candidates go to SIE", async t => {
    const {config} = setup(t,patchFor(3));
    const mirror = config.repo.mirror_path;
    write(mirror, "docs/src/rules/return-value.md", "An unusual sentinel");
    write(mirror, "lib/linter/example.js", "sentinel sentinel sentinel");
    git(mirror, ["add","docs","lib"]);
    Object.assign(config.sie,{enabled:true, base_url:"http://127.0.0.1:8080", retries:0});
    const requests = [];
    t.mock.method(globalThis,"fetch",async (url,params) => {
        requests.push({url,params});
        const {items} = JSON.parse(params.body);
        return Response.json({scores:items.map(item=>({item_id:item.id,score:0.72}))});
    });
    const {lexical,reranked} = await searchWorkspace(config,mirror,"sentinel");
    assert.equal(requests.length,1);
    assert.equal(requests[0].params.method,"POST");
    assert.match(requests[0].url,/\/v1\/score\//);
    const {items} = JSON.parse(requests[0].params.body);
    assert.equal(items.length,1);
    assert.ok(items[0].text.startsWith(target+"\n"));
    assert.deepEqual(new Set(lexical.rawPaths),new Set(["docs/src/rules/return-value.md","lib/linter/example.js"]));
    assert.equal(lexical.results[0].source_score,0);
    assert.ok(lexical.results[0].documentation_score>0);
    assert.equal(reranked.status,"ok");
    assert.equal(reranked.candidates[0].sie_score,0.72);
});
