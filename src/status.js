import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { RunStore } from "./state/store.js";
import { redact } from "./util/secrets.js";
import { resolveInside } from "./policy/guard.js";

const page = fs.readFileSync(new URL("./review.html", import.meta.url),"utf8");

export function reviewData(run) {
    const read = filename => {
        if (!fs.existsSync(path.join(run.paths.run_dir,filename))) return null;
        const target = resolveInside(run.paths.run_dir,filename,{mustExist:true});
        if (!fs.statSync(target).isFile() || fs.statSync(target).size > 200000) return null;
        return fs.readFileSync(target,"utf8");
    };
    const {run_id,ticket,stage,outcome,mode,adapter,runner,llm,sie,candidates,planned_files,history,
        criteria,approval,pr,elapsed_ms,base_sha,blocked_reason,strategy,attempts} = run;
    const evidence = [];
    for(let i=0;i<=Math.min(3,attempts);i++) {
        const name = i ? "attempt-"+i : "baseline";
        const raw = read("checks/"+name+".json");
        if(raw) evidence.push({name,results:JSON.parse(raw)});
    }
    const result={run_id,ticket,stage,outcome,mode,adapter,runner,llm,sie,candidates,planned_files,history,
        criteria,approval,pr,elapsed_ms,base_sha,blocked_reason,strategy,attempts,evidence,
        checks:[...(run.checks?.before??[]),...(run.checks?.after??[])],
        files:candidates, model:llm, reason:blocked_reason,
        diff:pr && read("artifacts/change.patch"), draft:pr && read("artifacts/draft-pr.md")};
    return JSON.parse(JSON.stringify(result,(_,v)=>typeof v==="string"?redact(v):v));
}

export async function createServer(config) {
    if (!["127.0.0.1", "::1", "localhost"].includes(config.server.host)) {
        throw new Error("The read-only status service must bind to loopback.");
    }
    const store = new RunStore(config);
    const server = http.createServer((request, response) => {
        const send = (status, type, body) => {
            response.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
            response.end(body);
        };
        const json = (status, value) => send(status, "application/json; charset=utf-8", JSON.stringify(value));
        if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? "")) return json(403,{error:"Invalid host"});
        if (request.method !== "GET") return json(405, { error: "Method not allowed" });
        if (request.url === "/") return send(200, "text/html; charset=utf-8", page);
        if (request.url === "/nano-review") {
            const archive = new URL("../docs/nano-review.html",import.meta.url);
            if (!fs.existsSync(archive)) return json(404,{error:"No offline archive installed"});
            return send(200,"text/html; charset=utf-8",fs.readFileSync(archive));
        }
        if (request.url === "/api/runs") return json(200, store.listRuns().map(r=>({
            run_id:r.run_id,key:redact(r.ticket?.key),title:redact(r.ticket?.title),stage:r.stage,mode:r.mode,
            outcome:r.outcome,created_at:r.created_at,...r.summary
        })));
        if (!request.url?.startsWith("/api/runs/")) return json(404, { error: "Not found" });
        try {
            const run = store.getRun(decodeURIComponent(request.url.slice("/api/runs/".length)));
            if (!/^[\w-]+$/.test(run.run_id)) throw new Error("Invalid ID");
            return json(200,reviewData(run));
        } catch {
            return json(404, { error: "Unknown run" });
        }
    });
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(config.server.port, config.server.host, resolve);
        });
    } catch (error) {
        throw new Error(`Status server could not listen: ${error.message}`, { cause: error });
    }
    console.log(`Run status: http://${config.server.host}:${server.address().port}`);
    return server;
}
