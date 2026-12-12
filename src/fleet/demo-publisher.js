import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { loadScenario } from "../run.js";
import { validatePatch } from "../policy/guard.js";
import { applyPatch, git } from "../workspace/manager.js";
import { ensureDir, sha256 } from "../util/fsx.js";

const execute = promisify(execFile);
const allowedRule = /^lib\/rules\/([a-z0-9-]+)\.js$/;

class DemoError extends Error {}

export class DemoPublisher {
    constructor(config, fetcher = fetch) {
        this.config = config;
        this.fetcher = fetcher;
        const { repository, base } = config.fleet.demo;
        if (!/^[\w-]+\/[\w-][\w.-]*$/.test(repository) || !/^[a-f0-9]{40}$/.test(base)) {
            throw new Error("Configure a demo repository and a full base commit SHA.");
        }
        this.target = { repository, base };
        this.checkout = path.join(config.varRoot, "demo-repo");
    }

    // Only read committed blobs from the pinned sample. The checkout can be on any branch.
    source(scenarioId) {
        const { scenario } = loadScenario(this.config, scenarioId);
        const [file] = scenario.expected_files ?? [];
        if (!allowedRule.test(file) || scenario.expected_files.length !== 1) throw new DemoError("Unsupported demo scenario.");
        const content = git(this.checkout, ["show", `${this.target.base}:${file}`]).stdout;
        return { file, content };
    }

    async publish(job) {
        try {
            return await this.create(job);
        } catch (error) {
            // Provider responses, git output and CLI errors can contain private information.
            return { status: "failed", error: error instanceof DemoError ? error.message :
                "Could not publish the demo. Check the sample checkout, GitHub sign-in and repository permissions." };
        }
    }

    async create(job) {
        const { repository, base } = this.target;
        const { scenario, ticket } = loadScenario(this.config, job.scenarioId);
        const { file, content } = this.source(job.scenarioId);
        const rule = file.match(allowedRule)[1];
        const { patch, summary } = job.result ?? {};
        if (job.status !== "verified" || !(job.demo || job.liveSample) || job.webhook || !patch ||
            summary?.files?.length !== 1 || summary.files[0] !== file || !Array.isArray(summary.checks) ||
            !scenario.checks.every(check => ["before", "after"].every(phase => !check[`expect_${phase}`] ||
                summary.checks.some(item => item.name === check.name && item.phase === phase && item.status === "verified")))) {
            throw new DemoError("This run has no verified single-rule demo patch.");
        }
        const updated = this.apply(file, content, patch);
        const key = this.config.env.JAI_DEMO_GITHUB_TOKEN ||
            (await execute("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 5000 })).stdout.trim();
        if (!key) throw new DemoError("Sign in to GitHub on the panel host.");
        const request = async (endpoint, method = "GET", data, allowConflict = false) => {
            const response = await this.fetcher(`https://api.github.com/repos/${repository}${endpoint}`, {
                method, headers: { authorization: `Bearer ${key}`, accept: "application/vnd.github+json", "content-type": "application/json" },
                body: data && JSON.stringify(data), signal: AbortSignal.timeout(15000), redirect: "error"
            });
            if (allowConflict && response.status === 422) return null;
            if (!response.ok) throw new DemoError(`GitHub returned HTTP ${response.status}. Check the demo repository and panel permissions.`);
            return response.json();
        };
        const repo = await request("");
        if (repo.full_name !== repository || !repo.private || repo.default_branch !== "main") {
            throw new DemoError("The configured demo target must be a private repository with main as its default branch.");
        }

        const branch = `jai/${rule}-${job.id}`;
        const head = `${repository.split("/")[0]}:${branch}`;
        const findPR = async () => (await request(`/pulls?state=all&base=main&head=${encodeURIComponent(head)}`))[0];
        let pr = await findPR();
        if (!pr) {
            const main = await request("/git/ref/heads/main");
            if (main.object.sha !== base) throw new DemoError("The demo baseline on GitHub changed. Review main before publishing.");
            const ref = await request("/git/refs", "POST", { ref: `refs/heads/${branch}`, sha: base }, true);
            const current = ref?.object?.sha ?? (await request(`/git/ref/heads/${branch}`)).object.sha;
            const title = `${ticket.key} · Fix ${rule} regression`;
            if (current === base) {
                const sha = git(this.checkout, ["rev-parse", `${base}:${file}`]).stdout.trim();
                await request(`/contents/${file}`, "PUT", {
                    message: title, content: Buffer.from(updated).toString("base64"), sha, branch
                });
            } else {
                // A previous attempt may have created the commit before losing its connection.
                const diff = await request(`/compare/${base}...${current}`);
                const remote = await request(`/contents/${file}?ref=${current}`);
                if (diff.files?.length !== 1 || diff.files[0].filename !== file ||
                    Buffer.from(remote.content, "base64").toString() !== updated) {
                    throw new DemoError("The demo branch has unexpected changes. Review it on GitHub.");
                }
            }
            const body = [
                "## Regression", "", ticket.description, "",
                `The ${job.liveSample ? "live agent" : "fixture replay"} changed \`${file}\` in this private demo.`,
                "", "## Verification", "",
                "The worker reproduced the regression on the pinned ESLint revision. Regression, adjacent behavior and upstream rule tests passed after applying the patch.",
                "", "To reproduce on this branch, run", "", "\`\`\`sh", "npm ci --ignore-scripts", `npm test -- ${rule}`, "\`\`\`",
                "", `Demo job \`${job.id}\` · Patch SHA-256 \`${sha256(patch)}\``,
                "", "Leave this pull request unmerged to keep the demo repeatable."
            ].join("\n");
            const payload = { title, body, base: "main", head: branch };
            pr = await request("/pulls", "POST", { ...payload, draft: true }, true);
            if (!pr) {
                // Some private personal repositories do not support draft PRs.
                pr = await findPR() ?? await request("/pulls", "POST", payload);
            }
        }
        if (!Number.isSafeInteger(pr.number)) throw new DemoError("GitHub did not return a pull request number.");
        return { status: "published", number: pr.number, draft: Boolean(pr.draft), url: `https://github.com/${repository}/pull/${pr.number}` };
    }

    apply(file, content, patch) {
        ensureDir(this.config.tmpRoot);
        const dir = fs.mkdtempSync(path.join(this.config.tmpRoot, "publish-"));
        try {
            const target = path.join(dir, file);
            ensureDir(path.dirname(target));
            fs.writeFileSync(target, content);
            git(dir, ["init", "--quiet"]);
            const policy = { root: dir, editableRoots: ["lib/rules/"], deniedPaths: [], maxPatchFiles: 1, maxPatchBytes: 65536 };
            const { files } = validatePatch(patch, policy);
            if (files[0] !== file) throw new DemoError("The patch does not target the selected sample rule.");
            applyPatch(dir, patch, [file]);
            return fs.readFileSync(target, "utf8");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
}
