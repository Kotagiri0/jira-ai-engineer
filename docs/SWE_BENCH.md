# Evaluating patches with SWE-bench

Fleet uses the [SWE-bench harness](https://github.com/SWE-bench/SWE-bench) through the pinned Python package `swebench==5.0.2`. The evaluator runs separately from the panel. It accepts patches you supply or a built-in reference patch. It never calls a model or publishes a pull request.

## First run

Use an isolated, disposable Docker host without credentials or access to sensitive services. Evaluation executes repository code, patches and test scripts. The upstream harness requests `SYS_ADMIN` for its containers. Keep the Docker socket off the Fleet web server.

Install Node.js, npm, Git, uv and the Docker CLI on the evaluation host. The CLI and Python Docker SDK must reach the same running daemon. Set `DOCKER_HOST` explicitly when using a non-default socket. On ARM64, Lite requires Linux amd64 emulation. Allow several GB of disk per image. The harness removes containers and keeps images for reuse.

From the repository root, run a reference control.

```bash
docker info
npm run swebench -- --gold sympy__sympy-20590
```

The first invocation installs Python 3.12 and the script dependencies through uv, downloads the [pinned Lite test split](https://huggingface.co/datasets/SWE-bench/SWE-bench_Lite/tree/b0dde1093fe417d83b7184254edf8199c1f0dff5/data), checks its SHA-256 digest and pulls the selected image. Use `--lite-file /path/to/test.parquet` for a local copy with the same digest. The image tags and ESLint npm dependency tree can change over time.

Open the panel with `npm run panel` and `npm run panel:open` in separate terminals. Under **Bench → Import report**, select the printed `var/swebench/jai-…/fleet.json` path. When running remotely, transfer only this summary to the machine with the browser. The full directory contains source diffs, reference solutions and logs. Keep it private. Set `JAI_RUNTIME_ROOT` to change the default `var` directory.

## Evaluate predictions on Lite

Prepare a JSONL file with one object per instance, a single model name and a unified Git diff in each `model_patch`. Use an empty string to record an unanswered task. For example, package one existing diff from the correct base revision.

```bash
node -e 'console.log(JSON.stringify({
  instance_id: "sympy__sympy-20590",
  model_name_or_path: "my-agent",
  model_patch: require("node:fs").readFileSync("candidate.patch", "utf8")
}))' > predictions.jsonl
npm run swebench -- --predictions predictions.jsonl --workers 1 --timeout 900
```

The runner rejects unknown or duplicate IDs and mixed models. Use `--gold` for reference controls. The default is one worker and 900 seconds per test run. The limits are eight workers and 3600 seconds. Image downloads and builds take additional time.

## Recheck a Fleet patch

1. Open a verified **Tickets** entry for a bundled `eslint/eslint` scenario. Choose **Export for SWE-bench**. Older workers may lack the base revision and patch digest needed for export. In that case use the original run directory.
2. Run one of the following commands on the evaluation host.

```bash
npm run swebench -- --run /path/to/jai-export.json
npm run swebench -- --run var/runs/ACTUAL_RUN_ID
```

3. Import `fleet.json` in **Bench**. The result links to a visible ticket when its worker run ID, scenario, base revision and patch digest match.

The runner verifies the patch digest, pinned revision and affected paths. It builds an ESLint image from the Git snapshot and the repository's scenario checks. The unpatched regression must fail and the controls must pass before grading. SWE-bench applies the patch and grades the same checks from TAP output. Each row counts check groups, so the upstream Mocha suite counts as one check. Fixture replays use prewritten patches. Live drafts come from the live workflow. Both are custom Fleet tasks outside the Lite dataset.

## Read the results

The resolution rate covers the submitted instances, including errors and empty patches. A subset score only describes that subset. Report the exact IDs and separate controls from model runs. **Fail → pass** counts addressed regressions and **Pass → pass** counts preserved checks. Missing test totals display as a dash. Inspect `logs/run_evaluation/<run-id>/fleet/<instance>/` for failures, including environment issues the harness may leave unclassified.

| Exit code | Meaning |
| --- | --- |
| 0 | All submitted instances resolved |
| 1 | At least one unresolved or empty result |
| 2 | Invalid input, setup failure, harness error, flagged infrastructure failure or unfinished container cleanup |

The panel retains the 20 most recently imported unique summaries. Reimporting an identical report is safe. Conflicting IDs are rejected. Summaries are unsigned and for review only. They cannot change a ticket, authorize publication or run commands. Import the small `fleet.json` summary, up to 256 KiB. The upstream aggregate report and prediction file have different schemas.

## Development checks

`npm test` covers the report store and draft export. `npm run test:swebench` exercises validation and the upstream grader with synthetic logs. `npm run fleet:web` checks the dashboard in Chrome. All three are independent of Docker. Use a real reference control and a verified draft to test the Docker path.
