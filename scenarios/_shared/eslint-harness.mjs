/**
 * Minimal CLI harness shared by scenario regression and adjacent checks.
 * It exercises the upstream eslint revision through its real public CLI.
 * This file lives outside the agent's editable roots.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

/**
 * Run the checked-out eslint CLI with one rule enabled.
 * @param {{code:string, rule:string, options?:any[], fix?:boolean, filename?:string}} input test input
 * @returns {{messages:any[], output:string|undefined, exitCode:number|null, raw:string, stderr:string}} lint result
 */
export function lint(input) {
    const ruleConfig = input.options === undefined ? "error" : ["error", ...input.options];
    const args = [
        "bin/eslint.js",
        "--no-config-lookup",
        "--stdin",
        "--stdin-filename",
        input.filename ?? "case.js",
        "--format",
        "json",
        "--rule",
        JSON.stringify({ [input.rule]: ruleConfig })
    ];
    if (input.fix) {
        args.push("--fix-dry-run");
    }
    const result = spawnSync(process.execPath, args, {
        cwd: repoRoot,
        input: input.code,
        encoding: "utf8",
        timeout: 60000
    });
    if (result.error) {
        throw new Error(`Failed to spawn eslint: ${result.error.message}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(result.stdout);
    } catch {
        throw new Error(`eslint did not return JSON (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
    }
    const first = parsed[0];
    if (!first) {
        throw new Error(`eslint returned no file result (exit ${result.status}):\n${result.stderr}`);
    }
    return {
        messages: first.messages,
        output: first.output,
        exitCode: result.status,
        raw: result.stdout,
        stderr: result.stderr
    };
}

/**
 * Assert that fixed output still parses by linting it again.
 * @param {{code:string, rule:string, options?:any[]}} input input
 * @returns {void}
 */
export function assertOutputParses(input) {
    const result = lint({ ...input, code: input.code, fix: false });
    const fatal = result.messages.filter(message => message.fatal);
    if (fatal.length > 0) {
        throw new Error(`Fixed output does not parse: ${fatal[0].message}`);
    }
}

/**
 * @param {string} actual actual value
 * @param {string} what description
 * @returns {void}
 */
export function assert(condition, what) {
    if (!condition) {
        throw new Error(what);
    }
}

/**
 * Run named checks and exit non-zero on the first aggregate failure.
 * @param {{name:string, fn:()=>void}[]} checks checks
 * @returns {void}
 */
export function runChecks(checks) {
    let failures = 0;
    for (const check of checks) {
        try {
            check.fn();
            console.log(`PASS ${check.name}`);
        } catch (error) {
            failures += 1;
            console.log(`FAIL ${check.name}: ${error.message}`);
        }
    }
    console.log(`\n${checks.length - failures}/${checks.length} checks passed`);
    if (failures > 0) {
        process.exitCode = 1;
    }
}
