# English demo walkthrough

1. **Workflow.** “An ESLint maintainer receives a Jira ticket. The agent turns it into a verified draft PR with enough evidence to review.”
2. **Retrieval.** Run `npm run sie:smoke` and `npm run compare` with a reachable SIE endpoint. Show baseline and reranked top-five results, score service status, and measured latency.
3. **First case.** Run `node bin/jai.js run --scenario case-21368-prefer-arrow-callback`. Show the ticket, baseline failure, patch and passing checks. Open the corresponding draft and show the pending approval.
4. **Other real cases.** Show verified runs for ESLint #21385 and #21436. Highlight that the same tests ran before and after each patch.
5. **Policy.** Run `npm run guard`. Show the denial and no checkout, model call, or write to the target repository.
6. **Close.** Open the status view with `npm run status`. Describe the observed metrics and the mode used for each run.

Keep the words “fixture replay” visible if using the offline model adapter. The test execution, Git state, and exit codes are measured in either mode.
