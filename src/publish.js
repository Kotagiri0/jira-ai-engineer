import fs from "node:fs";
import path from "node:path";
import { sha256 } from "./util/fsx.js";
import { git,runProcess } from "./workspace/manager.js";
import { RunStore } from "./state/store.js";
import { PolicyError } from "./policy/guard.js";

function requireProof(condition, reason) {
    if (!condition) throw new PolicyError(reason,"PUBLICATION_DENIED");
}

export function preview(config, run) {
    const repo = config.github.allowed_repository;
    requireProof(/^([a-z0-9][a-z0-9-]*)\/[a-z0-9][a-z0-9_.-]*$/i.test(repo) &&
        repo.split("/")[0].toLowerCase() !== "eslint", "Configure an explicit team fork, never upstream.");
    const base = config.github.base_branch;
    requireProof(/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(base) && !base.includes(".."),"Invalid base branch.");
    requireProof(run.outcome==="verified" && run.pr?.state==="draft" && run.mode==="live" && run.sie?.status==="ok" &&
        run.runner==="docker" && ["pending","approved"].includes(run.approval?.status) &&
        run.criteria?.length && run.criteria.length===run.ticket.acceptance_criteria.length &&
        run.criteria.every(c=>c.status==="passed") &&
        run.checks?.before?.some(c=>c.expected==="fail") && run.checks?.after?.length &&
        [...run.checks.before,...run.checks.after].every(c=>c.status==="verified"),
        "Only verified live drafts with SIE and complete evidence are eligible.");
    const {commit,branch}=run.pr;
    requireProof(/^jai\/[a-zA-Z0-9_-]+$/.test(branch) && [commit,run.base_sha].every(v=>/^[a-f0-9]{40}$/.test(v)), "Invalid run refs.");
    const show = args => git(run.paths.workspace,args).stdout;
    requireProof(show(["rev-list","--parents","-1",commit]).trim()===commit+" "+run.base_sha &&
        show(["rev-parse","HEAD"]).trim()===commit && !show(["status","--porcelain"]), "Commit or workspace changed.");
    const diff = show(["diff","--no-color","--no-ext-diff",run.base_sha,commit,"--","."]);
    const approval = run.approval;
    requireProof(approval.run_id===run.run_id && approval.base_sha===run.base_sha && approval.patch_digest===sha256(diff)
        && run.patch.digest===approval.patch_digest && diff===fs.readFileSync(path.join(run.paths.artifacts,"change.patch"),"utf8"),
        "Patch mismatch. Repeat verification.");
    const body = fs.readFileSync(path.join(run.paths.artifacts,"draft-pr.md"),"utf8")
        .replace("- Approval: pending; required before publication","- Approved for draft publication only.");
    const data={run_id:run.run_id,repo,base,branch,base_sha:run.base_sha,commit,patch_digest:approval.patch_digest,
        title:run.ticket.key+" — "+run.ticket.title,body};
    return {...data,approval_id:sha256(JSON.stringify(data))};
}

// The adapter is invoked only by the explicit publish command. No shell is used.
export function githubClient(worktree) {
    const exec = (command,args,input) => {
        const r=runProcess(command,args,{cwd:worktree,input,timeoutMs:60000});
        if(r.code!==0) throw new Error("GitHub operation failed: "+r.stderr.slice(-500));
        return r.stdout;
    };
    return {
        api(endpoint,body) {
            const args=["api","--hostname","github.com",endpoint];
            if (body) args.push("--method","POST","--input","-");
            return JSON.parse(exec("gh",args,body?JSON.stringify(body):undefined));
        },
        push(p) {
            exec("git",["-c","core.hooksPath=/dev/null","-c","credential.helper=",
                "-c","credential.helper=!gh auth git-credential","-c","http.followRedirects=false","push",
                "https://github.com/"+p.repo+".git",p.commit+":refs/heads/"+p.branch]);
        }
    };
}

export function deliver(p,client) {
    const prefix="repos/"+p.repo;
    const repo=client.api(prefix);
    requireProof(repo.full_name===p.repo && repo.fork && repo.source?.full_name==="eslint/eslint" &&
        repo.permissions?.push, "Target must be a writable ESLint fork.");
    const checkBase=()=>requireProof(client.api(prefix+"/branches/"+encodeURIComponent(p.base)).commit.sha===p.base_sha,
        "Remote base changed. Verify again.");
    checkBase();
    const verifyDraft=pr=>{
        requireProof(pr?.state==="open" && pr.draft===true && pr.head?.ref===p.branch &&
            pr.head.sha===p.commit && pr.head.repo?.full_name===p.repo &&
            pr.base?.ref===p.base && pr.base.sha===p.base_sha && pr.body?.includes(p.run_id) &&
            !!pr.html_url, "Conflicting pull request.");
        return pr.html_url;
    };
    const find=()=>{
        const params=new URLSearchParams({state:"all",head:p.repo.split("/")[0]+":"+p.branch,base:p.base});
        const list=client.api(prefix+"/pulls?"+params);
        if (!list.length) return null;
        requireProof(list.length===1, "Conflicting pull requests.");
        return verifyDraft(list[0]);
    };
    const previous=find();
    if (previous) return previous;
    const ref="refs/heads/"+p.branch;
    const refs=client.api(prefix+"/git/matching-refs/heads/"+p.branch).filter(r=>r.ref===ref);
    if(refs.length) requireProof(refs[0].object.sha===p.commit,"Refusing to overwrite an existing branch.");
    else client.push(p);
    checkBase();
    requireProof(client.api(prefix+"/branches/"+encodeURIComponent(p.branch)).commit.sha===p.commit,"Remote head mismatch.");
    return find() ?? verifyDraft(client.api(prefix+"/pulls",{title:p.title,body:p.body,head:p.branch,base:p.base,draft:true}));
}

export function reviewCommand(config,command,options,makeClient=githubClient) {
    const store=new RunStore(config);
    const run=store.getRun(options.run);
    requireProof(run.pr && run.outcome==="verified","A verified draft is required.");
    if(command==="reject") {
        requireProof(run.approval.status==="pending","Decision already recorded.");
        store.updateRun(run.run_id,{approval:{...run.approval,status:"rejected"}});
        store.event(run.run_id,{stage:"review",actor:"reviewer",outcome:"rejected"});
        return {status:"rejected"};
    }
    const p=preview(config,run);
    if(command==="preview") return p;
    requireProof(command==="publish" && config.github.mode==="fork" && options.approve===p.approval_id,
        "Explicit approval of the preview digest is required.");
    requireProof(run.approval.status!=="approved" || run.approval.approval_id===p.approval_id,
        "This run was already approved for a different preview.");
    const approval={...run.approval,status:"approved",repository:p.repo,commit:p.commit,base:p.base,approval_id:p.approval_id};
    store.updateRun(run.run_id,{approval});
    store.event(run.run_id,{stage:"review",actor:"reviewer",outcome:"approved",data:approval});
    try{
        const url=deliver(p,makeClient(run.paths.workspace));
        store.updateRun(run.run_id,{pr:{...run.pr,mode:"github",url}});
        store.event(run.run_id,{stage:"publication",actor:"integration",outcome:"draft",data:{url}});
        return {url};
    } catch (error) {
        store.event(run.run_id,{stage:"publication",actor:"integration",outcome:"failed",summary:error.message});
        throw error;
    }
}
