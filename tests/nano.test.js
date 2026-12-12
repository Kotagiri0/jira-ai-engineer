import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { renderArchive } from "../scripts/review-archive.mjs";
import { sha256 } from "../src/util/fsx.js";
import { cacheModules, git } from "../src/workspace/manager.js";
import { readContext, bubblewrapArgs, checkedPlan, planChecks, runCheck } from "../src/verification.js";
import { buildPlanMessages, buildPatchMessages } from "../src/llm/prompts.js";
import { loadConfig } from "../src/config.js";
import { compileProfile } from "../src/input.js";

test("the plan schema enumerates actual criterion IDs, available checks and retrieved sources",()=>{
    const read = file=>JSON.parse(fs.readFileSync(new URL("../"+file,import.meta.url)));
    const ticket=read("examples/comments.json");
    const scenario=compileProfile(read("profiles/comments.json"),ticket);
    const plan=read("fixtures/comments.json").plan;
    const candidates=[{path:plan.files[0],snippet:"example",line_start:1}];
    const {schema,messages}=buildPlanMessages({ticket,candidates,tools:[],snippets:[],maxFiles:5,...planChecks(scenario)});
    const check=schema.properties.checks.items.properties;
    assert.deepEqual(check.criterion.enum,["AC1","AC2","AC3","AC4"]);
    assert.deepEqual(schema.properties.files.items.enum,plan.files);
    assert.deepEqual(planChecks({checks:[{name:"historical-regression"},{name:"original-rule-suite"}]}).checkKinds,
        ["regression","upstream"]);
    assert.match(messages[1].content,/AC3 \[adjacent\]/);
    plan.checks[2].check="regression";
    assert.throws(()=>checkedPlan(plan,ticket,candidates,5,scenario),/matching checks/);
});

test("Bubblewrap isolates the process, clears credentials and rejects arbitrary dependency mounts", t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"jai-mount-"));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    const check={cmd:"node",args:[".jai/regression.cjs","a; echo broken"]};
    const args=bubblewrapArgs(cwd,check);
    for(const flag of ["--unshare-all","--disable-userns","--clearenv","--die-with-parent","--remount-ro"]) {
        assert.ok(args.includes(flag));
    }
    assert.equal(args.includes("--share-net"),false);
    assert.equal(args.includes("--bind"),false);
    assert.deepEqual(args.slice(-3),[check.cmd,...check.args]);
    assert.deepEqual(args.slice(args.indexOf(fs.realpathSync(cwd))-1,args.indexOf(fs.realpathSync(cwd))+2),
        ["--ro-bind",fs.realpathSync(cwd),"/repo"]);
    fs.symlinkSync(os.tmpdir(),path.join(cwd,"node_modules"));
    assert.throws(()=>bubblewrapArgs(cwd,check),/dependency mount/);
});

test("unknown runners never execute a live patch natively",()=>{
    const config=loadConfig({env:{LLM_MODE:"live",JAI_RUNNER:"other"}});
    assert.throws(()=>runCheck(config,{cmd:"node",args:["--version"]},process.cwd()),/isolated/);
});

test("across cache mounts only a complete tree is published, retaining npm symlinks", t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"jai-cache-"));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    const src=path.join(cwd,"source"),dest=path.join(cwd,"target");
    fs.mkdirSync(path.join(src,".bin"),{recursive:true});
    fs.writeFileSync(path.join(src,"tool"),"executable");
    fs.symlinkSync("../tool",path.join(src,".bin","tool"));
    const rename=fs.renameSync;
    t.mock.method(fs,"renameSync",(from,to)=>{
        if(from===src) throw Object.assign(new Error("separate volumes"),{code:"EXDEV"});
        assert.equal(fs.readFileSync(path.join(from,".bin","tool"),"utf8"),"executable");
        assert.ok(!fs.existsSync(dest));
        return rename(from,to);
    });
    cacheModules(src,dest);
    assert.equal(fs.readlinkSync(path.join(dest,".bin","tool")),"../tool");
    assert.deepEqual(fs.readdirSync(cwd).sort(),["source","target"]);
});

test("one long selected file uses the shared context budget and includes the tail", t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"jai-source-"));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    const file="rule.js";
    const content="// boilerplate\n".repeat(3400)+"function removeBinding() {}";
    fs.writeFileSync(path.join(cwd,file),content);
    git(cwd,["init","--quiet"]);git(cwd,["add",file]);
    git(cwd,["-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","Base"]);
    fs.writeFileSync(path.join(cwd,file),"unverified edits");
    const [context]=readContext(cwd,{files:[file]},[{path:file,line_start:1}]);
    assert.equal(context.content,content);
    assert.equal(context.truncated,false);
    const prompt=buildPatchMessages({ticket:{},files:[context],plan:{steps:[]},exactEdits:true,
        reproduction:"FAIL trailing comma",maxBytes:20000});
    assert.match(prompt.messages[1].content,/FAIL trailing comma/);
    assert.match(prompt.messages[1].content,/function removeBinding/);
});

test("offline review rejects tampered evidence and displays untrusted ticket text as data",()=>{
    const record={label:"Example",group:"Batch",run:{run_id:"run-1",mode:"live",ticket:{key:"A-1",description:"</script><img src=x>"},
        outcome:"verified",sie:{status:"disabled"},diff:"change",approval:{patch_digest:sha256("change")},
        checks:[{phase:"before",expected:"fail",exit_code:1,status:"verified"},{phase:"after",exit_code:0,status:"verified"}]}};
    const html=renderArchive([record]);
    assert.ok(!html.includes("</script><img"));
    const data=JSON.parse(html.split('type="application/json">')[1].split("</script>")[0]);
    assert.equal(data.details["run-1"].ticket.description,record.run.ticket.description);
    assert.deepEqual(data.totals,[["Batch · verified","1 / 1"]]);
    assert.throws(()=>renderArchive([record,record]),/distinct/);
    record.run.diff="changed";
    assert.throws(()=>renderArchive([record]),/Incomplete/);
});

import { runBatch } from "../src/batch.js";

test("account failures preserve the denominator and stop the serial queue immediately",async()=>{
    for (const status of [401,402,403]) {
        const started = [];
        const {results,halt}=await runBatch([{pr:1},{pr:2},{pr:3}],1,async({pr})=>{
            started.push(pr);
            return {pr,verification:{provider_failure:{status,kind:"http"}}};
        });
        assert.deepEqual(started,[1]);
        assert.equal(halt.status,status);
        assert.deepEqual(results.map(r=>r.skipped?.pr),[undefined,1,1]);
    }
});

test("in-flight work finishes after a 402 while unstarted cases stay skipped",async()=>{
    const started = [];
    let snapshot;
    const {results}=await runBatch([{pr:1},{pr:2},{pr:3}],2,async({pr})=>{
        started.push(pr);
        if (pr===1) return {pr,verification:{provider_failure:{status:402,kind:"http"}}};
        await new Promise(resolve=>setImmediate(resolve));
        return {pr,verification:{outcome:"verified"}};
    },(_,progress)=>{snapshot=progress});
    assert.deepEqual(started,[1,2]);
    assert.deepEqual(snapshot,results);
    assert.equal(results[1].verification.outcome,"verified");
    assert.equal(results[2].skipped.status,402);
});

test("an isolated task error does not cancel the rest of the batch",async()=>{
    const {results,halt}=await runBatch([{pr:1},{pr:2}],1,async({pr})=>{
        if (pr===1) throw Error("unavailable revision");
        return {pr};
    });
    assert.equal(halt,null);
    assert.equal(results[0].error,"unavailable revision");
    assert.equal(results[1].pr,2);
});

import { OpenAICompatibleProvider } from "../src/llm/provider.js";

test("both 402 response forms stop the batch without a retry or another model call",async t=>{
    for(const embedded of [false,true]) {
        const mock=t.mock.method(globalThis,"fetch",async()=>embedded
            ? Response.json({error:{code:"402",message:"private"}})
            : new Response("private",{status:402}));
        const provider=new OpenAICompatibleProvider({base_url:"https://example.test",api_key:"test",model:"example"});
        const {results,halt}=await runBatch([{pr:1},{pr:2}],1,async({pr})=>{
            try { await provider.plan({messages:[],schema:{}}); }
            catch({status,kind}) {return {pr,verification:{provider_failure:{status,kind}}};}
        });
        assert.equal(mock.mock.callCount(),1);
        assert.equal(halt.status,402);
        assert.equal(results[1].skipped.status,402);
        assert.ok(!JSON.stringify(results).includes("private"));
        mock.mock.restore();
    }
});

test("reruns must match the verified diff, test digest, commit and check list",()=>{
    const run={run_id:"run",ticket:{key:"A-1"},outcome:"verified",sie:{status:"disabled"},diff:"diff",base_sha:"base",
        pr:{commit:"commit"},approval:{patch_digest:sha256("diff")},checks:[
            {name:"rule",phase:"before",expected:"fail",exit_code:1,status:"verified"},
            {name:"rule",phase:"after",exit_code:0,status:"verified"}]};
    const recheck={run_id:"run",base:"base",commit:"commit",patch_digest:sha256("diff"),test_digest:"tests",checks:[{name:"rule",exit_code:0}]};
    const record={run,recheck,test_digest:"tests"};
    assert.ok(renderArchive([record]).includes('"recheck":{'));
    for(const changes of [{commit:"other"},{test_digest:"other"},{patch_digest:"other"},{checks:[]},{checks:[{name:"rule",exit_code:1}]}]){
        assert.throws(()=>renderArchive([{...record,recheck:{...recheck,...changes}}]),/Mismatched/);
    }
    run.checks[1].exit_code=1;
    assert.throws(()=>renderArchive([record]),/Incomplete/);
});
