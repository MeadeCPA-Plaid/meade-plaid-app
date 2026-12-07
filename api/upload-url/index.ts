/**
 * Upload URL Endpoint
 *
 * POST /api/upload-url - Get a short-lived, write-only SAS URL for uploading
 * a single document directly to Blob Storage.
 *
 * Flow this supports (step 1 of 3):
 *   1. Browser calls this endpoint with { clientUuid, taxYear, filename } <- here
 *   2. Browser uploads the file directly to Blob using the returned SAS URL
 *   3. Browser calls POST /api/documents to confirm the upload and save the record
 *
 * @module upload-url
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { randomUUID } from 'crypto';
import { requireAuth } from '../shared/auth';
import { buildBlobPath, generateUploadSasUrl } from '../shared/storage';
import { executeQuery } from '../shared/database';
import { isUuid, validateFilenameAndYear, getMaxBytes } from '../shared/upload-validation';
import { allowOriginHeader, serverError } from '../shared/http';

const corsHeaders = {
    ...allowOriginHeader(),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-ms-client-principal',
};

interface UploadUrlRequest {
    clientUuid: string;
    filename: string;
    /** Required. Chosen by staff on screen. */
    taxYear: number;
    /** Optional. Size in bytes the browser intends to upload, checked against the limit up front. */
    fileSize?: number;
}

const httpTrigger: AzureFunction = async function (
    context: Context,
    req: HttpRequest
): Promise<void> {
    if (req.method === 'OPTIONS') {
        context.res = { status: 200, headers: corsHeaders };
        return;
    }

    // Second, independent auth lock — don't rely solely on the edge gate
    const principal = requireAuth(context, req, corsHeaders);
    if (!principal) return;

    try {
        const body = req.body as UploadUrlRequest;

        if (!body?.clientUuid || !body?.filename) {
            context.res = {
                status: 400,
                body: { error: 'clientUuid and filename are required' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        if (!isUuid(body.clientUuid)) {
            context.res = {
                status: 400,
                body: { error: 'clientUuid is not valid' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        const validation = validateFilenameAndYear(body.filename, body.taxYear);
        if (!validation.ok) {
            context.res = {
                status: 400,
                body: { error: validation.error },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        const maxBytes = getMaxBytes();
        if (body.fileSize !== undefined && (typeof body.fileSize !== 'number' || body.fileSize <= 0 || body.fileSize > maxBytes)) {
            context.res = {
                status: 413,
                body: { error: `File is too large. The limit is ${Math.floor(maxBytes / (1024 * 1024))} MB`, maxBytes },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // Confirm the client_uuid actually exists before handing out a SAS URL for it
        const clientCheck = await executeQuery<{ client_id: number }>(
            `SELECT client_id FROM clients WHERE client_uuid = $1 AND is_archived = false`,
            [body.clientUuid]
        );

        if (clientCheck.recordset.length === 0) {
            context.res = {
                status: 404,
                body: { error: 'Client not found' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        const taxYear = body.taxYear; // already validated as a whole year above
        const docId = randomUUID();
        const blobPath = buildBlobPath(body.clientUuid, taxYear, docId, body.filename);

        const { sasUrl, expiresAt } = await generateUploadSasUrl(blobPath);

        context.log(`Issued upload URL for client ${body.clientUuid}, doc ${docId}`);

        context.res = {
            status: 200,
            body: {
                docId,
                blobPath,
                sasUrl,
                expiresAt: expiresAt.toISOString(),
                taxYear,
                maxBytes,
            },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
    } catch (err) {
        // Generic message plus a reference number; the real error goes to the logs only
        serverError(context, 'upload-url failed', err, corsHeaders);
    }
};

export default httpTrigger;