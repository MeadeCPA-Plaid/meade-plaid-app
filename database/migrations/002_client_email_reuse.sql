BEGIN;

DROP INDEX IF EXISTS uq_clients_email;
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_email_active ON clients (email) WHERE is_archived = false;

COMMIT;
