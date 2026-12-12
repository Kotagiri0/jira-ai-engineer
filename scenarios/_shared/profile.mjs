import fs from "node:fs";
import { lint, assertOutputParses } from "./eslint-harness.mjs";

const { rule, cases } = JSON.parse(fs.readFileSync(new URL("./cases.json", import.meta.url)));
const test = cases[Number(process.argv[2])];
const input = { code:test.code, rule, options:test.options };
function checked(fix) {
    const result = lint({...input, fix});
    if (![0,1].includes(result.exitCode) || result.messages.some(m => m.fatal || m.ruleId !== rule)) {
        throw new Error("ESLint did not execute the expected rule on a valid input.");
    }
    return result;
}
const count = checked(false).messages.length;
const errors = [];
if (count !== test.reports) errors.push("expected " + test.reports + " reports, found " + count);
if (test.output !== undefined) {
    const actual = checked(true).output ?? test.code;
    if (actual !== test.output) errors.push("expected " + JSON.stringify(test.output) + ", got " + JSON.stringify(actual));
    else assertOutputParses({...input, code:actual});
}
console.log((errors.length ? "FAIL " : "PASS ") + test.criterion + " " + errors.join(", "));
process.exitCode = Number(errors.length > 0);
