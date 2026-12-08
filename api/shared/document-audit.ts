import { constants } from 'fs';
import { appendFile } from 'fs/promises';
import path from 'path';
import { storageRoot } from './storage';

// Kept with confidential records, outside the web root and the application journal.
export async function recordDownload(email: string, docId: string): Promise<void> {
    const event = JSON.stringify({ at: new Date().toISOString(), event: 'download_started', email, doc_id: docId });
    await appendFile(path.join(storageRoot(), '.download-audit.jsonl'), event + '\n', {
        mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    });
}
