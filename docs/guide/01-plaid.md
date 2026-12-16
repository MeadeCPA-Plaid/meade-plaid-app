# 1. Plaid integration

## How a bank gets linked

Staff send the client a Plaid Hosted Link URL; the client connects their banks on Plaid's own page, and Plaid tells our server when they finish. Nothing about the bank login ever touches our app.

1. Staff open a client and click Send Link. The app calls `POST /api/plaid/link-token`.
2. For a first-time link the app creates (once per client) a Plaid user id and requests a **multi-item** Hosted Link token, so the client can connect several banks in one session. Required product: Transactions. Optional products: Liabilities and Investments (used when the bank supports them, no error when it doesn't).
3. The token is saved in `link_tokens` as `pending` with a 4-hour expiry. The browser receives only the link URL and its expiry.
4. Staff share the URL with the client. The client picks banks and accounts on Plaid's page. Both the OAuth return address and the finish address are `<site>/bank/link-complete` (a public page that just says the client is done).
5. Plaid sends a `LINK / SESSION_FINISHED` webhook. The app looks up the client from the link token, records the session in `link_sessions`, and (on success) exchanges each public token for an access token.
6. Each access token is **encrypted** with the `plaid_access_token_v1` data key and stored on the `items` row. The app then saves the institution, its accounts, and marks the link token `used`.
7. Transactions, holdings and liabilities arrive through the sync steps below.

If a client connects a bank that is already linked for that client, the duplicate is detected and not stored twice. If one bank in a multi-bank session fails, the others still save.

Update mode (re-authentication) uses the same screen but is single-bank only — see Re-authentication.

## Webhooks

Plaid calls `POST /api/plaid/webhook`. It is one of only two paths open to the internet (the other is `/api/ping`); everything else sits behind Cloudflare Access. Every webhook is checked before anything happens:

- The `Plaid-Verification` header is a signed token (ES256). The app fetches Plaid's public key for that token's key id, caches it for 24 hours, and verifies the signature.
- The token's body hash must match a fresh SHA-256 of the exact body received, so a body can't be swapped.
- A token older than 5 minutes is rejected (replay protection).
- Any failure returns 401 and nothing is processed.

Verified webhooks are written to `webhook_log` with a generated id. A repeat of the same id is acknowledged and ignored. Processing errors are stored on the log row (`processed`, `processed_at`, `error_message`) and the webhook still returns 200 so Plaid does not retry forever.

| Webhook | What the app does |
| --- | --- |
| LINK / SESSION\_FINISHED | Records the session; on success creates the items (see above) |
| ITEM / ERROR (ITEM\_LOGIN\_REQUIRED) | Item status `login_required` |
| ITEM / ERROR (any other code) | Item status `error`, code and message saved |
| ITEM / PENDING\_DISCONNECT | Item status `login_required` (bank will disconnect in about 7 days) |
| ITEM / LOGIN\_REPAIRED | Item status `active`, error cleared |
| ITEM / NEW\_ACCOUNTS\_AVAILABLE | Item status `needs_update` (send an update link to add accounts) |
| ITEM / USER\_PERMISSION\_REVOKED | Item and its data archived |
| ITEM / USER\_ACCOUNT\_REVOKED | One account deactivated |
| TRANSACTIONS / SYNC\_UPDATES\_AVAILABLE | Flags the item for a transaction sync |
| LIABILITIES / DEFAULT\_UPDATE | Re-syncs liabilities now |
| HOLDINGS / DEFAULT\_UPDATE | Re-syncs holdings now |
| INVESTMENTS\_TRANSACTIONS / DEFAULT\_UPDATE, HISTORICAL\_UPDATE | Re-syncs investment transactions now |

## Syncing

**Transactions** use Plaid's cursor-based sync (`/transactions/sync`). The item stores its cursor; each sync pulls added, modified and removed transactions page by page and saves the new cursor. If paging breaks halfway, the sync restarts from the original cursor (up to 3 tries) so no half-applied state is saved.

- **New bank:** the app waits until Plaid says the full history is ready (`historical_update_complete`), then flags the item. It deliberately skips the early 30-day partial load.
- **Existing bank:** every `SYNC_UPDATES_AVAILABLE` flags the item (`has_sync_updates`). Staff then run the sync from the screen (`POST /api/transactions/sync/{itemId}`).
- **Removed** transactions are marked, not erased. **Pending** transactions are tracked with a pending flag.

**Liabilities** (credit cards, student loans, mortgages) and **investments** (holdings, securities, investment transactions) re-sync automatically on their webhooks, and staff can trigger them manually. Credit-card APR rows are deleted and re-inserted on every liabilities sync.

Each item records its last successful update times and last error, shown to staff as a status badge.

## Categorization

Every transaction keeps Plaid's own category (`plaid_primary_category`, `plaid_detailed_category`) exactly as Plaid sent it. Staff then do one of two things from the client screen:

- **Set a category** (`PUT /api/transactions/{id}`): saves a manual primary and detailed category, and marks the transaction verified.
- **Verify as-is:** accepts Plaid's category; the manual category is filled from Plaid's and the transaction is marked verified.

Plaid's transfer categories are used to flag transfers so they are not counted as spending.

- **Category** and **Detailed Category** each use the staff pick when present, even at Plaid's highest confidence. Each falls back to the corresponding Plaid category and is blank if neither exists.
- **Verified** is “yes” when Category is present and either staff marked the transaction verified or Plaid's confidence score is at least 0.99 (Plaid VERY_HIGH). A missing score cannot verify a row. Otherwise the value is “no”.
- **Manually Verified** is “yes” when a manual primary category is present or staff marked the transaction verified. Otherwise it is “no”.

The legacy `final_category` column is unused for categorization.

## Re-authentication

When a bank login stops working, the item's status changes from `active` and the badge on the client screen shows it needs attention.

1. A webhook sets the status: `login_required` (login expired, or bank disconnecting soon) or `needs_update` (new accounts available).
2. Staff click Send Link on that bank. The app finds the item's stored access token, decrypts it in memory, and asks Plaid for an **update-mode** link token. Update mode is single-bank, and account selection can be turned on so the client can add or remove accounts.
3. The client fixes it on Plaid's page. Plaid sends `LOGIN_REPAIRED` and the status returns to `active`.
4. If the client revoked access entirely (`USER_PERMISSION_REVOKED`), the item is archived and the client must connect again from scratch.

## Errors and what they mean

| What staff see / where | Meaning | What to do |
| --- | --- | --- |
| Status `login_required` | Bank login expired or is about to disconnect | Send an update link |
| Status `needs_update` | New accounts exist at the bank | Send an update link with account selection |
| Status `error` | Plaid reported another item error (code and message saved on the item) | Check the error on the item; retry later or contact Plaid |
| Link session `EXITED` | Client closed Link without finishing | Resend the link |
| `REQUIRES_CREDENTIALS` / `REQUIRES_QUESTIONS` / `REQUIRES_SELECTIONS` | Client stopped at login, security question, or account choice | Resend the link |
| `INSTITUTION_NOT_FOUND` / `INSTITUTION_NOT_SUPPORTED` | Bank is unknown or not supported | Try another bank or enter data another way |
| Link expired | Hosted Link URL is valid for 4 hours | Send a new link |
| Webhook 401 | Verification failed (bad signature, stale, body mismatch) | Normal for forged calls; if real Plaid calls fail, check the Cloudflare rule for the webhook path |
| Webhook log row with `error_message` | Our processing failed after verification | Look up the row in `webhook_log` (the failed link view `vw_failed_link_attempts` lists link failures) |

Link attempts, with status and Plaid error codes, are kept in `link_sessions` and shown in the app via `GET /api/link-sessions`.

## History length and limits

**Decided: request 730 days (about 2 years) of transaction history.** Plaid's default is 90 days; the maximum is 730. The length is fixed when a bank is first linked — it cannot be extended afterwards without relinking.

**Code status: done (December 2026).** New bank links send `days_requested: 730`. Update-mode links do not send it. It was checked on sandbox: a test bank returned transactions back to May 2025, well beyond Plaid's 90-day default. Banks linked before the change keep their original length.

## Testing in Plaid sandbox

- Send a link for a test client and, on Plaid's page, use Plaid's sandbox test bank and its published test credentials.
- Confirm the item appears with accounts, and transactions appear after the sync.
- Simulate a login problem (Plaid's sandbox can fire a webhook for an item) and confirm the badge changes and an update link repairs it.
- Delete the bank from the client and confirm it disappears from the list and the item is archived in the database.
