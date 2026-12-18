# Protecting Plaid encryption keys

Each environment has its own master key. The API uses it to protect the random data keys that encrypt Plaid tokens. PostgreSQL stores each data key in a 61-byte AES-256-GCM envelope authenticated with the key's database name. Keep that name stable. The API loads the master key once at startup.

| Environment | Required `MASTER_KEY_FILE` setting |
| --- | --- |
| Sandbox | `/etc/meade-sandbox/master.key` |
| Production, when commissioned | `/etc/meade-production/master.key` |

Never share keys between environments. Put only the path in the service's environment file (sandbox uses `/etc/meade-sandbox/app.env`). Staff sign in through the existing Access policy and do not need the file.

## Set up the sandbox

1. Before deploying, have the VM administrator create the key in the environment's existing protected settings directory. Use the service group for that environment. The sandbox commands below create a fresh file and refuse to overwrite an existing regular file. Keep the directory writable only by its administrator.
2. Set `MASTER_KEY_FILE=/etc/meade-sandbox/master.key` in the sandbox service environment. Back up the key separately and take a pre-feature database backup for rollback.
3. Deploy the reviewed release using the [Node host guide](SANDBOX-NODE.md). A missing setting, unreadable file or invalid key stops startup.
4. On an empty sandbox database, run the provisioning command below once as the sandbox service account with the service's PostgreSQL settings and `MASTER_KEY_FILE` supplied through its protected environment. Run it from the deployed API directory. It creates the named data key used for new links.
5. Sign in, link a sandbox bank and sync transactions. Restart the sandbox service and sync the same bank again to check a fresh process can decrypt the stored token.

The VM administrator generates the sandbox master key with these commands.

```sh
sudo sh -eu -c '
  umask 077
  set -C
  openssl rand -base64 32 > /etc/meade-sandbox/master.key
  chown root:meade-sandbox /etc/meade-sandbox/master.key
  chmod 0640 /etc/meade-sandbox/master.key
'
```

The sandbox service account provisions the first data key with this command.

```sh
cd /opt/meade-sandbox/app/api
node -e "require('./dist/shared/encryption').rotateKey('plaid_access_token_v1').catch(() => { console.error('Data key provisioning failed'); process.exitCode = 1 }).finally(require('./dist/shared/database').closePool)"
```

## Back up and restore

Keep a protected, recoverable copy of the master key separate from database backups. Losing the master key makes all tokens protected by it unreadable. Record which master-key version goes with each backup. Retain old versions for as long as any matching backups exist.

To restore, stop the environment's service and writers. Restore the database using the [PostgreSQL recovery guide](SANDBOX-POSTGRES.md) and install the matching master key at the configured path with ownership `root:<service-group>` and mode `0640`. Restart the service and sync a previously linked bank. A successful health check alone does not exercise decryption.

## Rotate the master key

Schedule downtime for this environment. This procedure preserves the data keys, their IDs and all token ciphertext.

1. Stop the service and all jobs or maintenance sessions that can write to this database. Take a database backup and confirm the matching old master key is recoverable separately.
2. Generate a fresh key at an unused path such as `/etc/meade-sandbox/master.next` with the generation commands above, substituting that path throughout. Give it the same ownership and mode. Back it up separately and record the new version. Keep both keys available throughout the change.
3. From the deployed API directory, run the command below in a fresh process as the service account with the target database's protected PostgreSQL settings. Pass the old and new **file paths**, in that order. The helper locks the key table, rewraps active and inactive keys in one transaction, and decrypts each returned database value to verify it before commit.
4. After a successful exit, have the administrator atomically replace `master.key` with `master.next` in the same directory. Restart the service so it loads the new file, then sync a previously linked bank. Take a fresh database backup and record the new key version alongside its backup inventory entry.
5. If a row fails verification, the transaction rolls back. Keep the old key installed and investigate before retrying. If the process loses its connection during commit and the outcome is uncertain, keep writers stopped. Recover the pre-rotation database backup and its matching key before retrying.

```sh
cd /opt/meade-sandbox/app/api
node -e "require('./dist/shared/encryption').rewrapAllKeys(process.argv[1], process.argv[2]).catch(() => { console.error('Master key rotation failed'); process.exitCode = 1 }).finally(require('./dist/shared/database').closePool)" \
  /etc/meade-sandbox/master.key /etc/meade-sandbox/master.next
```

To undo a completed rotation, stop writers and run the helper again with the current key file first and the recovered previous key file second. After success, install the previous key and restart. For rollback to an application release that expects raw data keys, restore the pre-feature database together with that release. Records created after that backup need separate recovery. Keep the wrapped-key database and master file available for that recovery.
