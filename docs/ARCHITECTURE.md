# Architecture

```mermaid
flowchart LR
    Ticket[Jira ticket] --> Policy[Ticket policy]
    Policy --> Base[Pinned Git worktree]
    Base --> Lexical[Lexical candidate selection]
    Lexical --> SIE[Superlinked SIE Score]
    SIE --> Model[Plan and patch provider]
    Model --> Gate[Patch gate]
    Gate --> Verify[Independent verification]
    Verify -->|Repair budget| Model
    Verify -->|All checks pass| Draft[Local draft PR]
    Policy --> Audit[Run and audit store]
    Verify --> Audit
    Draft --> Audit
```

The fixture adapter uses the same normalized ticket shape as the Jira client. A run creates a branch from a pinned ESLint commit and runs the baseline regression before proposing a patch. The lexical index searches tracked source and documentation. SIE reranks those candidates, and the audit log identifies a fallback when the endpoint is unavailable.

The model returns structured data. It selects from retrieved editable paths and proposes a patch. The application validates the diff, performs a dry run with Git, and reruns the regression and adjacent checks. Before creating the draft, it compares the staged Git tree with the tree recorded before the checks and verifies that the base revision still matches. A failed patch can be repaired within the configured budget. Expected upstream files are reserved for retrieval evaluation.

Each run records the inputs, check exit codes, plan, verified patch, approval status, and a draft body. The status UI reads those records on loopback. GitHub publishing and branch merging are outside the demo's execution path.

## Execution boundaries

- The CLI accepts versioned scenarios, JSON input or one read-only Jira issue. New inputs require an operator-owned verification profile. Their check commands come from the project, never from a ticket or model response.
- Patch targets are validated against editable roots, size limits, and on-disk paths. The dry run and applied diff provide additional validation.
- The preview digest binds the run, base, commit, patch digest, destination, title and body. Publication requires an explicit CLI decision. The adapter only targets writable ESLint forks.
- Child checks receive a reduced environment. Worktrees isolate Git state. Live checks use Docker by default. NanoPi preflight uses unprivileged Bubblewrap. Both isolate checks with read-only mounts and no network. Only Docker runs with successful SIE retrieval can proceed to publication review. The host still needs a trusted base revision, profile and dependency cache.
