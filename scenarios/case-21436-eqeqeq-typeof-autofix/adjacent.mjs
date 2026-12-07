import { assert, lint, runChecks } from "./eslint-harness.mjs";

const rule = "eqeqeq";

runChecks([
    {
        name: "typeof vs string literal still fixes",
        fn() {
            const result = lint({ code: 'typeof a == "number"', rule, fix: true });
            assert(result.messages.length === 0, `fix did not apply, ${result.messages.length} reports remain`);
            assert(result.output === 'typeof a === "number"', `unexpected output: ${result.output}`);
        }
    },
    {
        name: "typeof vs typeof still fixes",
        fn() {
            const result = lint({ code: "typeof a == typeof b", rule, fix: true });
            assert(result.messages.length === 0, `fix did not apply, ${result.messages.length} reports remain`);
            assert(result.output === "typeof a === typeof b", `unexpected output: ${result.output}`);
        }
    },
    {
        name: "same-type boolean literals still fix",
        fn() {
            const result = lint({ code: "true == true", rule, fix: true });
            assert(result.messages.length === 0, `fix did not apply, ${result.messages.length} reports remain`);
            assert(result.output === "true === true", `unexpected output: ${result.output}`);
        }
    },
    {
        name: "strict comparison is not reported",
        fn() {
            const result = lint({ code: "a === b", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "ordinary loose comparison still reports without an automatic fix",
        fn() {
            const result = lint({ code: "a == b", rule, fix: true });
            assert(result.messages.length === 1, `expected one report, got ${result.messages.length}`);
            assert(result.output === undefined, `ordinary comparison was autofixed: ${result.output}`);
        }
    }
]);
