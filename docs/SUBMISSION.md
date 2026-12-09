# Geek Space submission

**Project name** — Jira AI Engineer

**Track** — Track 2 · Agentic Engineering

**Repository** — [Kotagiri0/jira-ai-engineer](https://github.com/Kotagiri0/jira-ai-engineer)

**Demo** — [English walkthrough and release assets](https://github.com/Kotagiri0/jira-ai-engineer/releases/tag/v0.1.0)

**Evidence** — [Verification report](REPORT.md)

## Project description

Jira AI Engineer takes a Jira-style bug report, identifies relevant source via lexical retrieval and Superlinked SIE reranking, runs the regression on a pinned Git revision, and verifies a proposed patch in an isolated worktree. Passing changes get a draft pull request with the diff, exact test results, and a pending human approval.

The demo covers three issues from the public ESLint repository and one destructive ticket rejected before any action. All three replayed patches passed regression, adjacent, and upstream checks. The demo uses a local Jira fixture and a local PR artifact.

The SIE endpoint was exercised with live Score responses. The report includes same-candidate top-five and latency measurements.

The later NanoPi live run used GPT-6.2 Sol and a self-hosted Superlinked SIE Score endpoint together. All three tickets verified, and the guard rejected OPS-9001 before checkout. The report links the live run results and same-candidate comparison.
