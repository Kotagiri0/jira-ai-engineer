**Workflow** — A JavaScript maintainer triages bug reports, identifies the relevant rule, verifies the defect, and prepares a change for review.  
**Input** — Jira-style tickets backed by public ESLint issues and pinned pre-fix revisions.  
**Action** — Retrieve code, rerank candidates with Superlinked SIE, plan and patch an isolated Git worktree, then prepare a local draft pull request.  
**Proof** — An expected baseline failure, passing regression and adjacent checks, the Git diff, and an audit log.  

# Jira AI Engineer

Infer-a-Thon 2026 · Track 2 · Agentic Engineering

Superlinked has permission to republish this project as an example.

## Run locally

Requires Node.js 22.13+ or 24, npm, Git, and network access for the first checkout and upstream dependency installation.

```bash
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
node bin/jai.js run --scenario case-21368-prefer-arrow-callback
```

The `ollama` value above is a placeholder for a local Ollama endpoint. For remote services, set the provider's actual endpoint, model, and API key in your environment.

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
