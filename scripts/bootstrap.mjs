import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { listScenarios, loadScenario } from "../src/run.js";
import { createWorktree, ensureDependencies, git } from "../src/workspace/manager.js";

const config = loadConfig();
for (const id of listScenarios(config).filter(id => id.startsWith("case-"))) {
    const { scenario } = loadScenario(config, id);
    const baseSha = scenario.repo.base_sha;
    const directory = path.join(config.root, ".work", "reference", id);
    const worktree = fs.existsSync(directory) ? directory : createWorktree({
        config, baseSha, destination: directory, branch: `jai/reference-${id}`
    }).worktree;
    if (git(worktree, ["rev-parse", "HEAD"]).stdout.trim() !== baseSha) {
        throw new Error(`Reference for ${id} is not at its pinned revision.`);
    }
    console.log(`Preparing ${id}`);
    const installation = ensureDependencies(config, worktree);
    console.log(JSON.stringify({ scenario: id, base: baseSha, ...installation }));
}
