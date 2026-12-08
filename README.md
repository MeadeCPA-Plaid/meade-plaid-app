# Meade CPA Financial Data Platform

This is an internal, staff-facing tool for Meade CPA, an accounting and tax firm. It's the intake point for client financial data, pulling bank transactions, holdings, and liabilities data via Plaid, and giving staff one place to upload and manage client documents. The sandbox API stores Plaid data in PostgreSQL. Uploaded documents stay on the sandbox VM. Staff export Plaid data and hand it off to TaxDome, the firm's internal source of truth for client records.


The sandbox VM has a separate Express host for the existing handlers and React build. See the [sandbox deployment and rollback guide](docs/SANDBOX-NODE.md) and [database setup and recovery guide](docs/SANDBOX-POSTGRES.md).

## Previous Azure architecture

In the original Azure deployment, the React frontend used Azure Static Web Apps and called the Azure Functions HTTP API. On the sandbox VM, the Node host runs those handlers with PostgreSQL for client and financial records. Plaid still handles bank linking and synchronization. Staff-uploaded documents stay on the VM. The export function produces a downloadable ZIP of all client Plaid-sourced financial data. The current TaxDome step is also outside the application: staff download the export and manually move the required files into TaxDome. The diagram shows the original Azure deployment.

```mermaid
flowchart LR
    P[Plaid]
    SWA[Azure Static Web App<br/>React staff UI]
    API[Azure Functions<br/>HTTP API and webhook handlers]
    SQL[(Azure SQL)]
    BLOB[(Azure Blob Storage<br/>documents)]
    ZIP[Staff downloads ZIP export]
    TD[TaxDome<br/>manual handoff]

    P -->|Link, webhooks, transactions,<br/>holdings, liabilities| API
    SWA -->|Authenticated API calls| API
    API -->|Client and financial records| SQL
    API -.->|Issues short-lived SAS URL| SWA
    SWA -->|Direct upload via SAS URL| BLOB
    SQL -->|Export queries| API
    API -->|Generated CSV ZIP,<br/>Plaid data only| ZIP
    ZIP -->|Staff manually uploads| TD
```
### Tech stack

- Frontend: React, TypeScript, Material-UI
- Backend: Node.js 18.19.1, Express, TypeScript, existing HTTP handlers
- Database: PostgreSQL on the sandbox VM
- Document files: private VM storage (see [backup and restore](docs/DOCUMENT-STORAGE.md))
- Authentication: Cloudflare Access with Microsoft Entra on the sandbox VM
- Sandbox infrastructure: Ubuntu VM behind Cloudflare Tunnel

## Core features

### Connect a client's bank

- Send a Plaid Hosted Link to a client to connect to a bank, or send an update link for an existing bank connection.
- Track pending, expired, failed, and incomplete link sessions, including suggested staff action.
- View connection status and alerts for login-required, needs-update, error, and pending-sync states.
- Remove a bank connection, optionally invalidating the Plaid connection.

### Review synchronized financial data

- View accounts and balances for each connected Plaid Item (bank).
- Browse transactions, including pending status, merchant details, Plaid categories, and categorization confidence levels.
- Manually categorize and verify transactions that need review.
- Trigger a transaction sync or request a refresh for a connection.
- View investment holdings, securities, investment transactions, and calculated portfolio details where available.
- View credit-card, student-loan, and mortgage liability data, including credit APR details where available.

### Upload and manage documents

- Drag and drop or browse for multiple files on a client's detail page.
- Upload through a 15-minute signed app URL. Download saved files or archive them from the client’s Documents list.

### Export client data

- Download a ZIP for a client from the client detail page.
- The ZIP includes `client_info.csv` and per-bank CSVs for accounts, transactions, credit/student/mortgage liabilities, holdings, and investment transactions.
- Staff use this download as the financial-data portion of the manual TaxDome handoff.

## Data flow

### Plaid to PostgreSQL

1. Staff create or select a client and request a link token from `/api/plaid/link-token`.
2. The client completes Plaid Hosted Link. Plaid sends `SESSION_FINISHED` to `/api/plaid/webhook`; the handler exchanges the public token, encrypts the access token, and creates or updates the Plaid Item and its accounts.
3. Plaid sends webhooks when transaction, liability, investment, account, or connection state changes. The webhook handler records the event, updates Item status, and marks transaction updates available or starts the relevant sync work.
4. Transaction sync uses Plaid's cursor-based `/transactions/sync` flow and writes additions, changes, removals to transaction data in PostgreSQL.
5. Staff view the resulting records through the client detail page. The UI can also request an explicit transaction sync or refresh.

### Documents and export to TaxDome

For a document, the browser requests `/api/upload-url`, streams the file to the sandbox API, computes a SHA-256 hash, and calls `POST /api/documents`. The API verifies the file’s size, contents and SHA-256, rejects duplicate content for the same client and tax year, and records the document metadata in PostgreSQL. Separately, `GET /api/export-client-data` queries PostgreSQL and streams a ZIP of Plaid-derived CSVs to the browser. Staff currently download the ZIP and manually bring the CSV data into TaxDome.

## Database schema

- **Client identity and external references:** `clients` stores the internal integer ID, durable UUID, contact/business/tax-profile fields, sync state, Plaid user ID, and archive state.
- **Bank connections and link history:** `items` stores Plaid Items, encrypted access tokens and key IDs, institution/status/error state, consent and transaction cursors, and transaction/investment/liability sync timestamps. `accounts` stores the accounts under each Item and their balances and reporting flags. `link_tokens` stores one row per hosted-link attempt, including its status, expiration, and the most recent session outcome. `link_sessions` stores the full history of individual session events tied to each token.
- **Plaid financial data:** `transactions` stores transaction identity, dates, merchant and amount data, Plaid/manual categories, confidence and verification state, processing state, and archive fields. `securities`, `holdings`, and `investment_transactions` store investment reference data, positions, and activity. `liabilities_credit` plus `liabilities_credit_aprs`, `liabilities_student`, and `liabilities_mortgage` store the supported liability types and their tax/payment details.
- **Documents and exports:** `documents` stores document UUIDs, client UUIDs, tax years, relative disk paths, filenames, sizes, hashes, uploader identity, upload timestamps, archive state, archive time and archiving staff identity.
- **Security and audit:** `encryption_keys` stores wrapped data keys for Plaid access tokens; `webhook_log` records Plaid webhook payloads and processing state. Soft-archive/status fields are also used throughout the financial tables.

## Security

Cloudflare Access enforces the staff policy before a request reaches the sandbox VM. The API independently verifies the Access token signature, issuer, application audience and expiration. It uses the email in that token to identify the staff member.

The public frontend pages are `/bank/link-complete` and `/access-denied`. Two API routes are public:

- `/api/ping` — a basic health check
- `/api/plaid/webhook` — must stay open since Plaid, not a logged-in staff member, calls it. Instead of the staff principal check, this endpoint verifies Plaid's own signed JWT, confirms a SHA-256 hash of the request body matches what Plaid signed, and rejects anything older than a few minutes to prevent replay.

Plaid access tokens are encrypted with data keys stored in `encryption_keys`. A separate file holds the master key that protects those data keys. See the [master key setup and recovery guide](docs/MASTER-KEY.md).

## Environments

**Local development** runs the React app with `npm start` in `frontend` and the Functions host with `npm start` in `api` (`func start` after the API's `prestart` TypeScript build). The dev container installs both dependency sets and Azure Functions Core Tools. 

**Sandbox deployment** runs the Node service behind Cloudflare Tunnel. The settings, deployment steps and rollback procedure are in the [sandbox guide](docs/SANDBOX-NODE.md).

## Getting started

The checked-in dev-container setup installs dependencies with these commands:

```bash
npm install --prefix frontend
npm install --prefix api
npm install -g azure-functions-core-tools@4 --unsafe-perm true
```

Configure local API settings securely, including `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `DOCUMENT_STORAGE_DIR`, `UPLOAD_SIGNING_KEY`, `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`, and the other values required by the Functions.

Start the two processes in separate terminals:

```bash
cd api
npm start
```

```bash
cd frontend
npm start
```

The frontend development server runs at `http://localhost:3000`; the Functions host uses the default Azure Functions Core Tools local address. The API can also be built and tested with `npm run build` and `npm test` from `api`; the frontend provides `npm run build` and `npm test`.

## Known limitations

- TaxDome's public API is currently in private beta. The manual TaxDome handoff is deliberate: staff download the financial-data ZIP and move the needed files into TaxDome by hand. The export boundary is intended to be replaceable with a future automated push.