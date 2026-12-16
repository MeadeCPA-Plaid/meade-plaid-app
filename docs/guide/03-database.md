# 3. Database

## Tables at a glance

PostgreSQL, one database per environment (sandbox is `meade_sandbox`). The schema for a brand-new database is `database/schema/postgres-draft.sql` (18 tables, 3 views). Changes to an existing database go in `database/migrations/` and are run by hand.

An email must be unique among active clients. Archived clients keep their email. For an existing database, apply `database/migrations/002_client_email_reuse.sql` to replace the old index with `uq_clients_email_active`. It checks only rows where `is_archived = false`. Restoring the old index requires all stored emails to be unique again, including those on archived rows.

| Table | What it holds |
| --- | --- |
| `clients` | One row per client: name, email, phone, business, state, fiscal year, tax-rate settings, sync status, archive flags. |
| `items` | One row per bank connection: institution, status, error details, sync cursors, last-update times, the encrypted Plaid access token. |
| `accounts` | The accounts inside a bank connection: name, type, balances, active flag. |
| `transactions` | Bank transactions: date, amount, merchant, Plaid and manual categories, pending flag, archive flags. |
| `securities` | Investment securities (name, ticker, type) shared by holdings and investment transactions. |
| `holdings` | What an investment account holds now. |
| `investment_transactions` | Buys, sells, dividends, fees. |
| `liabilities_credit` / `liabilities_credit_aprs` | Credit cards and their interest rates. |
| `liabilities_student` / `liabilities_mortgage` | Student loans and mortgages. |
| `documents` | One row per uploaded file: client, tax year, filename, stored path, size, checksum, archive fields. The file itself is on disk, not in the database. |
| `document_downloads` | One row each time a document is downloaded: who and when. |
| `encryption_keys` | The wrapped (encrypted) data key used to protect Plaid access tokens. |
| `link_tokens` | Each bank link sent to a client: token, status (`pending`, `used`), expiry, last session result. |
| `link_sessions` | History of link attempts, including failures and Plaid error codes. |
| `webhook_log` | Every verified Plaid webhook received, whether it was processed, and any processing error. |
| `client_external_ids` | A link between a client and an id in another system. Not used by any screen today. |

**Views** (saved queries): `vw_holdings_with_securities`, `vw_investment_transactions_with_securities`, `vw_failed_link_attempts`.

## How the tables relate

- A **client** has many **items** (bank connections).
- An **item** has many **accounts**.
- An **account** has many **transactions**, **holdings**, **investment transactions** and **liabilities**.
- Holdings and investment transactions point to a **security**.
- An item points to the **encryption key** that protects its access token.
- A client has many **documents** (matched by `client_uuid`), and a document has many **downloads**.
- A **link token** belongs to a client. Its **link sessions** record what happened when the client used it.

The only automatic delete in the whole schema is credit-card interest rates: they are replaced on every liabilities sync. Nothing else is ever removed by the database itself.

## Encryption keys and the master key

A Plaid **access token** is the key to a client's bank data, so it is never stored as plain text. It uses two layers:

1. **Data key**: a random 32-byte key, created once under the name `plaid_access_token_v1`. It encrypts every access token (AES-256-GCM).
2. **Master key**: a 32-byte secret in a file on the VM (its location is set by a setting, not hard-coded). It encrypts the data key.

**What is in the database:** the encrypted access tokens on `items`, and the *wrapped* data key in `encryption_keys.key_value`. The wrapped key is exactly 61 bytes: 1 version byte, a 12-byte IV, a 16-byte tag and the 32-byte encrypted key, tied to the key's name so it can't be swapped for another.

**What is not in the database:** the master key. Someone who steals only the database cannot read any token.

**At startup** the app loads the master key file. If it is missing or malformed, the app refuses to start.

**Creating the data key** (once per environment, after the database and master key exist) uses the one-line command in `docs/MASTER-KEY.md`. Running it twice would create a second key, so check first:

`SELECT key_name, length(key_value) FROM encryption_keys;` should show one row of length 61.

**Rotating the master key** re-wraps the data key under a new master key (`rewrapAllKeys`). Tokens do not need re-encrypting.

**Each environment has its own master key.** Sandbox and production must never share one. A copy of the production master key goes in Jacob's vault.

**If the master key is lost** and there is no copy, every stored access token is unreadable. Clients would have to link their banks again.

## Archiving and deletion

The app **archives, it does not delete**. Records are hidden from screens but kept in the database.

| When | What changes |
| --- | --- |
| Staff delete a **client** | Each of the client's banks is archived first (and disconnected at Plaid), then the client row is marked `is_archived = true`. The client goes last so a failure can be retried. |
| Staff remove a **bank** | Plaid is told to disconnect it. The item is archived. Its accounts become inactive. Its transactions, holdings, investment transactions and liabilities are archived with the reason (for example `item_archived` or `client_archived`) and a timestamp. |
| A client revokes access at their bank | Same as removing the bank, triggered by Plaid's `USER_PERMISSION_REVOKED` webhook. |
| Staff delete a **document** | The document row gets `is_archived`, `archived_at` and `archived_by` (the staff email). The file stays on disk. |

**What archiving does not touch:** `link_tokens`, `link_sessions`, `webhook_log` and `document_downloads` are never changed by archiving.

**Archived data is hidden from** client lists, bank lists, document lists, downloads, and the CSV export. Hidden does not mean erased: it is still in the database and in backups.

**Hard deletion** (removing data permanently) is not built into the app. If a client asks for their data to be erased, that is a manual database task. Decide the policy with Bart first (see Known gaps).

## Client data export (CSV)

Staff can download everything the app holds for one client as a ZIP. The endpoint is `GET /api/export-client-data?clientUuid=...`, available from the client screen. Staff must be signed in.

**ZIP contents**

- `client_info.csv` at the top: name, business, email, phone, account type, state, fiscal year start, tax-rate settings, income type.
- One folder per bank connection, named after the institution, each holding a CSV per data type: `accounts.csv`, `transactions.csv`, `liabilities_credit.csv`, `liabilities_credit_aprs.csv`, `liabilities_student.csv`, `liabilities_mortgage.csv`, `holdings.csv`, `investment_transactions.csv`.

The ZIP is named after the client (for example `Tim_OBrien_export.zip`).

The columns in `transactions.csv` are Account ID, Account Name, Date, Merchant, Description, Amount, Currency, Pending, Category, Detailed Category, Verified, and Manually Verified.

The export and the Transactions screen derive category from the manual and Plaid columns. No application code writes to `final_category`.

**What is not in the export**

- Documents (download those separately).
- Plaid access tokens or any credentials.
- Archived items and records.

**CSV format:** values with commas, quotes or line breaks are quoted correctly; lines end with `\r\n`.

*To confirm: whether securities appear in the export (the code comment says so, but no securities file was found).*

## Backups and recovery

**Status: not set up yet.** This is on the list for Jacob before production.

What a good backup must cover:

1. **The database**, backed up on a schedule.
2. **The document folder** on the VM disk. Files are not in the database.
3. **Both from the same moment.** A document row must have its file, and the other way round. Restore them together.
4. **The master key**, copied separately and stored in Jacob's vault. A database backup without the master key cannot decrypt Plaid tokens.

**Note:** the sandbox database runs in a Docker Postgres container that also holds other projects' databases. Ask Jacob whether production should have its own container or its own backup scope.

**Restore test:** a backup is not proven until a restore has been tested. Ask Jacob for a test date.

## Known gaps

- **No hard-delete or purge tool.** Archived data stays forever until someone removes it by hand. A retention policy needs Bart's decision.
- **Documents have only a single archive record**, not a full event history (upload, download, delete). Downloads are logged; deletions are on the document row.
- **`webhook_log`, `link_sessions` and `link_tokens` grow without limit.** There is no cleanup job.
- **Backups are not in place.**
- **Migrations are applied by hand**, and there is no automatic version tracking.
- **`client_external_ids`** exists but nothing uses it.
- **Tax-rate columns** on `clients` are stored but not sent to the browser.
