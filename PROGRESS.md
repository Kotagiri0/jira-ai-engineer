# Jira AI Engineer · 12 December 2026

Development is local on top of public revision `9928f5a`. The active NanoPi release and scheduler are unchanged. All new drafts are local.

- SSH to NanoPi works. The isolated preflight uses Node 24.22.3, the Alpine jai account and Bubblewrap. The latest fixture and targeted #21449 control both passed through the SSH helper.
- GPT-6.2 Sol selected the target file on 10/10 original tasks. Four patches passed. The second set produced one verified patch before four dependency cache errors. All five additional reference controls passed on the device after the cache fix.
- Six verified commits including the separate JSON example passed 15/15 repeated checks. The [offline archive](docs/nano-review.html) includes both failed and successful attempts. See [results](docs/nano-results.json) and [methodology](docs/HOLDOUT.md).
- RouterAI returned HTTP 402. The SIE tunnel was unavailable, so the new results cover lexical retrieval. The earlier live SIE evidence is preserved separately in the [report](docs/REPORT.md).
- After restoring provider access, check SIE with `sh scripts/nano-check.sh sie-smoke`, then run the missing additional tasks with `SIE_ENABLED=1 sh scripts/nano-check.sh fresh 21449,21323,21424,21322`. Retest #21495 separately. A new complete ten-case batch is needed to evaluate the 50% target under consistent settings.
