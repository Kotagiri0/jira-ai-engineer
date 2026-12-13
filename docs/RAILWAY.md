# Adding a node to Railway

The dashboard coordinates jobs. Your worker checks out code, runs the checks and returns a draft. Workers need outbound HTTPS. Automatic installation also needs inbound SSH during setup. Manual enrollment works behind a firewall or on a Mac.

## Sign in

Open the dashboard’s HTTPS address. Use the dashboard service’s `JAI_ADMIN_TOKEN` from Railway’s **Variables** tab. Keep it private. The worker only needs its own enrollment code.

## Try an existing OpenCode node

1. In **Nodes**, find the online OpenCode worker and choose **Manage → Try demo**.
2. Select **eqeqeq** and check the worker and model. Live demos use the provider account and may incur charges.
3. Choose **Start demo**. Follow the run in **Tickets**. A verified run lets you inspect **View patch** and download the draft. The hosted panel needs a separate GitHub publishing setup to open PRs.

The bundled samples need the pinned ESLint revisions. **Tickets → Change repository** sets the source for future jobs. See [Source repository](FLEET.md#source-repository) before switching to another project.

For repeatable worker setups, start with **Nodes → New template**. Choose the tools, agent, provider account, model and routing keywords, then select **Save and create node**. See [Node templates](FLEET.md#node-templates) for a worked example. Existing nodes keep their settings when you edit a template.

## Set up a Linux worker with SSH

Use a server you administer with a public IPv4 address or a hostname that resolves to public IPv4 addresses. SSH must accept password authentication for root or a user with passwordless sudo. The installer can install Docker on Debian or Ubuntu. On other Linux distributions, install and start Docker first. The server needs access to its package repositories, Docker Hub, npm, GitHub and the panel.

1. Select **Nodes → Create node**. Keep the suggested name or choose a unique one. Choose **General maintenance** and **Fixture replay** for a test without model charges. For a live agent, see [Add a live OpenCode worker](#add-a-live-opencode-worker).
2. Select **SSH setup → Create & set up SSH**. Enter the server address, port (usually `22`) and login (usually `root`). Select **Check host key**.
3. Use the hosting provider’s server console to list host key fingerprints. Confirm that one SHA256 value matches the dashboard exactly. Stop if none match.

   ```sh
   for key in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$key"; done
   ```

4. Check the confirmation box, enter the SSH password in the dashboard and select **Install and start worker**. The browser sends the password over HTTPS to the panel. The panel checks the same address and host key again and uses the password for SSH authentication. The app does not save it, log it or send it to the installer or worker.
5. Follow the installation in **Nodes**. The panel prepares Docker, uploads the worker files, builds the selected tools, and starts a container with automatic restarts and a one-time enrollment code. After **Online** appears, select **Manage → Try demo** and choose **eqeqeq**. You can close the setup view while the build runs.

If the host key check expires after five minutes, select **Change server or recheck key**. If the container starts but enrollment fails, inspect `docker logs jai-worker-<node-id>` on the host. The installer leaves existing containers intact. **Revoke worker access** blocks the worker at the panel. Stop the container separately when retiring a node.

## Enroll a worker manually without model charges

1. On the worker machine, extract the worker bundle or use a checkout containing `Dockerfile.worker` and `src/fleet/`. Open a terminal in the folder containing `package.json`.
2. In **Nodes → Create node**, give it a unique name. Pick **General maintenance** and **Fixture replay**. Choose **Local command → Create & get command** or **Docker Compose → Create & get Compose file**.
3. Pick one startup method. The enrollment code is single-use and expires after 30 minutes. Keep the command and Compose file private.
   - **Local command** requires Git, npm and Node.js 22.13+ or 24. Click **Copy command**, paste it into that terminal and leave the process running.
   - **Docker Compose** requires Docker with Compose. Click **Download compose.worker.yml**, put the file beside `Dockerfile.worker` and run `docker compose -f compose.worker.yml up -d --build`.
4. Wait for **Online** in **Nodes**. Open **Tickets → Run demo**, choose **Fixture replay**, select **eqeqeq** and start the run. The first checkout and dependency installation can take several minutes. If several fixture workers are online, **Details** shows which one took the job.

## Add a live OpenCode worker

1. Go to **Accounts → Add account**. Pick **OpenRouter**, choose a model with structured output and enter a monthly spending cap. You can also reuse an existing account.
2. For a key held on the worker, check **Use OPENROUTER_API_KEY on each worker** and set that variable in the environment where you start the worker. Each machine needs its own access to the key. Alternatively, enter an API key in the panel for delivery to assigned workers.
3. Create a node as above, choose **OpenCode**, and select the account. For local startup, install OpenCode and verify `opencode --version` in the same terminal. SSH and Compose builds install it automatically.
4. Choose **SSH setup**, **Docker Compose** or **Local command**. For SSH setup with a worker-held key, first put the raw OpenRouter key in `/etc/jai/openrouter.key` on that server, readable only by root. A panel-managed account needs no key file on the server. Once online, use **Manage → Try demo** to target that node.

## Keep a worker available

- The machine must be awake and connected. **Pause** prevents new claims while the current job finishes. **Resume** allows new work.
- A local worker keeps its credential in its runtime’s `worker` directory. When offline, **Manage** shows its restart command. Keep any worker-side key available at startup.
- Keep the Docker volume across restarts. After pairing, remove the `JAI_PAIRING_CODE` line from the Compose file and run the same Compose command again.
- **Revoke worker access** invalidates the credential. Use it when retiring a node. Stop its local process or Compose service as well.

## Recover a failed checkout

The worker downloads the pinned Git snapshot before creating a worktree. It retries interrupted transfers up to three times in total. Older partial clones fetch missing files in a batch. If the run still fails, check GitHub access from the worker and confirm the scenario commit exists in the selected source repository. Use **Tickets → Details → Retry demo** to try again. Review the pull request checkbox before starting.

Docker workers keep their dependency cache in the workspace volume when moving it into the image would cross filesystems. Keep the existing volume when updating a worker. Deploying a new dashboard updates the files sent to new SSH installs. Existing containers need the updated worker code as well.

## Dashboard service settings

The root Dockerfile runs the panel. Use a single replica, a persistent volume mounted at `/data`, and the health check path `/health`. Configure `PORT` and `JAI_PORT` to the same port, `JAI_HOST=0.0.0.0`, `JAI_RUNTIME_ROOT=/data`, and `JAI_PANEL_URL` to the exact public HTTPS origin. Set separate random `JAI_ADMIN_TOKEN` and `JAI_VAULT_KEY` values. Keep the vault key stable and back it up separately from the volume.

## Manual panel deployment

1. Configure the dashboard service above. To keep releases manual, disable any separate automatic deploy on push for this service.
2. In GitHub, create the `production` environment and restrict deployments to `main`. Store the Railway project token as the environment secret `RAILWAY_TOKEN`. Set environment variables `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_ENVIRONMENT_ID` and `JAI_PANEL_URL` (HTTPS origin with no port, path or trailing slash). Keep admin credentials and the vault key on Railway.
3. In **Actions → CI → Run workflow**, select `main` and enable **Deploy the tested main revision to Railway**. Leave it unchecked for a test-only run.

The deploy job waits for both Node.js versions and the container checks. It uploads the panel files from that exact Git commit and checks that `/health` returns `ok` and the matching 40-character `revision`. A timeout marks the job failed. Inspect the Railway deployment before retrying or rolling back. Existing worker containers require a separate update.
