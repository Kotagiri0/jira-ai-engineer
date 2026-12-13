// Runs in the ESLint evaluation image. Keep tool output out of SWE-bench's TAP parser.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const baseline = process.argv[2] === "baseline";
const checks = JSON.parse(fs.readFileSync(".jai/checks.json", "utf8"));
for (const [i, check] of checks.entries()) {
    const { status, stdout, stderr } = spawnSync(check.cmd, check.args, {
        encoding: "utf8", timeout: check.timeout_ms, env: { PATH: process.env.PATH, HOME: "/tmp", NODE_ENV: "test" }
    });
    const pass = baseline && check.expect_before === "fail"
        ? status === 1 && /^FAIL /m.test(stdout) && !/eslint did not return JSON|Failed to spawn eslint/i.test(stdout)
        : status === 0;
    console.log((pass ? "ok " : "not ok ") + (i + 1) + " " + check.name);
    if (!pass) {
        if (baseline) console.error((stdout + stderr).slice(-2000));
        process.exitCode = 1;
    }
}
