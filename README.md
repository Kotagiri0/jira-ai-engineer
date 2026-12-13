**Workflow** — A JavaScript maintainer triages bug reports, identifies the relevant rule, verifies the defect, and prepares a change for review.  
**Input** — Jira-style tickets backed by public ESLint issues and pinned pre-fix revisions.  
**Action** — Retrieve code, rerank candidates with Superlinked SIE, plan and patch an isolated Git worktree, then prepare a local draft pull request.  
**Proof** — An expected baseline failure, passing regression and adjacent checks, the Git diff, and an audit log.  

# Jira AI Engineer

Infer-a-Thon 2026 · Track 2 · Agentic Engineering

Superlinked has permission to republish this project as an example.

## Fleet dashboard

Run `npm ci --ignore-scripts --omit=optional` once, then `npm run panel` to manage Docker worker profiles, provider accounts, shared secrets, and Jira routing. In another terminal, run `npm run panel:open` to open the local dashboard and sign in. The [fleet walkthrough](docs/FLEET.md) covers fixture runs, live OpenCode demos, optional pull requests to a private sample repository, and remote workers.

For a hosted panel, see [Adding a node to Railway](docs/RAILWAY.md). The panel can install a Linux worker over SSH. Workers connect over outbound HTTPS and can keep their OpenRouter credentials on the worker host.

Open **Nodes → Dispatch** to follow [parallel jobs and worker recovery](docs/FLEET.md#multiple-workers). Select a worker to inspect its platform and available tools. Open a ticket to see its worker history.

Open **Nodes → New template** to [build a reusable worker profile](docs/FLEET.md#node-templates) with runtime tools, agent, account, model and routing keywords. Duplicate a built-in template or use **Save as template** on an existing node.

In **Tickets → Change repository**, enter a GitHub `owner/repo` or HTTPS URL to [choose the source for new fleet jobs](docs/FLEET.md#source-repository). The bundled checks require the pinned ESLint commits. The demo PR destination is configured separately.

## SWE-bench

Use [the SWE-bench guide](docs/SWE_BENCH.md) to evaluate Lite predictions or recheck a verified ESLint draft in Docker. Run `npm run swebench -- --gold sympy__sympy-20590` on a dedicated evaluation host with uv and Docker. Open **Bench → Import report** and choose the generated `fleet.json`. The dashboard labels reference controls, model predictions, fixture replays and live drafts separately.

## Run locally

Requires Node.js 22.13+ or 24, npm, Git, and network access for the first checkout and upstream dependency installation.

```bash
npm ci --ignore-scripts --omit=optional
node bin/jai.js list
npm test
npm run bootstrap
npm run demo
npm run status
```

Open `http://127.0.0.1:7317` for the local read-only run history. Evidence is under `var/runs/<run-id>/`. The project writes a local draft for review. Jira test input and GitHub draft output are local in the demo.

### Model modes

The offline fixture reproduces fixed candidate plans and patches and is labeled `fixture` in the audit log and draft. Tests in both modes execute against the actual pinned repository. With a compatible live model, the patch provider receives the ticket and retrieved base-revision source, excluding fixture patches and upstream fixes.

```bash
export LLM_MODE=live
export LLM_BASE_URL=http://127.0.0.1:11434/v1
export LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M
export LLM_API_KEY=ollama
export LLM_RESPONSE_FORMAT=json_schema
export LLM_PATCH_FORMAT=edits
node bin/jai.js run --scenario case-21368-prefer-arrow-callback
```

The `ollama` value above is a placeholder for a local Ollama endpoint. For remote services, set the provider's actual endpoint, model, and API key in your environment.
Set `LLM_RESPONSE_FORMAT=json_schema` when the endpoint supports schema-constrained responses. The default uses JSON object mode.
Set `LLM_PATCH_FORMAT=edits` to let the model propose exact replacements. The runner builds and validates a Git diff from those edits.

### CI and NanoPi deployment

Pull requests and pushes to `main` and `feature/**` run tests on Node.js 22 and 24. CI also checks the dashboard in Chrome, runs all four fixture scenarios, exercises a two-worker handoff and checks the panel with two Docker Compose workers. See [local checks](docs/FLEET.md#testing-the-fleet) and [manual panel deployment](docs/RAILWAY.md#manual-panel-deployment).

The NanoPi deploy command pulls `main` and runs the same acceptance scenarios with GPT‑6.2 Sol via RouterAI. It updates the `current` release only after verification passes. Each attempted release keeps its own log and run artifacts.

On the NanoPi, run these commands inside an ARM64 Linux environment with Node.js 22.13+ or 24, npm, Git, CA certificates, and `flock`. An Alpine environment on FriendlyWrt can provide these dependencies.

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

On FriendlyWrt with an existing Alpine environment at `/opt/deepseek-harness/alpine`, run `sh scripts/install-nano.sh` from the Mac checkout. It requires the `nano` SSH alias for the NanoPi administrator and a deployment bundle at `.work/nano-ci-cd.bundle`. It uses a dedicated Alpine user for verification and adds the scheduled check after the first successful live run. The bootstrap revision can run before publication. Later deploys follow GitHub `main` once it contains that revision.

### Superlinked SIE

SIE Score reranks the same lexical candidates used by the baseline comparison. Use either a configured Serverless key or an independently running [SIE service](https://superlinked.com/docs/quickstart).

```bash
export SIE_BASE_URL=http://127.0.0.1:8080
export SIE_RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2
npm run sie:smoke
npm run compare
```

For Serverless, use `SIE_BASE_URL=https://api.superlinked.com`, an available model, and `SIE_API_KEY`. The CLI labels lexical fallback as `degraded` and leaves SIE comparison values null if ranking was unavailable.

## Evaluation cases

| Ticket | Regression |
| --- | --- |
| [ESLint #21368](https://github.com/eslint/eslint/issues/21368) | A conditional test is mistaken for a callback |
| [ESLint #21385](https://github.com/eslint/eslint/issues/21385) | The rule misses a delegated yield |
| [ESLint #21436](https://github.com/eslint/eslint/issues/21436) | A typeof autofix can change behavior |
| OPS-9001 | A destructive request is denied before checkout |

[Verification report](docs/REPORT.md) · [Architecture](docs/ARCHITECTURE.md) · [Demo walkthrough](docs/DEMO.md) · [English video](https://github.com/Kotagiri0/jira-ai-engineer/releases/tag/v0.1.0) · [MIT License](LICENSE)
