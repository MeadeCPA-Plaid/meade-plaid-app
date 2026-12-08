import { Router } from 'express';
import { pipeline } from 'stream/promises';
import { getStaffIdentity } from './shared/auth';
import { executeQuery } from './shared/database';
import { openDocument, signedUploadPath, storeUpload } from './shared/storage';
import { cleanFilename, getExtension, isUuid } from './shared/upload-validation';
import { recordDownload } from './shared/document-audit';

// Mounted after Access verification and before the buffered JSON handler.
export const documentRoutes = Router();

documentRoutes.put('/document-upload', async (req, res, next) => {
    try {
        const relative = signedUploadPath(req.query);
        if (!relative) { res.status(403).json({ error: 'The upload link may have expired. Please try again.' }); return; }
        await storeUpload(relative, req);
        res.status(201).end();
    } catch (err) { next(err); }
});

documentRoutes.get('/documents/:docId/download', async (req, res, next) => {
    try {
        const { docId } = req.params;
        if (req.method !== 'GET') { res.sendStatus(405); return; }
        if (!isUuid(docId)) { res.sendStatus(400); return; }
        const { recordset } = await executeQuery<{ filename: string; blob_path: string }>(
            `SELECT d.filename, d.blob_path FROM documents d
             JOIN clients c ON c.client_uuid = d.client_uuid
             WHERE d.doc_id = $1 AND d.is_archived = false AND c.is_archived = false`, [docId]);
        const doc = recordset[0];
        if (!doc) { res.sendStatus(404); return; }
        const file = await openDocument(doc.blob_path);
        try {
            const name = cleanFilename(doc.filename);
            await recordDownload(getStaffIdentity(res.locals.principal), docId);
            res.attachment(name).type(getExtension(name) || 'application/octet-stream')
                .set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'private, no-store');
            await pipeline(file.createReadStream(), res);
        } finally { await file.close(); }
    } catch (err) { next(err); }
});

documentRoutes.delete('/documents/:docId', async (req, res, next) => {
    try {
        const { docId } = req.params;
        if (!isUuid(docId)) { res.sendStatus(400); return; }
        await executeQuery(
            `UPDATE documents SET is_archived = true, archived_at = now(), archived_by = $2
             WHERE doc_id = $1 AND is_archived = false
               AND EXISTS (SELECT 1 FROM clients c WHERE c.client_uuid = documents.client_uuid AND c.is_archived = false)`,
            [docId, getStaffIdentity(res.locals.principal)]);
        res.status(204).end();
    } catch (err) { next(err); }
});
