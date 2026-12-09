# 5. Security and login

## Login

Staff sign in with their Microsoft work account. There are two checks, so a mistake in one is not enough:

1. **Cloudflare Access** sits in front of the whole site. It sends anyone not signed in to Microsoft's login and only lets allowed staff through.
2. **The app checks again.** Cloudflare attaches a signed token (`Cf-Access-Jwt-Assertion`) to each request. The server verifies its signature against Cloudflare's published keys, that it was issued for this app, that it has not expired, and that it carries an email address. Anything else gets a 401 "Unauthorized".

The signed-in email is used to record who archived a document and who downloaded one.

The app listens only on the VM's local address, so it cannot be reached except through the Cloudflare tunnel.

## Public paths

Only a few things are open without staff login, and each is protected another way:

| Path | Why it is open | How it is protected |
| --- | --- | --- |
| `/api/plaid/webhook` | Plaid's servers must reach it. | Plaid's signed token, body hash and 5-minute age limit are all checked (see [Plaid integration](01-plaid.md#webhooks)). A Cloudflare rule keeps its firewall from blocking Plaid. |
| `/bank/link-complete` | The client lands here after linking. | It is a static page that shows no data. |
| `/static/*` | The page's scripts and styles. | Only public build files. |
| `/api/ping` | Health check. | Returns only `{"ok":true}`. |

Bank links sent to clients are Plaid's own pages. The client never signs in to this app.

## What the API sends

**Need-to-know rule:** every endpoint returns an explicit list of fields, not whole database rows. A new column in the database does not leak to the browser by accident.

- A test (`response-fields.test.ts`) fails if any endpoint sends a field that is not on the approved list. The list is in `docs/RESPONSE-FIELDS.md`.
- Many success responses are empty (`{}`) because the screen only needs to know it worked.
- Never sent to the browser: Plaid access tokens, encryption keys, the stored file path, tax-rate settings.
- The link-token endpoint returns only the hosted link address and its expiry.
- Errors say "Internal server error" plus a correlation id. Details stay in the server log.

## Secrets and settings

- Secrets live in a protected settings file on the VM, readable only by the app's service account. They are **never in git**.
- Secret values include: database password, Plaid keys, the upload-link signing key, and the master key file.
- Settings are loaded when the service starts. A change needs a restart.
- Each environment has its own set. Sandbox and production share nothing.
- Names of the settings are in [Hosting](06-hosting.md#settings-the-app-reads-names-only), values are never written in docs.
- If a secret is ever pasted into chat, email or a commit, treat it as exposed and rotate it.

## Logs and error messages

- The app's log helper records function names, levels and references, not client data or secrets. Sensitive values are redacted.
- Webhook processing errors are saved on the `webhook_log` row.
- Staff screens show generic errors with a correlation id. Support finds the real cause in the service log using that id.
- Document downloads are logged in `document_downloads`.
- Logs are read on the VM with `journalctl` (see Operations).

## Still open before production

Done: secrets in git history checked, sandbox database password rotated, download log in the database, old Azure fallbacks removed.

Still to do:

- **Production master key and a vault copy** (Jacob).
- **Backups** of the database and document folder, with a tested restore (Jacob).
- **A production database** with its own user and fresh passwords. Consider whether it should share a container with other projects.
- **A production Cloudflare Access app** plus a second app with the bypass for the public paths, and a check that the webhook firewall rule covers the new address.
- **A new upload-link signing key** for production.
- **Dependency alerts** (GitHub reports many). They are not yet triaged; the ones in code that runs on the server matter most.
- **Who may sign in.** The Access policy is kept as it is today. Narrowing it to a named group is a later option.
- **First real-bank test**, including checking the history length.
