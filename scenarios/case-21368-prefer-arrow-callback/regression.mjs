import { assert, assertOutputParses, lint, runChecks } from "./eslint-harness.mjs";

const rule = "prefer-arrow-callback";

runChecks([
    {
        name: "conditional test is not reported",
        fn() {
            const result = lint({ code: "foo(function() {} ? a : b);", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}: ${result.messages.map(m => m.message).join("; ")}`);
        }
    },
    {
        name: "autofix of a conditional test stays parseable",
        fn() {
            const result = lint({ code: "foo(function() {} ? a : b);", rule, fix: true });
            const fatal = result.messages.filter(message => message.fatal);
            assert(fatal.length === 0, `fixed output is invalid: ${fatal[0]?.message ?? "unknown parse error"}`);
            if (result.output !== undefined) {
                assertOutputParses({ code: result.output, rule });
            }
        }
    },
    {
        name: "consequent and alternate are still reported",
        fn() {
            const result = lint({ code: "foo(bar ? function() {} : function() {});", rule });
            assert(result.messages.length === 2, `expected 2 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "only the branch function is reported in a nested conditional",
        fn() {
            const result = lint({ code: "foo(function() {} ? function() {} : b);", rule });
            assert(result.messages.length === 1, `expected 1 branch report, got ${result.messages.length}`);
        }
    },
    {
        name: "branch autofix output is valid JavaScript",
        fn() {
            const result = lint({ code: "foo(function() {} ? function() {} : b);", rule, fix: true });
            const fatal = result.messages.filter(message => message.fatal);
            assert(fatal.length === 0, `fixed output is invalid: ${fatal[0]?.message ?? "unknown parse error"}`);
            assert(result.output === "foo(function() {} ? () => {} : b);", `unexpected output: ${result.output}`);
        }
    }
]);
