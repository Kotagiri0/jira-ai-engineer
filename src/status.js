import http from "node:http";
import { RunStore } from "./state/store.js";

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Jira AI Engineer</title><style>
:root{color-scheme:dark;font:16px/1.5 system-ui;background:#0d1523;color:#e5eaf2}
body{max-width:1000px;margin:6vh auto;padding:0 20px}h1{font-size:clamp(2rem,7vw,3.8rem);line-height:1;margin:0}
p,small{color:#a6bad1}.table{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:12px;border-bottom:1px solid #29394e;white-space:nowrap}th{color:#a6bad1}
button{color:#86e3cf;background:#15273d;border:1px solid #334d69;padding:5px 10px;border-radius:4px;cursor:pointer}
pre{min-height:4rem;padding:16px;white-space:pre-wrap;background:#152238;border-radius:8px}
</style></head><body><main>
<h1>Jira AI Engineer</h1><p>Ticket runs and verification evidence</p>
<div class="table"><table><thead><tr><th>Ticket</th><th>Stage</th><th>Outcome</th><th>Model mode</th><th>Run</th></tr></thead><tbody id="runs"></tbody></table></div>
<h2>Run details</h2><pre id="details">Select a run to view checks and draft status.</pre>
<script>
const rows = document.getElementById("runs");
const details = document.getElementById("details");
function text(row, value) {
    const cell = row.insertCell();
    cell.textContent = value ?? "—";
    return cell;
}
async function request(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error("Request failed: " + response.status);
    return response.json();
}
async function refresh() {
    try {
        const runs = await request("/api/runs");
        rows.replaceChildren();
        for (const run of runs) {
            const row = rows.insertRow();
            text(row, run.ticket?.key); text(row, run.stage); text(row, run.outcome); text(row, run.mode);
            const button = document.createElement("button");
            button.textContent = "Details";
            button.addEventListener("click", async () => {
                try { details.textContent = JSON.stringify(await request("/api/runs/" + encodeURIComponent(run.run_id)), null, 2); }
                catch (error) { details.textContent = error.message; }
            });
            row.insertCell().append(button);
        }
        if (!runs.length) text(rows.insertRow(), "No runs yet").colSpan = 5;
    } catch (error) { details.textContent = error.message; }
}
refresh(); setInterval(refresh, 3000);
</script></main></body></html>`;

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
        if (request.method !== "GET") return json(405, { error: "Method not allowed" });
        if (request.url === "/") return send(200, "text/html; charset=utf-8", page);
        if (request.url === "/api/runs") return json(200, store.listRuns());
        if (!request.url?.startsWith("/api/runs/")) return json(404, { error: "Not found" });
        try {
            const run = store.getRun(decodeURIComponent(request.url.slice("/api/runs/".length)));
            return json(200, {
                ticket: run.ticket, outcome: run.outcome, stage: run.stage, model: run.llm, mode: run.mode,
                sie: run.sie, files: run.candidates, patch: run.patch, approval: run.approval, pr: run.pr,
                checks: [...(run.checks?.before ?? []), ...(run.checks?.after ?? [])].map(({ name, phase, exit_code, status }) =>
                    ({ name, phase, exit_code, status })),
                reason: run.blocked_reason
            });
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
    console.log(`Run status: http://${config.server.host}:${config.server.port}`);
}
