import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, ensureDir } from "../util/fsx.js";
import { scrubbedEnv } from "../util/secrets.js";
import { token } from "./state.js";

const commands = {
    node: ["git"], python: ["python3"], go: ["go"], java: ["java", "javac"], chromium: ["chromium"],
    rust: ["rustc", "cargo"], cpp: ["c++", "cmake"], ruby: ["ruby"], php: ["php"],
    sqlite: ["sqlite3"], postgres: ["psql"], redis: ["redis-cli"], jq: ["jq"]
};

export function capabilities(env) {
    const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const suffix = process.platform === "win32" ? ".exe" : "";
    const exists = agent => dirs.some(dir => {
        try {
            fs.accessSync(path.join(dir, agent + suffix), fs.constants.X_OK);
            return true;
        } catch { return false; }
    });
    return {
        installed: ["codex", "claude", "opencode"].filter(exists),
        tools: Object.keys(commands).filter(tool => commands[tool].every(exists)),
        platform: process.platform + " / " + process.arch
    };
}

function execute(assignment, env) {
    const child = fork(fileURLToPath(new URL("./execute.js", import.meta.url)), {
        env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    let result;
    const progress = [];
    const done = new Promise((resolve, reject) => {
        child.on("message", message => {
            if (message.progress) progress.push(message.progress);
            else result = message;
        });
        child.once("error", reject);
        child.once("exit", () => resolve(result ?? { status: "failed", reason: "Runner process stopped before reporting a result." }));
    });
    child.send(assignment, error => { if (error) child.kill(); });
    return { child, done, progress };
}

export async function startWorker(config) {
    const { env } = config;
    const nodeId = env.JAI_NODE_ID;
    if (!/^[a-f0-9]{16}$/.test(nodeId ?? "")) throw new Error("Set JAI_NODE_ID from the panel enrollment.");
    const url = new URL(env.JAI_PANEL_URL);
    const dev = ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(dev && url.protocol === "http:")) || url.username || url.password
        || url.pathname !== "/" || url.search || url.hash) {
        throw new Error("Set JAI_PANEL_URL to the panel HTTPS origin, or its local development address.");
    }

    const dir = path.join(config.varRoot, "worker");
    ensureDir(dir);
    const filename = path.join(dir, `${nodeId}.token`);
    if (env.JAI_PAIRING_CODE && !fs.existsSync(filename)) {
        atomicWriteFile(filename, token() + "\n", { mode: 0o600 });
    }
    let credential = fs.existsSync(filename) ? fs.readFileSync(filename, "utf8").trim() : "";
    if (!credential) throw new Error("Set JAI_PAIRING_CODE to enroll this worker.");
    const call = async (action, body) => {
        const response = await fetch(new URL(`/api/worker/${nodeId}/${action}`, url), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
            body: JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(8000)
        });
        if (!response.ok) {
            const error = new Error(`Panel rejected worker ${action} (HTTP ${response.status}).`);
            error.status = response.status;
            throw error;
        }
        return response.json();
    };
    if (env.JAI_PAIRING_CODE) {
        let rotated = false;
        while (true) {
            try {
                await call("pair", { code: env.JAI_PAIRING_CODE, credential });
                break;
            } catch (error) {
                // Reusing a Docker volume after revocation must not restore the retired credential.
                if (error.status === 409 && !rotated) {
                    credential = token();
                    atomicWriteFile(filename, credential + "\n", { mode: 0o600 });
                    rotated = true;
                    continue;
                }
                if (error.status && error.status < 500) throw error;
                console.error("Panel unavailable during enrollment. Retrying.");
                await delay(5000);
            }
        }
        delete process.env.JAI_PAIRING_CODE;
    }

    const childEnv = {
        ...scrubbedEnv(env),
        JAI_RUNTIME_ROOT: config.varRoot,
        JAI_WORKSPACE_ROOT: config.workspace.root,
        JAI_MIRROR_PATH: config.repo.mirror_path,
        SIE_ENABLED: String(config.sie.enabled),
        SIE_BASE_URL: config.sie.base_url,
        SIE_RERANK_MODEL: config.sie.model
    };
    const live = env.JAI_NODE_LIVE === "1";
    const localKey = live && env.OPENROUTER_API_KEY?.trim();
    console.log(`Worker ${nodeId} is polling ${url.origin}.`);
    while (true) {
        try {
            const assignment = await call("poll", {
                live, ...capabilities(childEnv), hasOpenRouterKey: Boolean(localKey)
            });
            if (assignment.job) {
                if (assignment.account?.workerKey && ["opencode", "openrouter"].includes(assignment.agent)) {
                    assignment.account.key = localKey;
                }
                const { job } = assignment;
                const claim = { id: job.id, claim: job.claim };
                console.log(`Running ${job.scenarioId} as job ${job.id}.`);
                const { child, done, progress } = execute(assignment, childEnv);
                const deadline = setTimeout(() => child.kill("SIGKILL"), 45 * 60_000);
                let lastRenewed = Date.now();
                let renewing = false;
                const heartbeat = setInterval(async () => {
                    if (renewing) return;
                    renewing = true;
                    try {
                        await call("renew", { ...claim, progress });
                        lastRenewed = Date.now();
                    } catch (error) {
                        if ([401, 409].includes(error.status) || Date.now() - lastRenewed > 65_000) child.kill("SIGKILL");
                    } finally {
                        renewing = false;
                    }
                }, 3000);
                try {
                    const result = await done;
                    const deliveryDeadline = Date.now() + 60_000;
                    while (true) {
                        try {
                            await call("complete", { ...claim, ...result, progress });
                            break;
                        } catch (error) {
                            if (Date.now() >= deliveryDeadline || (error.status && error.status < 500)) throw error;
                            await delay(2500);
                        }
                    }
                    console.log(`Job ${job.id} finished with status ${result.status}.`);
                } finally {
                    clearInterval(heartbeat);
                    clearTimeout(deadline);
                }
            }
        } catch (error) {
            if ([401, 404].includes(error.status)) throw error;
            console.error(error.status ? error.message : "Panel connection interrupted. Retrying.");
        }
        await delay(3000);
    }
}
