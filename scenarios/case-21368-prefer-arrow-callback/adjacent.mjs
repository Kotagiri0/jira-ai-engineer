import { assert, assertOutputParses, lint, runChecks } from "./eslint-harness.mjs";

const rule = "prefer-arrow-callback";

runChecks([
    {
        name: "ordinary callback is still reported",
        fn() {
            const result = lint({ code: "foo(function() { return 1; });", rule });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
        }
    },
    {
        name: "ordinary callback autofix is valid",
        fn() {
            const result = lint({ code: "foo(function() { return 1; });", rule, fix: true });
            assert(result.messages.filter(message => message.fatal).length === 0, "fixed callback output is invalid");
            assert(result.output === "foo(() => { return 1; });", `unexpected output: ${result.output}`);
            if (result.output) assertOutputParses({ code: result.output, rule });
        }
    },
    {
        name: "function assigned to a variable is not a callback",
        fn() {
            const result = lint({ code: "const f = function() {};", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "logical-expression callback keeps a parseable fix",
        fn() {
            const result = lint({ code: "foo(bar || function() {});", rule, fix: true });
            assert(result.messages.filter(message => message.fatal).length === 0, "logical-expression fix is invalid");
            assert(result.output === "foo(bar || (() => {}));", `unexpected output: ${result.output}`);
        }
    },
    {
        name: "immediately-invoked function is not a callback",
        fn() {
            const result = lint({ code: "(function() {})();", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    }
]);
