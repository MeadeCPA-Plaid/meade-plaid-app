# Meade CPA Financial Data Platform

Meade CPA staff use this app to collect client financial data and manage tax documents. Staff sign in with their Microsoft work accounts. Clients use a Plaid link to connect their banks.

## What staff can do

- Create, edit, and archive client records.
- Send bank connection or reconnection links and track their status.
- Review accounts, balances, investments, and liabilities. Sync bank data and categorize or verify transactions.
- Upload, download, and archive client documents by tax year.
- Export one client's financial data as a ZIP of CSV files. Uploaded documents stay in the app.

## Tech stack

React, TypeScript, and Material UI power the frontend. A Node.js and Express server serves the frontend and API, stores financial records in PostgreSQL, and keeps documents in a private folder on disk. The sandbox runs on Ubuntu behind Cloudflare Tunnel and uses Cloudflare Access for staff login.

## Run locally

Use Node.js 18 or later and npm. Prepare a local PostgreSQL database, a private document folder, and a master key. Set the local environment variables for the database, storage, Plaid sandbox, and login before starting the server. See [PostgreSQL setup](docs/SANDBOX-POSTGRES.md), [master key setup](docs/MASTER-KEY.md), and [hosting settings](docs/guide/06-hosting.md#settings-the-app-reads-names-only).

From the repository root, build both packages and start the app.

```sh
npm ci --prefix api
npm ci --prefix frontend
npm run build --prefix api
npm run build --prefix frontend
npm start --prefix api
```

Open [the local app](http://localhost:8181). To check that the server is running, open [the public health endpoint](http://localhost:8181/api/ping). Staff features require a valid Cloudflare Access session.

## Run the tests

From the repository root, run both suites.

```sh
npm test --prefix api
CI=true npm test --prefix frontend
```

## Guide

- [Overview](docs/guide/00-overview.md)
- [Plaid integration](docs/guide/01-plaid.md)
- [Client handling](docs/guide/02-clients.md)
- [Database](docs/guide/03-database.md)
- [Document upload](docs/guide/04-documents.md)
- [Security and login](docs/guide/05-security.md)
- [Hosting](docs/guide/06-hosting.md)
- [Operations](docs/guide/07-operations.md)

## Older notes

- [Data lifecycle](docs/DATA-LIFECYCLE.md)
- [Document storage](docs/DOCUMENT-STORAGE.md)
- [Master key setup and recovery](docs/MASTER-KEY.md)
- [API response fields](docs/RESPONSE-FIELDS.md)
- [Sandbox Node host](docs/SANDBOX-NODE.md)
- [Sandbox PostgreSQL](docs/SANDBOX-POSTGRES.md)
