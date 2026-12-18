import { executeQuery } from './database';

export async function recordDownload(email: string, docId: string): Promise<void> {
    await executeQuery(
        'INSERT INTO document_downloads (doc_id, staff_email) VALUES ($1, $2)',
        [docId, email],
    );
}
