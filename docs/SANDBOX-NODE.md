# Run the Node host on the sandbox VM

The existing tunnel for `test.meadecpa.tax` reaches `127.0.0.1:8181`. The Node service replaces the placeholder on that port and serves both the React build and the API. Cloudflare Access controls staff entry through Microsoft Entra.

## Deploy after merge

Before deploying, configure [document storage and its signing key](DOCUMENT-STORAGE.md) and the required master key file using the [master key guide](MASTER-KEY.md). Run these commands as the checkout owner on the VM. The script builds as that user. It requests sudo only to publish the release and switch the two sandbox services.

```bash
cd /home/tosh/projects/meade-app
git switch sandbox
git pull --ff-only origin sandbox
./deploy/deploy-sandbox.sh
curl --fail --silent --show-error http://127.0.0.1:8181/api/ping
systemctl is-active meade-sandbox
```

The script runs both builds, installs the API's production dependencies in a temporary directory, then copies the complete release under `/opt/meade-sandbox`. It publishes the release through `/opt/meade-sandbox/app`. Root owns the files and the service group can read them. The script installs the unit, disables the placeholder, and enables and restarts the Node service. Keep the printed release name for rollback. Each deployment preserves the preceding application and unit when present.

## Settings and staff access

The unit sets `PORT=8181`, `ALLOWED_ORIGIN=https://test.meadecpa.tax` for browser responses, and `NODE_OPTIONS=--experimental-global-webcrypto` for Node 18. Systemd reads optional overrides from `/etc/meade-sandbox/app.env`. Leave these three values as supplied for this VM.

Before deployment, enter the following required settings in the sandbox service's environment file at `/etc/meade-sandbox/app.env`. Keep its existing permissions and other settings. The service reads this file at restart.

| Setting | Meaning |
| --- | --- |
| `CF_ACCESS_TEAM_DOMAIN` | The Cloudflare Zero Trust team hostname alone, without a scheme or path. The API uses this host to verify the token issuer and fetch signing keys over HTTPS. |
| `CF_ACCESS_AUD` | The application audience (AUD) tag from the sandbox Access application's settings. It identifies the application the token must be issued for. |
| `PLAID_WEBHOOK_URL` | Full public HTTPS URL for the sandbox webhook, including `/api/plaid/webhook`. |
| `PLAID_REDIRECT_URI_BASE` | Public HTTPS origin of the sandbox site, without a trailing slash. The app appends `/bank/link-complete` for both Plaid redirects. Register that return URL in Plaid. |

Missing Cloudflare Access settings cause protected API calls to return 401. The service needs outbound HTTPS access to the team hostname. The handlers continue to use the [sandbox PostgreSQL settings](SANDBOX-POSTGRES.md) and the document storage and existing Plaid settings.

In the Cloudflare dashboard, confirm the staff Access application covers `test.meadecpa.tax` with its existing Entra policy. Keep anonymous access scoped to `/api/ping`, `/api/plaid/webhook`, `/bank/link-complete`, `/access-denied` and the built frontend assets those pages load under `/static/`. Keep the existing tunnel destination. Plaid still verifies the webhook signature in the app. To add staff, grant the person access through the Entra group or policy used by the sandbox Access application. The app takes their identity from the verified token.

## What to click

1. In a private window, open `https://test.meadecpa.tax/`, sign in through Access, and check that the account menu shows your email beside it.
2. Open a client from the staff dashboard and confirm the page loads.
3. Open the account menu and choose **Sign Out**. In a fresh private session, open the dashboard and confirm Access prompts for login.
4. While signed out, open `/bank/link-complete`, `/access-denied` and `/api/ping` directly on the sandbox hostname. Confirm the bank confirmation, access-denied message and health response respectively.

## Roll back

To restore the original placeholder, run:

```bash
sudo systemctl disable --now meade-sandbox.service
sudo systemctl enable --now meade-sandbox-placeholder.service
curl --fail --silent --show-error http://127.0.0.1:8181/
```

For a later Node deployment, restore its saved predecessor with the following commands. Run them together, outside any deployment window. The first line reads the current release name. The checks require both a previous unit and a previous app. If either is missing, use the placeholder procedure above.

```bash
(
  set -eu
  base=/opt/meade-sandbox
  release=$(sudo readlink "$base/app")
  sudo test -f "$base/$release/previous.service"
  sudo test -e "$base/$release.previous"
  sudo systemctl stop meade-sandbox
  sudo mv -T "$base/app" "$base/$release.inactive"
  sudo mv -T "$base/$release.previous" "$base/app"
  sudo install -m 644 "$base/$release/previous.service" /etc/systemd/system/meade-sandbox.service
  sudo systemctl daemon-reload
  sudo systemctl restart meade-sandbox
  curl --fail --silent --show-error http://127.0.0.1:8181/api/ping
)
```

For the login change, restore the preceding Node release using the commands above and keep the Cloudflare staff policy active. Restore the service environment file from its protected backup if needed. The two Access settings can stay in the file during rollback. The previous Node release refuses staff API requests on the VM.

Application rollback uses the saved release on disk. The deployment operates only on application files and the sandbox service. Database and document recovery are outside this host change.
