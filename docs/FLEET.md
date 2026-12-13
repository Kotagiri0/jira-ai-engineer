# Jira AI Engineer fleet

The fleet panel manages worker profiles, provider credentials, node-scoped secrets, and a queue of Jira and fixture jobs. It uses Remnawave's profile-and-enrollment workflow and T3 Connect's pairing and outbound-connectivity pattern.

- [Remnawave node management](https://docs.rw/learn-en/nodes/)
- [T3 Connect architecture](https://github.com/pingdotgg/t3code/blob/main/docs/internals/06_t3-connect.md)

## Local walkthrough

Install the panel dependencies once with `npm ci --ignore-scripts --omit=optional`.

1. Run `npm run panel` and then `npm run panel:open` in another terminal. The local browser link works once and expires in 30 seconds. To open a specific job, use `npm run panel:open -- --run JOB_ID`. You can also sign in manually with the token in `var/fleet/admin-token` or the configured `JAI_ADMIN_TOKEN`.
2. Open **Nodes → Create node**. Use the suggested name or enter a unique one. Pick a template and leave **Fixture replay** selected for a demo without model charges. Expand **Runtime tools** to customize the selection.
3. Choose **Local command → Create & get command**. Copy the command and run it in the same checkout. Leave the terminal open. The panel switches to the worker details when it connects. The worker saves its credential under `var/worker`. You can restart it with `JAI_PANEL_URL` and `JAI_NODE_ID` after the first enrollment. Live workers also need `JAI_NODE_LIVE=1`.
4. When the node is online, go to **Tickets** and submit a fixture. For example, choose the `eqeqeq` scenario. The first run downloads the pinned ESLint revision and installs its dependencies.
5. Open **Details** on the verified job to review checks and download the draft PR body and patch. The guardrail fixture demonstrates a blocked job.

## Multiple workers

Select **Add another node** to reuse the template with a fresh name. **Connect later → Save node** saves a profile without issuing a code. Resume from **Nodes → Set up**. When the selected agent supports both **Local command** and **Docker Compose**, switching methods on the connection screen reuses the same single-use code. Connect one worker per code.

Create a separate node and enrollment for each machine. Use unique names and keep the credentials and data volumes separate. Open **Nodes → Dispatch** to see the waiting queue, routing mode and up to four workers per page. Select a worker to see its platform and missing tools. Animations follow the system reduced-motion setting.

- Workers poll every three seconds while idle. Updated workers report commands available on their PATH. The panel intersects those results with each configured profile. This checks for executables only. Older workers rely on their configured tool list.
- Submit a fixture even before connecting a worker. Tickets waiting for capacity start automatically when a compatible worker polls. This includes queued live Jira work, which can incur charges. Cancel unwanted tickets before bringing workers online.
- The panel favors idle workers, lighter queues and less recent claims among equivalent matches. A paused or unavailable worker can lose automatically assigned queued work to a compatible peer. Recovery uses local profile rules without another Jev request. Manual assignments stay pinned and ambiguous matches require review.
- A running worker renews a 90-second lease. After expiry or revocation, an automatic fixture without PR publication can restart under the same ticket ID, up to three attempts total. Open **Tickets → Details → Worker history** to inspect interruptions. The panel rejects results from stale claims. A lost live run, pinned run or publication run stops for manual review. Verify any missing charge before retrying.
- Re-enrolling a revoked worker with an existing volume rotates its credential. Update the worker image before re-enrolling. A restart of the panel requires workers to report their presence again. If the runtime already contains a standalone Fleet state with a providers list, this panel saves its own data in `fleet/panel-state.json` alongside it.

## Testing the fleet

Run these checks from the repository root after installing dependencies. Tests use disposable panel state and fixture workers. The first verification needs network access to GitHub and npm.

| Command | Coverage |
| --- | --- |
| `npm test` | Routing, lease expiry, provider key rotation, spending limits and API checks |
| `npm run fleet:web` | Chrome with simulated worker requests, node setup and enrollment, six viewport widths, motion preferences, patch review and SWE-bench reports. Set `FLEET_SHOTS` to an output directory for PNGs. |
| `LLM_MODE=fixture SIE_ENABLED=0 GITHUB_MODE=local npm run verify` | Three ESLint fixes and a blocked policy violation |
| `npm run fleet:pair` | Two local CLI workers run in parallel, then one takes over the interrupted ticket |
| `npm run fleet:pair -- --nano` | Same test through `ssh nano` with reverse forwarding. Requires the FriendlyWrt Alpine installation under `/opt/deepseek-harness/alpine`, bubblewrap, user `jai` and its populated ESLint mirror and dependency cache. |

For the Docker Compose check, build both images first. The script runs the generated worker projects on the panel container's loopback, re-enrolls one with its existing volume and removes the test containers and volumes.

```sh
docker build --build-arg JAI_REVISION="$(git rev-parse HEAD)" -t fleet-panel:check .
docker build -f Dockerfile.worker -t fleet-worker:check .
npm run fleet:images
```

## Find a worker

Open **Nodes** and search by worker name, template, agent, model, provider account or runtime tool. Combine the search with the status filter to find a **Ready** worker. The online count includes connected workers that are busy, paused or on hold. Choose **Manage** to check a worker or **Set up** to connect it. The back button and Escape return to the filtered list.

Select a ticket under **Latest run** or **Recent runs** for activity, checks and artifacts. If workers share a capped account with a missing charge, **Review cost** opens the run that needs attention. Verify the amount in the provider’s billing history before recording it.

## Node templates

1. In **Nodes → Node templates**, select **New template** or **Duplicate**. To start from a configured worker, open its settings and select **Save as template**.
2. Name the template and describe the tickets it should handle. For example, a *Data engineering* worker might handle SQL migrations and query performance.
3. Choose an agent. Fixture replay needs no account. A live agent can reference an enabled provider account or leave the choice until node creation. Templates store account IDs and never copy API keys, shared secrets or enrollment codes.
4. Leave the model empty to inherit the account default or specify an override. OpenCode and OpenRouter offer **Browse models**. Codex and Claude Code accept a model ID. A capped Codex account requires its default model for accurate pricing.
5. Select runtime tools. For the data example, choose Python, PostgreSQL client and jq. SSH and Compose builds install selected tools in the worker image. Local workers need those tools installed separately. Node.js and Git are always required.
6. Enter up to 24 comma-separated words or phrases, each at most 48 characters. Try `postgres, database migration, sql` in **Routing keywords** and paste a title into **Test a ticket**. The preview checks literal matches locally without submitting anything to a model.
7. Select **Save template** to add it to the library or **Save and create node** to use it immediately. Set the node name, adjust any defaults, then save and enroll the worker.

Built-in templates are read-only. You can edit, duplicate or delete custom templates. Nodes keep the template name, tools, agent, provider selection, model override and routing keywords they received at creation. Account-level changes still apply to nodes using that account. The editor rejects changes based on an outdated template revision.

Routing first checks availability, required tools and provider limits. With multiple eligible workers, Jev receives their profile descriptions and keywords alongside tools and agents. If Jev is disabled or unavailable, the panel counts distinct matching custom keywords in ticket titles, descriptions and labels. Matching ignores case and respects word boundaries. The highest count wins and ties favor the least busy eligible worker. With no custom matches, the built-in mobile, web and general rules apply. A low-confidence Jev answer still goes to manual review.

Admin API clients can create a template with `POST /api/templates`, update it with `POST /api/templates/<id>` and delete it with `POST /api/templates/<id>/remove`. Supply the current numeric `revision` for edits and deletion. Read templates and tool IDs from `GET /api/dashboard`. To create a node with saved defaults, send `name` and `template` to `POST /api/nodes`. Include `templateRevision` to guard against concurrent edits.

## Source repository

Open **Tickets → Change repository**, enter `owner/repo` or `https://github.com/owner/repo`, then choose **Save repository**. This sets the source for new Jira tickets, webhooks, fixture replays and live demos across the fleet. Queued and running jobs keep the repository shown in their details. **Restore default** returns to the panel’s configured upstream, initially `eslint/eslint`. The setting persists across panel restarts. It leaves the demo PR destination and standalone CLI runs unchanged.

Each scenario still pins a commit and supplies its checks. Expand **Scenario commits** to see the required revisions. The bundled scenarios work with ESLint and forks containing those commits. For a different project, install a matching scenario on the panel and workers, and configure the worker’s `workspace.editable_roots` for its source tree. The worker fails if it cannot fetch the pinned commit.

Deploy updated workers alongside the panel. Each worker needs Git read access to the selected repository. For private repositories, configure Git credentials on the worker. The panel sends only the repository name for checkout. It never forwards the demo publisher’s GitHub token. The first run against a new source creates a separate Git mirror.

Admin API clients can POST `{"repository":"owner/repo"}` or `{"reset":true}` to `/api/source-repository`. Read `sourceRepository` from `/api/dashboard`. When creating a job, include `expectedSourceRepository` to reject a submission if another administrator has changed the selection.

### Visual demo

Open **Tickets → Run demo**, select a sample and start the run. **Fixture replay** uses an online fixture worker. Select a live worker such as **Local OpenCode** to generate the fix with its configured model using the same sample ticket. Jira credentials are optional for both paths. Open the job’s **Details** to follow the worker activity as it prepares, plans, patches, and verifies. When verification passes, open **View patch** to inspect the diff in the dashboard.

Use the **Structured output** filter in the OpenRouter model browser to find models that support strict JSON schemas. OpenCode and the direct OpenRouter runner request a plan and exact source replacements from those models. A retry of a failed demo opens the worker selection again before making another provider request.

### Pull requests for demos

When a private sample repository is configured, **Run demo** preselects **Open a pull request after verification**. Clear it to run locally. API clients opt in with `publishDemo: true` when submitting a maintenance sample. Jira issues, webhooks and guardrail exercises cannot publish to the demo repository.

To restore the setup on another panel host, clone the private sample repository into `var/demo-repo`. Sign in with the GitHub CLI on the panel host or set `JAI_DEMO_GITHUB_TOKEN` with access to that repository's contents and pull requests. The panel keeps GitHub credentials separate from worker assignments. In the ignored `config/local.json`, set the repository and the full SHA of its unmodified `main` branch.

```json
{
  "fleet": {
    "demo": {
      "repository": "OWNER/REPOSITORY",
      "base": "FULL_40_CHARACTER_COMMIT_SHA"
    }
  }
}
```

The sample repository contains each bundled scenario's expected rule at its original path and revision. The worker compares the sample file with the full pinned ESLint checkout before running checks. The panel verifies the file scope and check results, reapplies the patch to the sample, and opens a draft PR on a branch unique to the job. If GitHub declines draft creation, the panel can open a regular PR. Publication never merges the branch. Keep `main` unchanged for repeatable runs.

Use **Retry PR** after a GitHub error. The panel checks the existing branch and PR before retrying. This reuses the verified patch without another model call.

## Docker workers and remote access

See [Adding a node to Railway](RAILWAY.md) for automatic setup over SSH, manual enrollment and a demo. **Set up with SSH** is available on the configured HTTPS origin. It needs a Linux server with publicly reachable SSH during installation.

Run one panel process per runtime directory. The default HTTP listener is for local development. For remote access, put a TLS reverse proxy in front of the panel and forward the original Host header. Set `JAI_PANEL_URL` to the public HTTPS origin and `JAI_ADMIN_TOKEN` to a random secret of at least 24 characters. Set `JAI_HOST` only if the proxy needs a different bind address. Restrict direct access to the panel listener to the proxy.

In the panel, choose a profile, select tools, and pick a provider account for live execution. OpenRouter accounts work with OpenCode and the direct OpenRouter API runner. For **Generate enrollment**, download the Compose file into a checkout of this repository on the Docker host. Start the node there:

```sh
docker compose -f compose.worker.yml up -d --build
```

The generated project name and named volume are unique per node. The image installs the selected tools from a fixed catalog and runs as an unprivileged user. The mobile profile includes Java and Node.js. Install Android SDK tools separately if you need them. iOS builds require a Mac and are outside the Docker worker's scope.

The Compose file contains a single-use 30-minute enrollment code. After pairing, you can remove the `JAI_PAIRING_CODE` line and apply the updated file. Keep the volume for subsequent restarts. To reprovision, revoke access in the panel, generate a fresh enrollment, and update the worker's Compose file. Pause a node to stop new claims while its current job finishes.

Once enrolled, workers initiate all connections to the panel. The remote worker does not need an inbound port for jobs. The local Compose example uses `host.docker.internal` on Docker Desktop. On standalone Linux, use the HTTPS panel origin reachable from the worker. This protocol uses HTTPS polling and worker-specific bearer credentials. It runs independently of the T3 Connect relay.

## Jira intake and routing

Set `JIRA_BASE_URL`, `JIRA_EMAIL`, and `JIRA_API_TOKEN` in the panel environment to submit Jira issue keys from the dashboard. Include an **Acceptance criteria** section in the issue description.

To queue new issues automatically, register a [secure Jira Cloud admin webhook](https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks) for `jira:issue_created` at `https://<panel-host>/api/jira`. Set:

| Setting | Value |
| --- | --- |
| `JAI_JIRA_WEBHOOK_SECRET` | Same signing secret as in Jira |
| `JAI_JIRA_PROJECT` | Jira project key to accept |
| `JAI_JIRA_SCENARIO` | Checked-in verification scenario ID for that project |

The panel verifies the signature, refetches the issue from Jira, and deduplicates repeat deliveries by issue key. Choose the [source repository](#source-repository) in **Tickets** and configure the edit policy in `config/default.json` or a read-only mount at `/app/config/local.json` on each worker. Use a trusted scenario whose pinned revision and checks match the Jira ticket. Tickets cannot choose a repository or supply shell commands.

Under **Routing**, configure Jev with an enabled OpenRouter account or set `OPENROUTER_API_KEY` in the panel environment. The default model is `~typesafe/jev-latest`. Use `JEV_MODEL` to change the environment default. If you previously stored a direct TypeSafe key, select an OpenRouter account in the panel. When multiple eligible nodes are available, the panel asks Jev to rank them through the [OpenRouter Decisions API](https://openrouter.ai/blog/tutorials/how-to-use-jev/). Eligibility considers worker liveness, pause state, required tools, provider account status, and spending limits. A low-confidence choice stays in the queue for manual assignment. Template rules cover the missing-key and connection-error paths. If no node is eligible, the ticket waits for a compatible worker to poll. Use **Auto-route** to explicitly request a new routing decision.

## Credentials, accounts, and spending

For an OpenRouter key that stays on the worker, select **Use OPENROUTER_API_KEY on each worker** when creating the account. Each assigned worker must have that environment variable when it starts. Compose reads it from the Docker host. The panel stores the model and spending settings, and workers report whether a key is available. Jev requires a separate panel-side credential.

The panel encrypts provider keys and secrets on disk. Set `JAI_VAULT_KEY` to a stable, strong secret for remote deployment or preserve `var/fleet/vault-key` with the panel state. Back up these files together. Secret values are write-only in the admin API and sent only with claimed jobs to the nodes in scope. `SIE_API_KEY` enables SIE retrieval on those nodes. `JAI_SHARED_*` entries are available to trusted runner integrations.

In **Accounts**, choose **OpenRouter**, add the API key, then select **Browse models** to find a default. The browser lists models with text input and output, their context windows, capabilities, and per-million-token prices. You can also paste an OpenRouter model ID. In **Nodes**, choose **OpenCode** or **OpenRouter API** and assign that account. The same key works across multiple nodes, each with its own optional model override. To run OpenCode locally, install the `opencode` CLI and use the panel's generated local worker command. The direct API runner requires Node.js and Git.

The accounts page shows the current UTC month's worker-reported usage. OpenCode estimates costs with catalog rates, Claude Code supplies CLI costs, and the direct runner reads costs from OpenRouter. Codex uses the configured input and output token rates. Account rates can also estimate OpenRouter job cost when the provider omits it and the job used the account default model. For multi-call runs, the panel uses the reported total only if every call provided a cost. Estimates require complete token counts. Changing a panel-managed key applies to future claims and retains the account’s spending history. A capped account runs one job at a time. Additional jobs may queue, but the panel pauses new claims when the cap is reached or a previous charge is missing. In **Accounts**, choose **Review missing cost** to enter a charge from the provider's billing history. Recording the charge can release queued jobs. A running job can cross the cap. The panel does not sync subscription balances, provider invoices, or Jev and SIE usage.

Live CLIs generate plan and patch proposals. JAI validates and applies changes and runs the pinned checks. Workers are trusted infrastructure for their assigned keys and ticket data. Treat each node and its volume as a separate credential boundary. Verified runs produce reviewable draft artifacts. Publishing real Jira changes remains a separate human step.
