import fs from "node:fs";
import path from "node:path";
import { sha256 } from "./util/fsx.js";
import { scrubbedEnv } from "./util/secrets.js";
import { git, runProcess } from "./workspace/manager.js";
import { PolicyError } from "./policy/guard.js";
import { validatePlan } from "./llm/provider.js";

// Linux/Alpine alternative for runners without a Docker daemon. Only the
// checked-out revision, its dependency cache and system binaries are visible.
export function bubblewrapArgs(worktree, check) {
    const args = ["--unshare-all","--unshare-user","--disable-userns","--new-session",
        "--die-with-parent","--cap-drop","ALL","--clearenv","--setenv","HOME","/tmp",
        "--setenv","PATH","/usr/bin:/bin","--setenv","NODE_ENV","test",
        "--ro-bind","/usr","/usr","--ro-bind","/bin","/bin","--ro-bind","/lib","/lib",
        "--proc","/proc","--dev","/dev","--size","67108864","--tmpfs","/tmp",
        "--ro-bind",fs.realpathSync(worktree),"/repo"];
    const modules = path.join(worktree,"node_modules");
    if (fs.lstatSync(modules,{throwIfNoEntry:false})?.isSymbolicLink()) {
        const target = fs.readlinkSync(modules);
        const source = fs.realpathSync(modules);
        const cachePath = /\/\.work\/deps\/[0-9a-f]{16}\/node_modules$/;
        if (!path.isAbsolute(target) || !cachePath.test(target) ||
            !/\/deps\/[0-9a-f]{16}\/node_modules$/.test(source)) {
            throw new PolicyError("Unexpected dependency mount.","ISOLATION_REQUIRED");
        }
        args.push("--ro-bind",source,target);
    }
    return [...args,"--remount-ro","/","--chdir","/repo","--","/bin/sh","-ec",
        'ulimit -u 128; ulimit -t 120; exec "$@"',"check",check.cmd,...check.args];
}

export function runCheck(config, check, worktree) {
    const env = {...scrubbedEnv(), HOME:worktree};
    const timeoutMs = check.timeout_ms ?? config.checks.timeout_ms;
    if (config.checks.runner === "bubblewrap") {
        if (process.platform !== "linux" || !process.getuid()) {
            throw new PolicyError("Bubblewrap requires a non-root Linux user.","ISOLATION_REQUIRED");
        }
        const result = runProcess("bwrap",bubblewrapArgs(worktree,check),{
            cwd:worktree,env:{PATH:"/usr/bin:/bin"},timeoutMs
        });
        if ((result.code === null && !result.timedOut) || /^bwrap:/m.test(result.stderr)) {
            throw new PolicyError("Unable to isolate checks with Bubblewrap. "+result.stderr.slice(-400),"ISOLATION_REQUIRED");
        }
        return result;
    }
    if (config.checks.runner === "docker") {
        const name = "jai-" + sha256(worktree + Date.now()).slice(0,16);
        // A non-root owner can read files created under the deployer's umask 077.
        const user = process.getuid?.() ? process.getuid()+":"+process.getgid() : "65534:65534";
        const args = ["run","--rm","--pull=never","--name",name,"--network=none","--read-only",
            "--cap-drop=ALL","--security-opt=no-new-privileges","--user",user,
            "--memory=1g","--pids-limit=128","--cpus=2","--tmpfs","/tmp:rw,noexec,nosuid,size=64m",
            "--mount","type=bind,src=" + fs.realpathSync(worktree) + ",dst=/repo,readonly",
            "-e","HOME=/tmp","-e","NODE_ENV=test","-w","/repo"];
        const modules = path.join(worktree,"node_modules");
        if (fs.lstatSync(modules,{throwIfNoEntry:false})?.isSymbolicLink()) {
            // The benchmark and deployment may each use a symlink to the shared cache.
            const target = fs.readlinkSync(modules);
            if (!path.isAbsolute(target)) throw new Error("Expected an absolute dependency cache path.");
            args.push("--mount","type=bind,src=" + fs.realpathSync(modules) + ",dst=" + target + ",readonly");
        }
        args.push("node:24-bookworm-slim",check.cmd,...check.args);
        const result = runProcess("docker",args,{cwd:worktree,env:scrubbedEnv(),timeoutMs});
        if (result.code === null && !result.timedOut) throw new Error("Could not start Docker. Live checks require a local Docker engine.");
        if (result.timedOut) runProcess("docker",["rm","-f",name],{cwd:worktree,timeoutMs:10000});
        return result;
    }
    if (config.llm.mode !== "fixture" || config.checks.runner !== "native") {
        throw new PolicyError("Live patch execution requires an isolated Docker or Bubblewrap runner.","ISOLATION_REQUIRED");
    }
    return runProcess(check.cmd,check.args,{cwd:worktree,env,timeoutMs});
}

export function testDigest(worktree, scenario) {
    const files = [...Object.keys(scenario.harness_files), ...(scenario.examples ? [".jai/cases.json"] : []),
        ...scenario.checks.flatMap(c=>c.args.filter(arg=>arg.startsWith("tests/")))];
    return sha256(JSON.stringify([scenario.checks,files.map(file=>{
        const target = path.join(worktree,file);
        if (!fs.lstatSync(target).isFile()) throw new PolicyError("Unexpected test file type.","TEST_CHANGED");
        return [file,sha256(fs.readFileSync(target))];
    })]));
}

export function planChecks(scenario) {
    const checkKinds = new Set();
    const checkMap = {};
    for (const c of scenario.checks) {
        const kind = c.kind ?? (c.name.includes("upstream") || c.name.includes("original") ?
            "upstream" : c.name.includes("adjacent") ? "adjacent" : "regression");
        checkKinds.add(kind);
        if (c.criterion) (checkMap[c.criterion] ??= []).push(kind);
    }
    return {checkKinds:[...checkKinds],checkMap};
}

export function checkedPlan(raw, ticket, shortlist, limit, scenario) {
    const plan = validatePlan(raw);
    if (plan.files.length > limit || new Set(plan.files).size !== plan.files.length ||
        plan.files.some(file=>!shortlist.some(c=>c.path===file))) {
        throw new PolicyError("Plan targets outside the editable shortlist.","PLAN_DENIED");
    }
    const ids = ticket.acceptance_criteria.map((_,i)=>"AC"+(i+1));
    const {checkKinds,checkMap} = planChecks(scenario);
    for (const c of plan.checks) {
        const index = ticket.acceptance_criteria.indexOf(c.criterion);
        if (index >= 0) c.criterion = ids[index];
        if (!ids.includes(c.criterion) || !(checkMap[c.criterion] ?? checkKinds).includes(c.check)) {
            throw new Error("Unrecognized criterion or check in plan. Expected " + ids.join(", ") + " with matching checks.");
        }
    }
    if (ids.some(id=>!plan.checks.some(c=>c.criterion===id))) throw new Error("Incomplete criterion coverage.");
    return plan;
}

export function evaluate(ticket, scenario, before, after) {
    return ticket.acceptance_criteria.map((description,i)=>{
        const id = "AC"+(i+1);
        const explicit = scenario.checks.filter(c=>c.criterion === id).map(c=>c.name);
        // Existing suites are aggregate evidence. Do not invent per-assertion results.
        const names = explicit.length ? explicit : scenario.checks.filter(c=>c.expect_after).map(c=>c.name);
        const passed = names.length > 0 && names.every(name => after.some(c=>c.name===name && c.status==="verified"));
        return {id,description,scope:explicit.length?"example":"suite",checks:names,
            baseline:before.filter(c=>names.includes(c.name)).map(c=>c.exit_code),
            status:passed?"passed":after.length?"failed":"pending"};
    });
}

export function readContext(worktree,plan,shortlist,expand=false) {
    // Share a fixed prompt budget across the selected files. A single long
    // rule can use the whole budget, including functions near the end.
    const allowance = Math.floor((expand ? 96000 : 56000) / plan.files.length);
    return plan.files.map(file=>{
        const content = git(worktree,["show","HEAD:"+file]).stdout;
        if (content.length<=allowance) return {path:file,content,truncated:false,start:1};
        const lines = content.split("\n");
        const line = shortlist.find(c=>c.path===file).line_start;
        const anchor = lines.slice(0,Math.max(0,line-1)).reduce((n,s)=>n+s.length+1,0);
        const offset = Math.max(0,Math.min(content.length-allowance,anchor-Math.floor(allowance/3)));
        const start = offset===0 ? 0 : content.lastIndexOf("\n",offset-1)+1;
        return {path:file, content:content.slice(start,start+allowance),truncated:true,
            start:content.slice(0,start).split("\n").length};
    });
}
