# ESLint holdout evaluation

The ten cases are additional historical ESLint fixes with upstream regression tests. Each case records the fixing pull request, its commit and first parent, the affected source file, and a description of the symptom. The three showcase issues are outside this dataset. [Case manifest](../benchmarks/eslint-holdout.json)

The retrieval query is the description, with the rule and target filename excluded. Lexical search selects 30 candidates from each parent commit. SIE rescores those same candidates. Hit@5 counts an exact match for the affected file among the first five results. Mean reciprocal rank counts a file missing from the candidate set as zero.

The optional live patch run uses the parent commit as its workspace and runs the historical test suite from the fixing commit as an independent regression. The fixing code and test source stay outside the model's initial context. The original rule suite serves as a control. A verified draft requires an expected baseline failure and passing regression and original suites after applying the generated patch.

The two cases in `tests/repair.test.js` use a local Git repository and deterministic proposals. They confirm that a failing patch is removed before the next attempt and that exhausting the budget leaves the original commit, a clean worktree, and no draft.

## Results from 9 December 2026

| Evaluation | Result |
| --- | --- |
| Standalone lexical retrieval | Hit@5 6/10 · MRR 0.418 |
| Standalone lexical retrieval with SIE reranking | Hit@5 4/10 · MRR 0.272 |
| Live patch verification with GPT-6.2 Sol | 10/10 baselines reproduced · 3/10 patches verified |

The standalone comparison received all ten SIE responses. In the separate NanoPi batch, the retrieval comparison fell back on #21536 and the patch pipeline fell back on #21570. The three verified fixes were #21367, #21535, and #21527, each on its first attempt. The other seven used the full three-attempt budget and produced zero drafts.

The release includes the complete per-case results for both experiments.

## Reproduce

Set `SIE_BASE_URL` and `SIE_RERANK_MODEL` as shown in the README, with an API key if the endpoint requires one. Then run the retrieval comparison.

```bash
npm test
npm run bench:holdout
```

Set `LLM_MODE=live` and configure the live provider to also test generated patches.

```bash
npm run bench:holdout -- --verify
```

The runner records per-case ranks, durations, baseline reproduction, and the final patch result. The sample is restricted to ESLint and does not measure a causal effect of SIE on patch success. [Public release evidence](https://github.com/Kotagiri0/jira-ai-engineer/releases/tag/v0.1.0)
