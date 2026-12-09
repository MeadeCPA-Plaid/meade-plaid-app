# 4. Document upload

## Upload flow

Staff pick a client and a **tax year** first, then drop files on the Documents card. Each file goes through three steps:

1. **Ask for an upload link.** The browser calls `POST /api/upload-url` with the client, filename and tax year. The server checks the name and year, creates a document id, and returns a signed link to `PUT /api/document-upload`. The link works for **15 minutes** and **once**.
2. **Send the bytes.** The browser sends the file to that link. The server writes it to a temporary name and counts bytes as they arrive. If it passes the size limit, the upload stops with an error. Otherwise the file is moved into its final place.
3. **Confirm.** The browser calls `POST /api/documents`. The server works out the expected path itself (it does not trust the browser's), then checks the file: it exists, the size matches, the first bytes match the file type, and the SHA-256 checksum is computed. Only then is the document recorded in the database.

A file that fails step 3 is not recorded, so it never shows in the list.

## What is allowed

| Rule | Value |
| --- | --- |
| File types | pdf, png, jpg, jpeg, heic, tif, tiff, csv, txt, doc, docx, xls, xlsx |
| Maximum size | 50 MB per file |
| Tax year | Required. A whole year from 2000 to next year. Staff choose it; the app never guesses. |
| Filename | Cleaned before saving: folders and control characters removed, spaces collapsed, cut to 200 characters (the extension is kept). |
| Duplicates | The same file (same checksum) for the same client and tax year is refused. |

**Type check:** the file's first bytes must match its extension (for example a `.pdf` must start with `%PDF`), so a renamed program cannot pass as a PDF. CSV and TXT files must not contain null bytes.

**Changing the rules:** the size and the file-type list are settings (`UPLOAD_MAX_BYTES`, `UPLOAD_ALLOWED_EXTENSIONS`). Both are optional and the defaults above apply when unset.

## Errors staff see

The screen shows plain messages. Messages the server marks as safe are shown as sent; anything else becomes a generic "could not upload" message.

| Message | Cause | What to do |
| --- | --- | --- |
| File type not allowed. Allowed types: ... | Extension not in the list. | Convert the file or ask for a supported type. |
| taxYear is required. Choose the tax year for this document | No tax year selected. | Pick the year, then upload. |
| taxYear must be a whole year between 2000 and ... | Year outside the allowed range. | Pick a valid year. |
| filename is required / is not valid | Empty or unusable name. | Rename the file. |
| The upload link may have expired. Please try again. | Link older than 15 minutes, already used, or altered. | Upload again. |
| Upload too large (413) | File over 50 MB. | Compress or split the file. |
| Already uploaded (duplicate) | Same file already exists for this client and year. The message says when it was uploaded. | Use the existing file. |
| Generic failure | File failed the content check, or a server error. | Try again; if it repeats, check the logs for the correlation id. |

*To confirm: exact wording shown for a failed content check (the code lists the allowed messages in `frontend/src/services/upload-messages.ts`).*

## Where files are stored

Files are on the VM's disk, not in the database and not in any cloud storage.

- **Folder:** set by `DOCUMENT_STORAGE_DIR`. It is private to the app's service account (folders 0700, files 0600).
- **Path:** `clients/{client id}/{tax year}/{document id}-{cleaned filename}`.
- **Database row:** the `documents` table keeps the relative path, filename, size and checksum.
- **Never served directly.** The only way to get a file is the download endpoint, which checks the user first.
- **At startup** the app checks that the folder exists and is writable, and refuses to start if not.

Because the files live on the VM disk, **backups must include this folder**, together with the database.

## Download

`GET /api/documents/{document id}/download`, for signed-in staff.

- The document must exist and not be archived, and its client must not be archived. Otherwise the answer is 404. A malformed id gets 400.
- **Before any file bytes are sent,** the app writes a row to `document_downloads` (document, staff email, time). If that write fails the download fails, so there is no unrecorded download.
- The file streams to the browser as an attachment with the original filename, a content type from its extension, `nosniff`, and no-store caching.
- A row records that a download **started**, even if the transfer is cut off.

## Delete (archive)

The Delete button asks "Archive ...? It will disappear from this list. The file stays on disk." and then calls `DELETE /api/documents/{document id}`.

- The document row gets `is_archived = true`, the time and the staff email.
- The answer is 204 with no body.
- The file is **not** removed from disk. It stays in the database and in backups.
- An archived document cannot be downloaded or listed.
- Deleting a document that is already archived, or whose client is archived, does nothing.

## Download log (audit)

Downloads are recorded in the `document_downloads` table in PostgreSQL: document id, staff email and time.

To see the latest downloads (run by an administrator on the database):

`SELECT staff_email, downloaded_at FROM document_downloads ORDER BY downloaded_at DESC LIMIT 20;`

**History:** before December 2026 downloads were written to a private file in the document folder (`.download-audit.jsonl`). That file is left in place as history and is no longer written to. Keep it with backups.

**Not logged here:** uploads (the document row has its creation time) and deletions (the document row has who and when).

## Limits and known gaps

- **No virus scanning.** Files are checked by type and size only.
- **No restore button.** An archived document can only be brought back by editing the database.
- **Files are kept forever.** Archiving never removes bytes. Decide a retention rule with Bart.
- **Interrupted or duplicate uploads can leave stray files** on disk that no document row points to. There is no cleanup job.
- **No per-document history** beyond the download table and the archive fields.
- **A tax year is needed** before staff can upload, by design.
- **Backups** must cover both the database and this folder (see [Database](03-database.md#backups-and-recovery)).
