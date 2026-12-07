import { assert, lint, runChecks } from "./eslint-harness.mjs";

const rule = "no-unsafe-optional-chaining";

runChecks([
    {
        name: "delegated yield of an optional chain is reported",
        fn() {
            const result = lint({ code: "function* gen(obj) { yield* obj?.items; }", rule });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
            assert(result.messages[0].ruleId === rule, `unexpected rule: ${result.messages[0].ruleId}`);
        }
    },
    {
        name: "async delegated yield is reported",
        fn() {
            const result = lint({ code: "async function* gen(obj) { yield* await obj?.items; }", rule });
            assert(result.messages.length === 1, `expected 1 report, got ${result.messages.length}`);
        }
    },
    {
        name: "delegated yield with a fallback is safe",
        fn() {
            const result = lint({ code: "function* gen(obj) { yield* (obj?.items ?? []); }", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "plain yield of an optional chain is safe",
        fn() {
            const result = lint({ code: "function* gen(obj) { yield obj?.items; }", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    },
    {
        name: "ordinary optional-chain read is safe",
        fn() {
            const result = lint({ code: "const items = obj?.items;", rule });
            assert(result.messages.length === 0, `expected 0 reports, got ${result.messages.length}`);
        }
    }
]);
