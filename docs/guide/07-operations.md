# 7. Operations

## Deploy and roll back

**Deploy** (as the checkout owner on the VM):

1. `cd` to the checkout, `git switch sandbox`, then `git pull --ff-only origin sandbox`.
2. If the change includes a database migration, run it first (see below).
3. Run `./deploy/deploy-sandbox.sh`. It asks for `sudo` only at the install step.
4. Check it is healthy (next section).

**Run a migration** against the database (the sandbox database lives in a Docker container):

`sudo docker exec -i <database container> psql -U postgres -d meade_sandbox -X -v ON_ERROR_STOP=1 < database/migrations/<file>.sql`

Then give the app's database user any permission the new table needs. Migrations are written to be safe to run twice.

**Roll back:** each deploy keeps the previous release and the previous service file. To go back, point the live release link at the previous release, restore the previous service file and restart the service. The step-by-step version is in `docs/SANDBOX-NODE.md`. If a migration was applied, it stays; the old code ignores a new table. *To confirm: run a rollback once on sandbox and time it.*

## Check it is healthy

On the VM:

- `systemctl is-active meade-sandbox` should say `active`.
- `curl -s http://127.0.0.1:8181/api/ping` should return `{"ok":true}`.

In the browser:

- The site shows the Microsoft sign-in, then the client list.
- Open a client, and a bank's data loads.
- A request without a sign-in gets a 401.

After changes to Plaid code, send a test bank link and confirm the bank and its accounts appear (this proves the webhook still arrives).

## Logs

- **Service log:** `sudo journalctl -u meade-sandbox -n 50 --no-pager` shows the latest lines. Add `-f` to follow live.
- **Find an error:** staff see a correlation id with generic errors. Search the log for that id.
- **Webhooks:** the `webhook_log` table holds every verified webhook and any processing error. Plaid's own dashboard (Logs) shows requests and webhook deliveries with response codes. It does not show request bodies.
- **Downloads:** the `document_downloads` table.
- Logs do not contain client financial data or secrets.

## Backups and restore

See [Database](03-database.md#backups-and-recovery) for what must be covered. In short:

1. Database and document folder, taken together.
2. The master key stored separately in the vault.
3. A restore tested at least once, on a spare copy, not on the live system.

**Status:** to be set up with Jacob before production. Until then, treat sandbox as disposable.

## If the master key is lost

Without it the app cannot read any stored Plaid access token.

1. **Restore the key from the vault** if a copy exists, and restart the service. Nothing else is needed.
2. If there is **no copy**: stop, and tell Bart and Jacob. The tokens cannot be recovered. Create a new master key and data key, then every client must link their banks again (the old connections should be archived).

The app will not start without a valid key file. That is deliberate, so it can never run with an unreadable key by accident.

## Troubleshooting: problems we hit

| Problem | Cause | Fix |
| --- | --- | --- |
| `Permission denied` reading the settings file | It is readable only by the service account. | Use `sudo`, and print only the names you need (for example with `grep`), never the whole file. |
| `sudo: unknown user postgres` | Postgres is not installed on the VM itself; it runs in a Docker container. | Run `psql` through `sudo docker exec` on that container. |
| Two commands pasted as one run together and do nothing useful | They were pasted without a line break. | Paste commands one at a time. |
| `Permission denied` reading the live release folder | It belongs to root and the service group. | Check the same file in your checkout's build output, or use `sudo`. |
| Plaid dashboard shows no `days_requested` | Plaid does not display request bodies. | Check the deployed code and the oldest transaction date instead. |
| Plaid shows webhook responses of 404 | The webhook path was not reachable or the service was down. | Check the service is active, the Access bypass covers the path, and the firewall rule applies. |
| New bank link fails with a missing-setting error | `PLAID_WEBHOOK_URL` or `PLAID_REDIRECT_URI_BASE` is not set. | Add it to the settings file and restart. |
| Document downloads fail after a deploy | The database table for the download log was not created, or the app user lacks INSERT permission. | Run the migration and grant, then retry. |
| Test bank shows "Needs Update" right after linking | Plaid is still finishing its first refresh. | Wait a few minutes. |
