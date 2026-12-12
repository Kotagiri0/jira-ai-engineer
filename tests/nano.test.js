import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { bubblewrapArgs, checkedPlan, planChecks, runCheck } from "../src/verification.js";
import { buildPlanMessages } from "../src/llm/prompts.js";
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
