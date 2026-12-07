import { assert, lint, runChecks } from "./eslint-harness.mjs";

const rule = "no-unsafe-optional-chaining";

runChecks([
    {
        name: "optional call is allowed",
        fn() {
            const result = lint({ code: "obj?.foo();", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "parenthesized optional chain in a call is reported",
        fn() {
            const result = lint({ code: "(obj?.foo)();", rule });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
        }
    },
    {
        name: "nullish fallback before a call is allowed",
        fn() {
            const result = lint({ code: "new (obj?.foo ?? bar)();", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "assignment target optional chain is allowed",
        fn() {
            const result = lint({ code: "foo = obj?.bar;", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "optional chain in a relational expression is reported",
        fn() {
            const result = lint({ code: "foo instanceof obj?.prop;", rule });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
        }
    }
]);
