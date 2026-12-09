# Meade CPA Financial Data Platform

Meade CPA staff use this internal app to collect client financial data and manage tax documents. Staff sign in with their Microsoft work accounts. Clients connect their banks through a Plaid-hosted link.

## What staff can do

- Create, edit, and archive client records.
- Send bank connection or reconnection links and track their status.
- Review accounts, balances, investments, and liabilities. Sync bank data and categorize or verify transactions.
- Upload, download, and archive client documents by tax year.
- Export one client's financial data as a ZIP of CSV files for manual import into TaxDome. Uploaded documents stay in the app.

## Tech stack

React, TypeScript, and Material UI power the frontend. A single Node.js service on Ubuntu serves the frontend and the Express API. It stores financial records in PostgreSQL and documents in a private folder on disk. Cloudflare Access handles Microsoft sign-in, Cloudflare Tunnel forwards requests, and the API verifies the staff session. The API also verifies signatures on incoming Plaid webhooks and stores bank access tokens encrypted.

## Environments

- **Sandbox** is live at [test.meadecpa.tax](https://test.meadecpa.tax) and uses Plaid's simulated banks.
- **Production** is planned. It will deploy from `main` and use Plaid production accounts.

## Run locally

Use Node.js 18 or later and npm. Prepare a local PostgreSQL database, a private document folder, and a master key. Set the local environment variables for the database, storage, Plaid sandbox, and login before starting the server. See [PostgreSQL setup](docs/SANDBOX-POSTGRES.md), [master key setup](docs/MASTER-KEY.md), and [hosting settings](docs/guide/06-hosting.md#settings-the-app-reads-names-only).

From the repository root, install dependencies, build the frontend, and start the API. The API builds automatically on startup.

```sh
npm ci --prefix api
npm ci --prefix frontend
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

## How deploys work

Feature branches are reviewed and merged into `sandbox`. An operator pulls the merged branch on the sandbox host, applies any required database migrations, and runs `./deploy/deploy-sandbox.sh` to build the release and restart the service. The operator then checks the health endpoint and signs in to verify the release. See [Operations](docs/guide/07-operations.md) for deployment and rollback steps.

## Guide contents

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
