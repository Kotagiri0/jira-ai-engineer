import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { loadConfig } from "../src/config.js";
import { loadScenario, runTicket } from "../src/run.js";
import { ticketSource } from "../src/input.js";
import { atomicWriteJson, readJson, sha256 } from "../src/util/fsx.js";
import { installScenario } from "./holdout-scenario.mjs";

// Read the embedded JSON as data. Never load the archived page as executable code.
export function readArchive(html, report, only) {
    const json = html.match(/<script id="snapshot" type="application\/json">([^<]+)<\/script>/)?.[1];
    if (!json) throw Error("Missing archive JSON");
    const {details} = JSON.parse(json);
    const rows = report.results.filter(row => row.outcome === "verified");
    if (!rows.length || rows.length !== report.summary.reruns_including_example ||
        new Set(rows.map(r=>r.pr)).size !== rows.length ||
        Object.values(details).filter(r=>r.outcome==="verified").length !== rows.length) {
        throw Error("Incomplete or duplicate archive entries");
    }
    const records = rows.map(row=>{
        const run = details[row.run_id];
        const proof = row.recheck;
        if (!run || run.mode !== "live" || run.outcome !== "verified" || !run.diff ||
            run.run_id !== row.run_id || proof?.run_id !== row.run_id ||
            !isDeepStrictEqual(proof,run.recheck) || !isDeepStrictEqual(row.planned_files,run.planned_files) ||
            row.base !== run.base_sha || row.base !== proof.base || proof.commit !== run.pr?.commit ||
            sha256(run.diff) !== proof.patch_digest || run.approval?.patch_digest !== proof.patch_digest ||
            !/^[a-f0-9]{64}$/.test(proof.test_digest) || !proof.checks.length || proof.checks.some(c=>c.exit_code!==0)) {
            throw Error("Archive evidence mismatch for #"+row.pr);
        }
        return {...row,patch:run.diff};
    });
    if (only === undefined) return records;
    const ids = only.split(",");
    const selected = records.filter(r=>ids.includes(String(r.pr)));
    if (ids.length!==selected.length) throw Error("Select unique verified PR numbers from the archive");
    return selected;
}

export function replayConfig(env) {
    const runner = env.JAI_RUNNER ?? "docker";
    if (!["docker","bubblewrap"].includes(runner)) throw Error("Archive replay requires Docker or Bubblewrap");
    return loadConfig({env:{JAI_RUNNER:runner,JAI_MIRROR_PATH:env.JAI_MIRROR_PATH,JAI_RUNTIME_ROOT:env.JAI_RUNTIME_ROOT,
        LLM_MODE:"fixture",GITHUB_MODE:"local",SIE_ENABLED:"0",JAI_STRATEGY:"lexical"}});
}

async function replay(config,batch,record) {
    const {pr,base,patch,planned_files:files,recheck}=record;
    const batchName=path.basename(batch);
    const id="case-archive-"+pr;
    const scoped={...config,root:batch,varRoot:batch,replay:id,tmpRoot:path.join(batch,"tmp"),runsRoot:path.join(batch,"runs"),
        workspace:{...config.workspace,root:path.join(batch,"workspaces")},llm:{...config.llm,max_repair_cycles:0}};
    let source,checks;
    if (pr===21332) {
        source=await ticketSource(config,{ticketFile:path.join(config.root,"examples/comments.json"),profile:"comments"});
        checks=readJson(path.join(config.root,"fixtures/comments.json")).plan.checks;
    } else {
        const name=record.group==="Original ten"?"holdout":"fresh";
        const dataset=readJson(path.join(config.root,"benchmarks","eslint-"+name+".json"));
        const ticket=dataset.find(t=>t.pr===pr);
        if (!ticket || ticket.base!==base) throw Error("Benchmark base mismatch");
        installScenario({config,batch,batchName,dataset},ticket,id);
        source=loadScenario(scoped,id);
        checks=[{criterion:"AC1",check:"regression"},{criterion:"AC1",check:"upstream"}];
    }
    const scenario=source.prepare?source.prepare():source.scenario;
    if (scenario?.repo.base_sha!==base) throw Error("Unexpected replay base");
    if (source.prepare) source.prepare=()=>scenario;
    scenario.branch_prefix="jai/"+batchName+"-"+pr;
    const plan={summary:"Replay verified patch for #"+pr,files,steps:["Apply archived diff and rerun checks"],checks};
    atomicWriteJson(path.join(batch,"fixtures",id+".json"),{patch,plan});
    const run=await runTicket(scoped,id,source);
    if(run.outcome!=="verified")throw Error(run.blocked_reason??"Verification failed");
    const names=run.checks.after.map(c=>c.name).sort();
    if (run.mode!=="fixture" || run.sie.status!=="disabled" || run.base_sha!==base ||
        run.test_digest!==recheck.test_digest || run.patch.digest!==recheck.patch_digest ||
        !isDeepStrictEqual(names,recheck.checks.map(c=>c.name).sort())) throw Error("Replay differs from archived proof");
    const outcomes=list=>list.map(({name,expected,exit_code})=>({name,expected,exit_code}));
    return {pr,original_run:record.run_id,run_id:run.run_id,base,patch_digest:run.patch.digest,test_digest:run.test_digest,
        before:outcomes(run.checks.before),after:outcomes(run.checks.after),verified:true};
}

async function main(){
    const {values}=parseArgs({options:{only:{type:"string"}}});
    const config=replayConfig(process.env);
    const docs=path.join(config.root,"docs");
    const records=readArchive(fs.readFileSync(path.join(docs,"nano-review.html"),"utf8"),readJson(path.join(docs,"nano-results.json")),values.only);
    fs.mkdirSync(config.varRoot,{recursive:true});
    const batch=fs.mkdtempSync(path.join(config.varRoot,"archive-"));
    fs.mkdirSync(path.join(config.root,".work"),{recursive:true});
    fs.symlinkSync(path.join(config.root,".work"),path.join(batch,".work"),"dir");
    console.error("Evidence: "+path.basename(batch));
    const report={mode:"fixture",runner:config.checks.runner,sie:"disabled",requested:records.length,verified:0,results:[]};
    for (const record of records) {
        try {
            report.results.push(await replay(config,batch,record));
            report.verified++;
            console.error("#"+record.pr+" verified");
        } catch (error) {
            report.results.push({pr:record.pr,verified:false,error:error.message});
            console.error("#"+record.pr+" failed: "+error.message);
            process.exitCode=1;
        }
        atomicWriteJson(path.join(batch,"results.json"),report);
    }
    console.log(JSON.stringify(report,null,2));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
