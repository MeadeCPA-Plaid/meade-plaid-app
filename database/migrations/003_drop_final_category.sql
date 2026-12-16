BEGIN;

ALTER TABLE transactions DROP COLUMN IF EXISTS final_category;

COMMIT;
