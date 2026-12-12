# Jira AI Engineer fleet

The fleet panel manages worker profiles, provider credentials, node-scoped secrets, and a queue of Jira and fixture jobs. It uses Remnawave's profile-and-enrollment workflow and T3 Connect's pairing and outbound-connectivity pattern.

- [Remnawave node management](https://docs.rw/learn-en/nodes/)
- [T3 Connect architecture](https://github.com/pingdotgg/t3code/blob/main/docs/internals/06_t3-connect.md)

## Local walkthrough

Install the panel dependencies once with `npm ci --ignore-scripts --omit=optional`.

1. Run `npm run panel` and then `npm run panel:open` in another terminal. The local browser link works once and expires in 30 seconds. To open a specific job, use `npm run panel:open -- --run JOB_ID`. You can also sign in manually with the token in `var/fleet/admin-token` or the configured `JAI_ADMIN_TOKEN`.
2. In **Nodes**, pick a template, choose **Fixture replay**, and save the node.
3. Generate an enrollment. Run the **Local worker** command in the same checkout. The worker saves its credential under `var/worker`. You can restart it with `JAI_PANEL_URL` and `JAI_NODE_ID` after the first enrollment. Live workers also need `JAI_NODE_LIVE=1`.
4. When the node is online, go to **Tickets** and submit a fixture. For example, choose the `eqeqeq` scenario. The first run downloads the pinned ESLint revision and installs its dependencies.
5. Open **Details** on the verified job to review checks and download the draft PR body and patch. The guardrail fixture demonstrates a blocked job.

### Source repository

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

Under **Routing**, configure Jev with an enabled OpenRouter account or set `OPENROUTER_API_KEY` in the panel environment. The default model is `~typesafe/jev-latest`. Use `JEV_MODEL` to change the environment default. If you previously stored a direct TypeSafe key, select an OpenRouter account in the panel. When multiple eligible nodes are available, the panel asks Jev to rank them through the [OpenRouter Decisions API](https://openrouter.ai/blog/tutorials/how-to-use-jev/). Eligibility considers worker liveness, pause state, required tools, provider account status, and spending limits. A low-confidence choice stays in the queue for manual assignment. Template rules cover the missing-key and connection-error paths. If no node is ready, use **Auto-route** again when a worker connects.

## Credentials, accounts, and spending

For an OpenRouter key that stays on the worker, select **Use OPENROUTER_API_KEY on each worker** when creating the account. Each assigned worker must have that environment variable when it starts. Compose reads it from the Docker host. The panel stores the model and spending settings, and workers report whether a key is available. Jev requires a separate panel-side credential.

The panel encrypts provider keys and secrets on disk. Set `JAI_VAULT_KEY` to a stable, strong secret for remote deployment or preserve `var/fleet/vault-key` with the panel state. Back up these files together. Secret values are write-only in the admin API and sent only with claimed jobs to the nodes in scope. `SIE_API_KEY` enables SIE retrieval on those nodes. `JAI_SHARED_*` entries are available to trusted runner integrations.

In **Accounts**, choose **OpenRouter**, add the API key, then select **Browse models** to find a default. The browser lists models with text input and output, their context windows, capabilities, and per-million-token prices. You can also paste an OpenRouter model ID. In **Nodes**, choose **OpenCode** or **OpenRouter API** and assign that account. The same key works across multiple nodes, each with its own optional model override. To run OpenCode locally, install the `opencode` CLI and use the panel's generated local worker command. The direct API runner requires Node.js and Git.

The accounts page shows the current UTC month's worker-reported usage. OpenCode estimates costs with catalog rates, Claude Code supplies CLI costs, and the direct runner reads costs from OpenRouter. Codex uses the configured input and output token rates. Account rates can also estimate OpenRouter job cost when the provider omits it and the job used the account default model. A capped account runs one job at a time. Additional jobs may queue, but the panel pauses new claims when the cap is reached or a previous charge is missing. In **Accounts**, choose **Review missing cost** to enter a charge from the provider's billing history. Recording the charge can release queued jobs. A running job can cross the cap. The panel does not sync subscription balances, provider invoices, or Jev and SIE usage.

Live CLIs generate plan and patch proposals. JAI validates and applies changes and runs the pinned checks. Workers are trusted infrastructure for their assigned keys and ticket data. Treat each node and its volume as a separate credential boundary. Verified runs produce reviewable draft artifacts. Publishing real Jira changes remains a separate human step.
