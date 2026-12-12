import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function openPanel(config, jobId) {
    if (config.env.JAI_PANEL_URL || !["127.0.0.1", "localhost", "::1"].includes(config.server.host)) {
        throw new Error("Open the remote panel in your browser and sign in with its admin token.");
    }
    if (jobId && !/^[a-f0-9]{16}$/.test(jobId)) throw new Error("Use the job ID from the ticket link.");
    const filename = path.join(config.varRoot, "fleet", "admin-token");
    const token = config.env.JAI_ADMIN_TOKEN || (fs.existsSync(filename) && fs.readFileSync(filename, "utf8").trim());
    if (!token) throw new Error("Start the local panel with npm run panel first.");
    const origin = `http://localhost:${config.server.port}`;
    const response = await fetch(`${origin}/api/login`, {
        method: "POST", redirect: "error", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ token, oneTime: true }), signal: AbortSignal.timeout(5000)
    }).catch(() => null);
    if (!response) throw new Error("Cannot reach the panel. Start it with npm run panel first.");
    const { code } = await response.json();
    if (!response.ok || !/^[\w-]{43}$/.test(code ?? "")) throw new Error("Check the running panel and admin token.");
    const url = `${origin}/#login/${code}${jobId ? "/" + jobId : ""}`;
    const [command, ...args] = process.platform === "darwin" ? ["open"]
        : process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler"] : ["xdg-open"];
    await new Promise((resolve, reject) => {
        execFile(command, [...args, url], error => error
            ? reject(new Error(`Open ${origin} in your browser and sign in manually.`)) : resolve());
    });
}
