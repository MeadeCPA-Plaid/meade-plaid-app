# Sandbox PostgreSQL

The Node 18.19.1 sandbox uses a shared PostgreSQL connection pool. Document contents live in the sandbox service’s private folder. The database holds their metadata, staff-entered client records and Plaid data, including the wrapped data keys.

## Set up and deploy

1. Have the database administrator prepare an empty sandbox database on the VM and a dedicated login. Restrict database access to the VM. The app needs to select, insert, update and delete rows in its tables, read its views and use its identity sequences. Use a separate owner for schema installation.
2. As the schema owner, with the sandbox database selected through the standard PostgreSQL environment, run `psql -X -v ON_ERROR_STOP=1 -f database/schema/postgres-draft.sql` from the checkout. This creates 18 tables and three views in one transaction. Start empty and link sandbox banks again.
3. Before linking a bank, provision the existing application key name `plaid_access_token_v1` in the new sandbox. Follow the [master key setup](MASTER-KEY.md) to configure the key file and provision the first wrapped data key. When restoring a database, recover its matching master key separately. The draft creates the table but supplies no key.
4. Put the five settings below in the sandbox service's protected environment file, `/etc/meade-sandbox/app.env`. Keep credentials outside Git. Deploy the merged branch using the [Node host guide](SANDBOX-NODE.md). The service picks up the settings at restart. Cloudflare routing and staff provisioning use the existing sandbox configuration.

| Setting | Purpose |
|---|---|
| PGHOST | Local PostgreSQL host or Unix socket directory |
| PGPORT | Port used by the local PostgreSQL server |
| PGDATABASE | Sandbox database name |
| PGUSER | Application's sandbox database login |
| PGPASSWORD | Password for that login |

## Verify on sandbox

1. Open the sandbox home page, then open `/api/ping`. Ping confirms the host is serving requests. Before step 7, opening `/api/clients` should return 401.
2. Once staff login is available, create a test client, search by part of its name, edit its details and reopen it. Link a sandbox bank, sync it and inspect the accounts, transaction amounts and dates. Check investments and liabilities for a bank supporting those products.
3. File a test document, repeat it for the same tax year, then file it for a second year. Check the duplicate and other-year notices. Download the CSV ZIP and open it.
4. Remove the test bank connection, then archive the test client. Confirm they disappear from their lists. Existing archive and re-link limits are described in the [data lifecycle guide](DATA-LIFECYCLE.md).

## Back up, restore and roll back

Have the database administrator make an access-restricted custom-format backup with `pg_dump -Fc --file="$backup_path" "$PGDATABASE"`. Store it securely off the VM. The archive contains financial records and wrapped data keys. Keep the matching master-key backup separately. Back up the matching files folder during the same pause in writes. See [document backup and restore](DOCUMENT-STORAGE.md).

For recovery, stop sandbox writes and restore into a separate empty sandbox database using the backup owner or an administrator. Run `pg_restore --exit-on-error --single-transaction --dbname="$restore_database" "$backup_path"`. Check ownership, the app login's privileges and the presence of the restored keys. Point the sandbox service's PGDATABASE setting at the restored database and restart the sandbox service. Keep the previous database available until verification is complete.

For an application rollback, restore the preceding release and service unit using the [Node host rollback procedure](SANDBOX-NODE.md). That release needs its previous Azure SQL setting and access to its previous database. Changes made in PostgreSQL stay there. To undo the source change, revert the merge through a new feature PR into sandbox.

## Schema review

The legacy integration script expected a table named `quickbooks_tokens`. Neither the exported Azure catalog nor the PostgreSQL draft contains it. The script now checks the 17 catalog tables and the document download audit table. The existing credit-liability APR foreign key is the sole delete cascade. The legacy one-off archive backfill used integer literals for a boolean column. Its quoted flag values work with both databases. A new empty sandbox needs no backfill.

The sandbox `documents` table includes `is_archived boolean NOT NULL DEFAULT false`, `archived_at timestamptz` and `archived_by varchar(100)`. The last two fields are nullable. The existing sandbox already has these columns. The fresh-install schema includes them. The Azure catalog documents the historical Azure database.
