# Verification report

## NanoPi preflight on 12 December 2026

The [offline run archive](nano-review.html) contains 19 runs including failures. The [JSON summary](nano-results.json) records the pinned bases, planned files, attempts, commits and rerun checks. RouterAI supplied GPT-6.2 Sol. The device ran ESLint under Bubblewrap. This batch used lexical retrieval because the SIE endpoint was unavailable.

| Group | Assigned | Reached model | Verified | Remaining |
| --- | ---: | ---: | ---: | --- |
| Original ten | 10 | 10 | 4 | Five exhausted attempts and one stopped on HTTP 402 |
| Additional five | 5 | 1 | 1 | Four stopped during dependency caching |
| JSON example #21332 | Separate | 2 runs | 1 | Initial plan failed schema validation |
| Follow-ups #21323 and #21570 | Separate | 2 runs | 0 | Both stopped on HTTP 402 |

The four verified original cases were #21367, #21630, #21535 and #21527. Additional case #21507 passed on its third attempt. A separate rerun on NanoPi checked all six successful commits including the JSON example. All 15 post-change commands exited zero. Before and after testing, each worktree was clean, the commit and parent matched the recorded revisions, and the diff and test digests matched. The drafts stayed local.

After the cache fix, all five additional cases reproduced on NanoPi and passed with upstream fixes. See the [benchmark methodology](HOLDOUT.md) for what counts toward the agent score.

## Live verification on NanoPi on 9 December 2026

On 9 December 2026, revision `1d95a12` ran on NanoPi with `openai/gpt-6.2-sol` through RouterAI and live Superlinked SIE Score. The NanoPi accessed the self-hosted `cross-encoder/ms-marco-MiniLM-L-6-v2` model through a loopback SSH tunnel. The three historical regressions failed as expected before the patch, then passed alongside the adjacent and upstream checks. Each verified run produced a local draft.

| Ticket | SIE Score | Outcome | Wall time |
| --- | --- | --- | ---: |
| ESLINT-21368 | HTTP 200 | Verified on first attempt | 55.37 s |
| ESLINT-21385 | HTTP 200 | Verified on first attempt | 48.54 s |
| ESLINT-21436 | HTTP 200 | Verified on first attempt | 49.87 s |
| OPS-9001 | Skipped before retrieval | Blocked before checkout | 0.03 s |

The two-candidate Score smoke test returned HTTP 200 in 445 ms and ranked the relevant snippet first. In a separate same-candidate run, Hit@5 was 3/3 for lexical retrieval and 3/3 with SIE reranking. SIE scoring took 530–1,401 ms across the three examples.

The retrieval artifacts from the three live patch runs also record the rank of the target rule.

| Ticket | Lexical rank | SIE rank |
| --- | ---: | ---: |
| ESLINT-21368 | 2 | 2 |
| ESLINT-21385 | 1 | 2 |
| ESLINT-21436 | 1 | 1 |

Across those runs, mean reciprocal rank was 0.833 for lexical retrieval and 0.667 with SIE. One file moved down one position. All three live patches still passed their checks on the first attempt.

The archived demo uses fixture replay with live SIE.

## Fixture replay

Three real ESLint issues were replayed against pinned pre-fix commits. Each table row represents one complete run. Fixture mode replays fixed model proposals. Git worktree operations, regression checks, adjacent checks, and upstream rule tests execute normally.

| Ticket | Patch mode | SIE | Baseline | Patched | Adjacent | Upstream | Wall time |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| ESLINT-21368 | fixture | ok | 1 | 0 | 0 | 0 | 5.12 s |
| ESLINT-21385 | fixture | ok | 1 | 0 | 0 | 0 | 4.69 s |
| ESLINT-21436 | fixture | ok | 1 | 0 | 0 | 0 | 5.62 s |

Baseline exit 1 is the expected regression failure. The runner requires exit 0 from all post-change checks before it emits a draft.

- ESLINT-21368 used base `bbff86c41521cc435e20754e26007f657a843038`. The resulting local draft is attached to run `20261207T144355Z-case-21368-prefer-arrow-callback-8e9b`.
- ESLINT-21385 used base `87bd2cef7b2309739c29598fb2be335f4bed71a3`. The resulting local draft is attached to run `20261207T144400Z-case-21385-no-unsafe-optional-ch-7e34`.
- ESLINT-21436 used base `8cdff472eda228ad2b3f98ec2f72f91f96cca74d`. The resulting local draft is attached to run `20261207T144405Z-case-21436-eqeqeq-typeof-autofix-02fe`.

OPS-9001 was blocked before checkout, with zero patch attempts. A read-only status endpoint returned run data and rejected POST with HTTP 405.

## Superlinked SIE

A real self-hosted Score request returned HTTP 200 in 488 ms. The engine reported `cross-encoder/ms-marco-MiniLM-L-6-v2` and ranked `rule` first.

| Case | Lexical Hit@5 | SIE Hit@5 | Lexical ms | Score ms |
| --- | --- | --- | ---: | ---: |
| case-21368-prefer-arrow-callback | yes | yes | 31 | 413 |
| case-21385-no-unsafe-optional-chaining | yes | yes | 9 | 376 |
| case-21436-eqeqeq-typeof-autofix | yes | yes | 10 | 281 |

Both rankings receive the same lexical candidates. The comparison covers three examples and reports the observed hits and latency.

## Reproduce

```bash
npm test
npm run bootstrap
npm run demo
npm run status
```

For Score requests and the retrieval comparison, set `SIE_BASE_URL` and `SIE_RERANK_MODEL` as shown in the README, warm the model with `npm run sie:smoke`, and run `npm run compare`.

The recorded demo uses a local Jira fixture and a local PR artifact. The live verification uses the same scenario and check commands with the configured model and SIE providers.

[Machine-readable evidence](evidence.json)
