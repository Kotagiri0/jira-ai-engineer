const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");

if (process.env.JAI_HOLDOUT_LOAD_TEST === "1") {
    // Load the historical test with the same relative imports as the original.
    const filename = path.resolve(fs.readFileSync(path.join(__dirname, "test-path.txt"), "utf8").trim());
    const source = fs.readFileSync(path.join(__dirname, "test-source.cjs"), "utf8");
    const testModule = { exports: {} };
    const evaluate = new Function("require", "module", "exports", "__filename", "__dirname", source);
    evaluate(createRequire(filename), testModule, testModule.exports, filename, path.dirname(filename));
} else {
    const observed = spawnSync(process.execPath, [
        "node_modules/mocha/bin/mocha", "--no-config", "--no-package", "--reporter", "json", __filename
    ], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, env: { ...process.env, JAI_HOLDOUT_LOAD_TEST: "1" } });
    try {
        const { stats, failures } = JSON.parse(observed.stdout);
        const expected = JSON.parse(fs.readFileSync(path.join(__dirname, "expected-error.json"), "utf8"));
        const knownCrash = expected && failures.length === expected.titles.length
            && expected.titles.every(title => failures.some(f => f.fullTitle === title && f.err.message === expected.message));
        const assertions = failures.filter(({ err }) => err?.code === "ERR_ASSERTION" || /AssertionError/.test(err?.stack ?? ""));
        if (observed.status === 0 && stats.passes > 0 && failures.length === 0) {
            console.log(`PASS historical regression suite (${stats.passes} passing)`);
        } else if (observed.status > 0 && (expected ? knownCrash : assertions.length > 0 && assertions.length === failures.length)) {
            for (const { fullTitle, err } of failures.slice(0, 3)) {
                console.log(`FAIL ${fullTitle}: ${String(err.message).slice(0, 300)}`);
            }
            process.exitCode = 1;
        } else {
            console.error("Historical regression suite did not produce the expected assertions.");
            process.exitCode = 2;
        }
    } catch {
        console.error("Historical regression suite could not be loaded.");
        console.error(observed.stderr?.slice(-800) ?? "");
        process.exitCode = 2;
    }
}
