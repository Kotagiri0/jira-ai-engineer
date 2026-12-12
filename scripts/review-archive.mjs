import fs from "node:fs";
import { sha256 } from "../src/util/fsx.js";
import { redact } from "../src/util/secrets.js";
import { pathToFileURL } from "node:url";

export function renderArchive(records) {
    const rows = [], details = Object.create(null);
    const groups = new Map();
    for (const {run,group,label,recheck,test_digest} of records) {
        const {run_id,ticket,stage,outcome,mode,runner,sie,elapsed_ms,adapter} = run;
        if (!/^[\w-]+$/.test(run_id) || details[run_id] || run.paths || outcome==="in_progress") {
            throw new Error("Provide completed, distinct, redacted review records only.");
        }
        if (outcome==="verified" && (!run.diff || sha256(run.diff)!==run.approval?.patch_digest ||
            !run.checks.some(c=>c.phase==="before" && c.expected==="fail" && c.exit_code===1) ||
            !run.checks.some(c=>c.phase==="after") ||
            run.checks.some(c=>c.status!=="verified" || c.timed_out || (c.phase==="after" && c.exit_code!==0)) ||
            run.checks.some(c=>c.phase==="before" && !run.checks.some(after=>after.phase==="after" && after.name===c.name)))) {
            throw new Error("Incomplete verification evidence for "+run_id);
        }
        if (recheck) {
            const names = run.checks.filter(c=>c.phase==="after").map(c=>c.name).sort();
            if (outcome!=="verified" || recheck.run_id!==run_id || recheck.commit!==run.pr?.commit ||
                recheck.base!==run.base_sha || recheck.patch_digest!==run.approval.patch_digest ||
                !test_digest || recheck.test_digest!==test_digest || recheck.checks.some(c=>c.exit_code!==0) ||
                JSON.stringify(names)!==JSON.stringify(recheck.checks.map(c=>c.name).sort())) {
                throw new Error("Mismatched rerun evidence for "+run_id);
            }
        }
        if(group){
            const g=groups.get(group) ?? {verified:0,total:0};
            g.total++;
            g.verified+=Number(outcome==="verified");
            groups.set(group,g);
        }
        rows.push({run_id,key:label || ticket.key,title:group ? ticket.description : ticket.title,
            issue:run.blocked_reason?.startsWith("EXDEV:") ? "Setup" : run.blocked_reason?.includes("LLM HTTP 402") ? "HTTP 402" : null,
            stage,outcome,mode,runner,sie:sie.status,elapsed_ms,adapter:group || adapter});
        details[run_id]={...run,recheck};
    }
    if(!rows.length)throw new Error("Empty review archive.");
    const totals = Array.from(groups,([group,g])=>[group+" · verified",g.verified+" / "+g.total]);
    if(groups.size>1) {
        const all=[...groups.values()];
        totals.unshift(["Benchmark · verified",all.reduce((a,g)=>a+g.verified,0)+" / "+all.reduce((a,g)=>a+g.total,0)]);
    }
    const cohort = records.filter(record=>record.group);
    const setup = cohort.filter(({run})=>run.blocked_reason?.startsWith("EXDEV:")).length;
    const note = cohort.length ? `${cohort.length} assigned · ${cohort.filter(({run})=>run.llm).length} reached the model stage · ${setup} stopped at cache setup. Examples and retries are excluded from these totals.` : "";
    const snapshot=JSON.stringify({rows,details,totals,note},(_,v)=>typeof v==="string"?redact(v):v).replaceAll("<","\\u003c");
    return fs.readFileSync(new URL("../src/review.html",import.meta.url),"utf8")
        .replace('type="application/json">null</script>',()=>'type="application/json">'+snapshot+'</script>');
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
    process.stdout.write(renderArchive(JSON.parse(fs.readFileSync(0,"utf8"))));
}
