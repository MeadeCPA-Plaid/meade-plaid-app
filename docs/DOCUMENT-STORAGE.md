# Sandbox document storage

Staff select a client and tax year, then upload through the app. Each signed upload link is valid for 15 minutes and accepts one successful write. The API checks the actual file type, size and SHA-256 checksum before recording it in PostgreSQL. Downloads require a signed-in staff member and an active client and document. Archiving keeps the file.

Each download records the document ID, signed-in staff email and start time in PostgreSQL's `document_downloads` table before the app sends any file bytes. An audit write failure blocks the download. A row records a start, even if the transfer is later interrupted. Historical entries stay in the private storage directory's `.download-audit.jsonl` file.

## Location and settings

Set these in the protected service environment file `/etc/meade-sandbox/app.env`.

| Setting | Purpose |
| --- | --- |
| `DOCUMENT_STORAGE_DIR` | Absolute path to the private files directory. Defaults to `/var/lib/meade-sandbox/files`. Use a real directory owned by `meade-sandbox` with mode 0700, outside the checkout and web root. |
| `UPLOAD_SIGNING_KEY` | Required random secret used to sign upload links. Provision at least 32 random bytes encoded as hex or base64 through your secret-management process. Replacing it and restarting invalidates outstanding links. |
| `UPLOAD_MAX_BYTES` | Upload limit in bytes, default 52428800 (50 MiB). |
| `UPLOAD_ALLOWED_EXTENSIONS` | Comma-separated allowed filename extensions. Defaults to pdf, png, jpg, jpeg, heic, tif, tiff, csv, txt, doc, docx, xls and xlsx. |

Files have mode 0600. Each database row holds a relative path of the form `clients/{client_uuid}/{tax_year}/{doc_id}-{safe_filename}`. Keep the UUID naming. It stays stable when a client changes names and avoids putting the client name in a directory. The filename can still identify a taxpayer. Treat full paths, signed URLs and backup inventories as confidential. Do not log request query strings.

## Install the sandbox release

Before deploying, provision the signing key and confirm the service account can write to the existing private directory. The host stops at startup if either check fails. The existing sandbox already has the document archive columns. Use the existing Entra staff policy to grant staff access.

After merge, run these commands as the checkout owner on the VM. The deploy script installs the revised service file, reloads systemd and restarts the sandbox with the matching application.

```bash
cd /home/tosh/projects/meade-app
git switch sandbox
git pull --ff-only origin sandbox
```

Before running the deploy script, select the sandbox database using the schema owner’s PostgreSQL connection settings. From the updated checkout, run the migration below. It is safe to repeat. Confirm the sandbox app login has INSERT permission on the new table. If existing default privileges do not cover it, run the grant below in psql as the schema owner, setting `app_role` to the service’s actual `PGUSER`.

```bash
psql -X -v ON_ERROR_STOP=1 -f database/migrations/001_document_downloads.sql
```

```sql
\prompt 'Sandbox app PGUSER: ' app_role
GRANT INSERT ON TABLE document_downloads TO :"app_role";
```

Then deploy as the checkout owner.

```bash
./deploy/deploy-sandbox.sh
systemctl is-active meade-sandbox.service
curl --fail --silent --show-error http://127.0.0.1:8181/api/ping
```

If the matching application has already been installed and only the unit needs installing, run the following from the updated checkout.

```bash
sudo install -m 0644 deploy/meade-sandbox.service /etc/systemd/system/meade-sandbox.service
sudo systemctl daemon-reload
sudo systemctl restart meade-sandbox.service
systemctl is-active meade-sandbox.service
```

## Back up and restore

1. Schedule a window and stop the sandbox app so document bytes and database rows describe the same point in time. Take a PostgreSQL backup and a copy of the entire private files directory, including hidden files and archived documents. Restart the sandbox after both captures. Keep matching, encrypted copies off the VM, restricted to recovery personnel. Protect the service settings and the matching Plaid master key separately.
2. For recovery, stop the sandbox app. Restore PostgreSQL into a separate empty database following the [sandbox database recovery instructions](SANDBOX-POSTGRES.md). While the app remains stopped, restore the matching files into an empty private directory under `/var/lib/meade-sandbox`. Preserve the relative paths, ownership and modes. Keep the previous copies for recovery.
3. Set the sandbox database and storage settings to the restored pair, recover the protected settings and matching master key, then restart the sandbox service. Sign in, download a known test document and compare its SHA-256 with the saved database value. Check an archived test document remains hidden.

Archive retains bytes indefinitely. Duplicate or interrupted uploads may also leave files without document rows, and an interrupted process may leave a temporary file or upload reservation. Monitor free space and backup growth. There is no automatic purge. Disk permissions do not encrypt files.

## Roll back

Rolling back to the previous disk-backed release resumes audit writes to the JSONL file. Retain the database table and the historical file to preserve both periods of audit history. Pause staff access during rollback. Preserve the database and files together first. Follow the [previous release and unit procedure](SANDBOX-NODE.md#roll-back). A Blob-backed release needs its original storage settings and Blob data. It cannot read VM-only uploads or enforce the new document archive flag. Keep staff access suspended until those differences have been reconciled or the disk-backed release is restored.
