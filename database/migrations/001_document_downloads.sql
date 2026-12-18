BEGIN;

CREATE TABLE IF NOT EXISTS document_downloads (
  download_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id uuid NOT NULL REFERENCES documents (doc_id),
  staff_email text NOT NULL,
  downloaded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_downloads_doc_id_downloaded_at_idx
  ON document_downloads (doc_id, downloaded_at);

COMMIT;
