# 6. Hosting: VM and Cloudflare

## The pieces

This page describes the setup without secrets or account identifiers.

| Piece | What it does |
| --- | --- |
| **Ubuntu VM** | Runs everything. Managed by HAWKiTECH (Jacob). |
| **The app service** | One Node program that serves both the web pages and the API. Started and restarted by systemd. |
| **PostgreSQL** | The database. On sandbox it runs in a Docker container on the same VM and listens on the VM only. |
| **Document folder** | A private folder on the VM disk holding uploaded files. |
| **Cloudflare Tunnel** | A small connector on the VM that makes an outbound connection to Cloudflare. No inbound ports are opened to the internet. |
| **Cloudflare Access** | The login in front of the site (Microsoft work accounts). |
| **Cloudflare firewall (WAF)** | One custom rule lets Plaid's webhook through. |
| **Plaid** | Bank data provider. Sandbox today; production access is approved. |

**Request path:** browser, then Cloudflare (login), then the tunnel, then the app on the VM's local address, then the database and files.

## Cloudflare: the approach

- **A tunnel route** points each public hostname at the app's local port on the VM. The production route for `plaid.meadecpa.tax` targets loopback port 8181 on the separate production VM.
- **Access, two applications per hostname.**
  1. The main application requires a Microsoft work-account sign-in for the whole site.
  2. A second application, with a *bypass* policy, covers only the public paths: the Plaid webhook, the link-complete page and the static files.
- **Firewall rule "Allow Plaid Webhook".** It skips the security level, browser integrity check and bot protection for `POST` requests to the webhook path only. Without it, Cloudflare can block Plaid as if it were a bot. When production is added, check that the rule covers the new hostname and is not limited to the test one.
- **The app also checks the Access token itself,** so the Cloudflare layer is not the only protection.
- The identifiers (team name, application tags) are given to the app as settings. They are not in this doc.

## The VM

- **A dedicated service account** per environment (sandbox: `meade-sandbox`). It owns nothing else and has no login.
- **Release folder:** each deploy creates a new release folder under the environment's `/opt` directory. The running version is a link to one of them, and the previous release is kept for rollback.
- **Settings file:** a protected file in `/etc`, readable only by the service account, loaded by systemd.
- **Data folder:** the document folder and master key live outside the release folders so a deploy never touches them.
- **systemd unit:** starts the app after the network is up, restarts it if it crashes, and limits what it can write to (hardened settings: no new privileges, private temp, read-only system, home hidden).
- **Listening address:** the app only listens on the VM's local address. Both VMs use port 8181.
- **Docker:** other projects on the same VM (including a database server) run in containers. Do not touch containers that are not Meade CPA sandbox or production.

## Settings the app reads (names only)

| Setting | Purpose |
| --- | --- |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` | Database connection. |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | Used to verify the Cloudflare Access token. |
| `MASTER_KEY_FILE` | Where the master key file is. |
| `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` | Plaid credentials and environment (`sandbox` or `production`). |
| `PLAID_OPTIONAL_PRODUCTS` | Optional products for new bank links, as comma-separated lowercase Plaid names. Set to `liabilities` in production. If omitted, the default is `liabilities,investments`. An empty value requests none. Unknown names are ignored with a warning. Transactions remains required. |
| `PLAID_WEBHOOK_URL` | Address Plaid sends webhooks to. Required. |
| `PLAID_REDIRECT_URI_BASE` | Site address used for the link-complete page. Required. |
| `UPLOAD_SIGNING_KEY` | Signs upload links. |
| `DOCUMENT_STORAGE_DIR` | Document folder (optional, has a default). |
| `UPLOAD_MAX_BYTES`, `UPLOAD_ALLOWED_EXTENSIONS` | Upload limits (optional). |
| `PORT`, `ALLOWED_ORIGIN`, `NODE_OPTIONS` | Set in the systemd unit, not the settings file. |

Keep secret values in the protected settings file.

## Deploying from GitHub

The code lives in the GitHub repository. The VM has a checkout of it.

1. Work is built on a `feature/...` branch and pushed.
2. A pull request is opened into `sandbox`, reviewed and merged.
3. On the VM: pull the latest `sandbox`, then run `./deploy/deploy-sandbox.sh`.
4. The script builds the API and the frontend, installs production dependencies, copies a complete release into place, swaps the live version and restarts the service. The previous release is kept.
5. Any database change is applied **before** step 3 by hand, from a file in `database/migrations/`.

Nothing deploys automatically when code is merged. A person runs the script.

## Production plan

**Already decided**

- Plaid production access is approved.
- History length is 730 days (already in the code).
- Nothing is migrated from Azure. The old data was test data. Production starts empty, and clients link their banks fresh.
- Who may sign in stays as it works today.

**Ask Jacob first**

1. The tunnel route for `plaid.meadecpa.tax` on the production VM.
2. A `meade_production` database with its own app user and sudo for Toshi. Consider its own container.
3. A spot in his vault for the production master key.
4. Backups for the database and the document folder together, and a test restore.

**Build the environment (mirror sandbox)**

1. Use the `meade-production` account and group for `meade-production.service`. Keep releases under `/opt/meade-production` and data under `/var/lib/meade-production`. Create its private `files` subfolder, owned by the service account, for document writes.
2. Create the database from `database/schema/postgres-draft.sql` (it already includes every table). Fresh passwords.
3. Create a production master key and put a copy in the vault. Create `/etc/meade-production/app.env` with production settings (database, Cloudflare names, upload signing key, Plaid production keys, `PLAID_ENV=production`, webhook and redirect addresses).
4. Deploy from a clean `main` checkout using `./deploy/deploy-production.sh`. The unit sets `ALLOWED_ORIGIN=https://plaid.meadecpa.tax`.
5. Create the wrapped data key for Plaid tokens (once). Check it is 61 bytes. Follow the [production key steps](07-operations.md#production-deployment).

**Cloudflare**

1. Point the production hostname at the new local port.
2. Create the Access application and the bypass application for the public paths.
3. Confirm the "Allow Plaid Webhook" rule covers the new hostname.

**Plaid**

1. Register the production link-complete address in the Plaid dashboard.
2. Set `PLAID_WEBHOOK_URL` in the settings (it is sent with each link, not registered in the dashboard).

**Release and test**

1. Merge `sandbox` into `main` with a reviewed pull request, then deploy production.
2. Smoke test: ping, a 401 without a token, sign-in, then link your own real bank. Check the webhook is verified, the token is stored encrypted, accounts appear, and the oldest transaction is about two years back.
3. Upload, download and delete a document.
4. Turn on backups and test a restore.

**Cutover:** shut down the Azure app once production has run cleanly for a while, and remove its old settings and secrets.
