import { assert, lint, runChecks } from "./eslint-harness.mjs";

const rule = "eqeqeq";

runChecks([
    {
        name: "unsafe typeof comparison is reported without an autofix",
        fn() {
            const code = 'const b = { toString: () => "number" }; let a = 1; typeof a == b;';
            const result = lint({ code, rule, fix: true });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
            assert((result.messages[0].suggestions ?? []).some(item => item.messageId === "replaceOperator"), "expected a replaceOperator suggestion");
            assert(result.output === undefined || result.output === code, `unsafe comparison was autofixed: ${result.output}`);
        }
    },
    {
        name: "typeof compared to a non-string variable is not fixed",
        fn() {
            const result = lint({ code: "typeof a == b", rule, fix: true });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
            assert(result.output === undefined || result.output === "typeof a == b", `unsafe comparison was autofixed: ${result.output}`);
        }
    },
    {
        name: "typeof compared to a string literal is fixed",
        fn() {
            const result = lint({ code: 'typeof a == "number"', rule, fix: true });
            assert(result.messages.length === 0, `fix did not apply, ${result.messages.length} reports remain`);
            assert(result.output === 'typeof a === "number"', `unexpected output: ${result.output}`);
        }
    },
    {
        name: "two typeof expressions are fixed",
        fn() {
            const result = lint({ code: "typeof a == typeof b", rule, fix: true });
            assert(result.messages.length === 0, `fix did not apply, ${result.messages.length} reports remain`);
            assert(result.output === "typeof a === typeof b", `unexpected output: ${result.output}`);
        }
    },
    {
        name: "same-type literals are still fixed",
        fn() {
            const result = lint({ code: "true == true", rule, fix: true });
            assert(result.messages.length === 0, `fix did not apply, ${result.messages.length} reports remain`);
            assert(result.output === "true === true", `unexpected output: ${result.output}`);
        }
    }
]);
