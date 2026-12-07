# Run the Node host on the sandbox VM

The existing tunnel for `test.meadecpa.tax` reaches `127.0.0.1:8181`. The Node service replaces the placeholder on that port and serves both the React build and the API. This step requires no Cloudflare dashboard changes. Keep the sandbox Access policy in place.

## Deploy after merge

Run these commands as the checkout owner on the VM. The script builds as that user. It requests sudo only to publish the release and switch the two sandbox services.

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

The unit sets `PORT=8181`, `ALLOWED_ORIGIN=https://test.meadecpa.tax` for browser responses, and `NODE_OPTIONS=--experimental-global-webcrypto` for Node 18. Systemd reads optional overrides from `/etc/meade-sandbox/app.env`. Leave these three values as supplied for this VM. The server refuses to start if `ALLOW_DEV_AUTH_BYPASS=true`.

Ping and frontend delivery require no secrets. The handlers use the [sandbox PostgreSQL settings](SANDBOX-POSTGRES.md) and the existing Azure Blob and Plaid settings. Staff sign-in inside the app is scheduled for step 7. The Node host discards incoming Azure principal headers because the VM has no trusted Azure identity proxy. Protected endpoints should return 401. Staff provisioning stays with the existing Entra and Cloudflare Access policy. This release creates no staff records.

## What to click

1. Open `https://test.meadecpa.tax/api/ping`. Look for `"ok":true` and a timestamp.
2. Open `https://test.meadecpa.tax/` and refresh. The React page should replace the placeholder.
3. Open `https://test.meadecpa.tax/bank/link-complete` directly and refresh to check the React return page.
4. Open `https://test.meadecpa.tax/api/clients`. After any edge login, expect the API's 401 response. Open `https://test.meadecpa.tax/api/sandbox/test` and expect 404.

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

Application rollback uses the saved release on disk. The deployment operates only on application files and the sandbox service. Database and document recovery are outside this host change.
