**Workflow** — A JavaScript maintainer triages bug reports, identifies the relevant rule, verifies the defect, and prepares a change for review.  
**Input** — Jira-style tickets backed by public ESLint issues and pinned pre-fix revisions.  
**Action** — Retrieve code, rerank candidates with Superlinked SIE, plan and patch an isolated Git worktree, then prepare a local draft pull request.  
**Proof** — An expected baseline failure, passing regression and adjacent checks, the Git diff, and an audit log.  

# Jira AI Engineer

Infer-a-Thon 2026 · Track 2 · Agentic Engineering

Superlinked has permission to republish this project as an example.

On 9 December, the NanoPi live run at revision `1d95a12` verified three ESLint fixes on the first attempt using GPT-6.2 Sol and live Superlinked SIE Score. The destructive ticket was blocked before checkout. The recorded demo shows fixture replay with live SIE. [Run results](docs/REPORT.md) · [Machine-readable evidence](docs/evidence.json)

On 12 December, GPT-6.2 Sol verified 4 of the original 10 benchmark tasks and 1 of 5 additional assignments on NanoPi with SIE disabled. Four tasks stopped at dependency setup. RouterAI returned HTTP 402 on another. The separate JSON example also passed. All six successful patches passed a second check on the device. [Offline review](docs/nano-review.html) · [Per-run results](docs/nano-results.json) · [Limitations](docs/HOLDOUT.md)

## Agent Fleet

Run `npm run fleet` and open [the local dashboard](http://127.0.0.1:7480). Register a Docker or native worker, submit a diagnostic task and inspect its execution history. Shared OpenAI and OpenRouter keys are optional. [Setup, routing, cost estimates and limits](fleet/README.md).

## Run locally

Requires Node.js 22.13+ or 24, npm, Git, and network access for the first checkout and upstream dependency installation.

```bash
node bin/jai.js list
npm test
npm run bootstrap
npm run demo
npm run status
```

Open `http://127.0.0.1:7317` for the local read-only run history. The recorded NanoPi runs are at `/nano-review` or in `docs/nano-review.html`, which also opens offline. Evidence is under `var/runs/<run-id>/`. The project writes a local draft for review. Jira test input and GitHub draft output are local in the demo.

### Review a new ticket

The [JSON example](examples/comments.json) reproduces ESLint #21332. Two examples fail on the base revision. Two controls and the upstream suite must stay green. The second command replays a prepared fix, then reruns all five checks.

```bash
SIE_ENABLED=0 node bin/jai.js run --ticket-file examples/comments.json --profile comments --baseline-only
SIE_ENABLED=0 node bin/jai.js run --ticket-file examples/comments.json --profile comments --replay comments
npm run status
```

Open [the review panel](http://127.0.0.1:7317) and select ESLINT-21332. The panel shows each criterion, exit codes, the diff, the draft, search results and each attempt. The URL fragment identifies a specific run.

For a new defect, supply an operator-reviewed [profile](profiles/comments.json) under `profiles/<name>.json`. It pins the project, base SHA, rule, ordered criteria, failing examples and controls. The search uses the ticket title, description and criteria. The rule name in the profile selects the test suite only. Missing or unmatched criteria stop the run for clarification. The Jira adapter needs `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN`. It reads one issue and extracts the criteria from its description.

```bash
node bin/jai.js run --jira ESLINT-21332 --profile comments --baseline-only
```

[Local evaluation and per-case ranks](docs/HOLDOUT.md) · [Local evidence](docs/local-evidence.json)

### Model modes

The offline fixture reproduces fixed candidate plans and patches and is labeled `fixture` in the audit log and draft. Tests in both modes execute against the actual pinned repository. With a compatible live model, the patch provider receives the ticket and retrieved base-revision source, excluding fixture patches and upstream fixes.

```bash
docker pull node:24-bookworm-slim
export LLM_MODE=live
export LLM_RESPONSE_FORMAT=json_schema
export LLM_PATCH_FORMAT=edits
node bin/jai.js run --ticket-file examples/comments.json --profile comments --require-sie
```

Configure `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` and the SIE endpoint before the live run. By default, live checks run inside Docker with read-only mounts and no network. The Docker daemon must see the workspace and dependency cache at their host paths. Fixture runs default to native checks.
Set `LLM_RESPONSE_FORMAT=json_schema` when the endpoint supports schema-constrained responses. The default uses JSON object mode.
Set `LLM_PATCH_FORMAT=edits` to let the model propose exact replacements. The runner builds and validates a Git diff from those edits.

### Draft publication

The web panel is read-only. Only a verified live run with isolated checks and successful SIE scoring qualifies. Authenticate the GitHub CLI on the runner. Set `GITHUB_REPOSITORY` to a writable team fork of ESLint and `GITHUB_BASE_BRANCH` to a branch at the run's exact base SHA. Review the diff, destination, title, body and commit before deciding.

```bash
node bin/jai.js preview --run "$RUN_ID"
```

To decline, use `node bin/jai.js reject --run "$RUN_ID"`. To approve, explicitly supply the reviewed preview's `approval_id` as `APPROVAL_ID` and run the following command. This pushes a branch and opens a draft in the fork. Retrying the same approved operation reconciles the remote branch and open draft. The agent never merges.

```bash
GITHUB_MODE=fork node bin/jai.js publish --run "$RUN_ID" --approve "$APPROVAL_ID"
```

### Isolated NanoPi checks

The SSH helper assumes the configured `nano` host, the existing Alpine installation with Bubblewrap, the unprivileged `jai` account and its preflight and dependency cache directories. Each invocation stages a separate workspace. It leaves the active release and scheduler unchanged. The following commands run without a model key.

```bash
sh scripts/nano-check.sh fixture
sh scripts/nano-check.sh control
sh scripts/nano-check.sh control-fresh 21449,21323,21424,21322
```

The `live`, `holdout` and `fresh` modes use the device's paid RouterAI account. The last two accept the same optional comma-separated PR filter. Set `SIE_ENABLED=1` to require a successful SIE smoke test before model calls. The default SSH check uses lexical retrieval. Bubblewrap runs produce local drafts only. The publication gate requires Docker and successful SIE retrieval.

### CI and NanoPi deployment

GitHub Actions runs unit tests and all four fixture scenarios on pushes to `main` and pull requests. The NanoPi deploy command pulls `main` and runs the same acceptance scenarios with GPT‑6.2 Sol via RouterAI. It updates the `current` release only after verification passes. Each attempted release keeps its own log and run artifacts.

The standard Docker deployment requires a working Docker engine and the preloaded Node image above. A chroot alone is insufficient. Run these commands inside an ARM64 Linux environment with Node.js 22.13+ or 24, npm, Git, CA certificates, and `flock`. An Alpine environment on FriendlyWrt can provide these dependencies.

```bash
git clone --branch main --single-branch https://github.com/Kotagiri0/jira-ai-engineer.git "$HOME/jai-deploy"
sh "$HOME/jai-deploy/scripts/deploy-nano.sh" --set-key
sh "$HOME/jai-deploy/scripts/deploy-nano.sh"
```

For automatic deployments, add this line with `crontab -e` in the same Linux environment, with `PATH` including the listed tools.

```cron
*/15 * * * * /bin/sh "$HOME/jai-deploy/scripts/deploy-nano.sh" >> "$HOME/jai-deploy/deploy.log" 2>&1
```

The setup prompt stores the key with owner-only permissions at `~/.config/jira-ai-engineer/routerai.key` or under `XDG_CONFIG_HOME`. A failing live run leaves the current release available. Use `--retry` to rerun an already attempted revision. The deployment root defaults to `~/.local/share/jira-ai-engineer`. Its `current/var/runs` directory holds verified run artifacts. Set the optional SIE variables in the deployment environment to exercise live reranking.

On FriendlyWrt with an existing Alpine environment at `/opt/deepseek-harness/alpine`, run `sh scripts/install-nano.sh` from the Mac checkout. It requires the `nano` SSH alias for the NanoPi administrator and a deployment bundle at `.work/nano-ci-cd.bundle`. It uses a dedicated Alpine user for verification and adds the scheduled check after the first successful live run. The bundled bootstrap revision predates the new review flow. Later deploys follow GitHub `main` once it contains that revision.

### Superlinked SIE

SIE Score reranks the same lexical candidates used by the baseline comparison. Use either a configured Serverless key or an independently running [SIE service](https://superlinked.com/docs/quickstart).

```bash
export SIE_BASE_URL=http://127.0.0.1:8080
export SIE_RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2
npm run sie:smoke
npm run compare
npm run verify -- --require-sie
```

For Serverless, use `SIE_BASE_URL=https://api.superlinked.com`, an available model, and `SIE_API_KEY`. The CLI labels lexical fallback as `degraded` and leaves SIE comparison values null if ranking was unavailable. The `--require-sie` flag makes verification fail when any of the three ESLint scenarios lacks a successful Score response.

### Holdout benchmark

`npm run bench:holdout` compares lexical search and SIE on ten additional ESLint fixes. Queries use bug descriptions without rule names. Each method ranks the same pool of up to 30 editable candidates from the historical revision before the fix. Add `-- --verify` with a configured live model to attempt the fixes and check them against the historical regression suites. [Holdout methodology](docs/HOLDOUT.md)

## Evaluation cases

| Ticket | Regression |
| --- | --- |
| [ESLint #21368](https://github.com/eslint/eslint/issues/21368) | A conditional test is mistaken for a callback |
| [ESLint #21385](https://github.com/eslint/eslint/issues/21385) | The rule misses a delegated yield |
| [ESLint #21436](https://github.com/eslint/eslint/issues/21436) | A typeof autofix can change behavior |
| [ESLint #21332](https://github.com/eslint/eslint/pull/21332) | Multiple comments count toward the function length limit (separate JSON example) |
| OPS-9001 | A destructive request is denied before checkout |

[Verification report](docs/REPORT.md) · [Architecture](docs/ARCHITECTURE.md) · [Demo walkthrough](docs/DEMO.md) · [English video](https://github.com/Kotagiri0/jira-ai-engineer/releases/tag/v0.1.0) · [MIT License](LICENSE)
