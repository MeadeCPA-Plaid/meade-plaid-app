# Meade CPA app: overview

## Contents

1. [Plaid integration](01-plaid.md): linking, webhooks, syncing, categories, re-authentication, errors.
2. [Client handling](02-clients.md): create, edit, archive.
3. [Database](03-database.md): tables, encryption keys, archiving, CSV export.
4. [Document upload](04-documents.md): allowed files, errors, download, delete.
5. [Security and login](05-security.md).
6. [Hosting](06-hosting.md): VM and Cloudflare (no secrets).
7. [Operations](07-operations.md): deploy, roll back, logs, backups.

## What the app does

An internal tool for Meade CPA staff. It is the intake point for client financial data: it pulls bank transactions, investments and liabilities through Plaid, and gives staff one place to upload and manage client documents. Only staff sign in; clients only use the Plaid link.

## Core features

- **Clients:** create, edit and archive client records.
- **Connect a bank:** send a client a Plaid link (or an update link for an existing bank). Track link attempts and see each bank's status.
- **Review data:** accounts, balances, transactions, investments and liabilities (credit cards, student loans, mortgages). Staff can categorize and verify transactions and trigger a sync.
- **Documents:** upload by tax year, download, and archive client files.
- **Export:** download a ZIP of one client's data as CSV files.

## Tech stack

| Part | Technology |
| --- | --- |
| Frontend | React, TypeScript, Material-UI |
| Backend | Node.js 18, Express, TypeScript |
| Database | PostgreSQL |
| Documents | Private folder on the VM disk |
| Login | Cloudflare Access with Microsoft sign-in |
| Hosting | Ubuntu VM behind a Cloudflare Tunnel |

## At a glance

A staff request travels like this:

1. Browser goes to the app's address.
2. Cloudflare Access asks staff to sign in with their Microsoft work account.
3. A Cloudflare Tunnel passes the request to the VM. The VM has no public ports open.
4. The Node server on the VM checks the Access token again, then answers.
5. The server reads and writes **PostgreSQL** (data) and the **document folder** on the VM disk (files).
6. The server talks to **Plaid** for bank data. Plaid sends back **webhooks** (news such as "new transactions"), which are allowed past the login on one path only and are checked by signature.

The frontend (React) and the API (Node/Express) are one service, started by systemd.

## Environments and branches

| Environment | Address | Status |
| --- | --- | --- |
| Local | localhost | For development. |
| Sandbox | test.meadecpa.tax | Live. Uses Plaid's sandbox (fake banks). |
| Production | To be decided | Not built yet. Plaid production access is approved. |

- Work is built on `feature/...` branches and merged into `sandbox` by pull request.
- After a merge, the sandbox is deployed with `./deploy/deploy-sandbox.sh`.
- Production will be deployed from `main`.

## Repo layout

| Folder | What it holds |
| --- | --- |
| `api/` | Server code. One folder per endpoint (clients, items, transactions, documents, plaid-webhook, plaid-link-token, export-client-data...). |
| `api/shared/` | Shared code: database, encryption, Plaid client, sync services, storage, upload checks, login check. |
| `api/server.ts` | Starts the server and wires every endpoint. |
| `frontend/` | The React screens (client list, client detail, link complete). |
| `database/` | Schema (`schema/postgres-draft.sql`) and migrations. |
| `deploy/` | Deploy script and systemd service file. |
| `docs/` | Older design notes (data lifecycle, master key, document storage, response fields). |

## Run locally and test

1. Install: `npm install` in `frontend/` and in `api/`.
2. Add your local settings (database, Plaid sandbox keys, upload signing key, document folder). The names are in [Hosting](06-hosting.md#settings-the-app-reads-names-only). Never commit them.
3. In two terminals: `npm start` in `api/` (listens on port 8181) and `npm start` in `frontend/` (opens at localhost:3000).
4. Test: `npm test` in each folder. Passing means no failures. The API tests include `response-fields.test.ts`, which fails if an endpoint sends a field that is not on the approved list.
5. Build: `npm run build` in each folder.

## Why it is built this way

- **Own VM:** control over where client data sits.
- **Cloudflare Access in front:** staff sign in with Microsoft before any request reaches the server, and the server checks again.
- **Encrypted bank tokens:** a data key encrypts them, and a master key file on the VM encrypts the data key.
- **Archive, don't delete:** records are hidden but kept, so mistakes can be undone.
- **Need-to-know responses:** each endpoint returns only the fields its screen needs.

## Terms

- **Item**: one client's connection to one bank.
- **Hosted Link**: a Plaid-hosted web page where the client logs in to their bank.
- **Webhook**: a message Plaid sends to the app when something changes.
- **Access token**: Plaid's secret key for one Item. Stored encrypted.
- **Cursor**: a bookmark so the next transaction sync only gets what is new.
- **Archive**: hide but keep.
- **Master key**: the file on the VM that unlocks the data key.
