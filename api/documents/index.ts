/**
 * Documents Endpoint
 *
 * POST /api/documents - Confirm a completed upload and save the record
 *                        (step 3 of 3, after the browser has uploaded
 *                        to the app using a signed URL from /api/upload-url)
 * GET  /api/documents?clientUuid=...&taxYear=... - List documents for a client/year
 * GET  /api/documents/:docId - Get a single document record
 *
 * No doc_type, review_status, or extracted fields yet — this is a plain
 * filing-cabinet index with an audit trail. Classification/extraction
 * bolts on later without changing this table.
 *
 * @module documents
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { requireAuth, getStaffIdentity, ClientPrincipal } from '../shared/auth';
import { buildBlobPath, verifyBlobExists, readBlobHead, computeBlobSha256, deleteBlob } from '../shared/storage';
import {
    isUuid, isSha256Hex, validateFilenameAndYear, cleanFilename, getExtension,
    headMatchesExtension, getMaxBytes,
} from '../shared/upload-validation';
import { executeQuery } from '../shared/database';
import { allowOriginHeader, serverError } from '../shared/http';

const corsHeaders = {
    ...allowOriginHeader(),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-ms-client-principal',
};

interface DocumentRecord {
    doc_id: string;
    client_uuid: string;
    tax_year: number;
    blob_path: string;
    filename: string;
    file_size: number;
    sha256_hash: string;
    uploaded_by: string;
    uploaded_at: string;
}

/** "2022,2023" from the list query becomes [2022, 2023]; nothing becomes []. */
function parseYearList(value: string | null | undefined): number[] {
    if (!value) return [];
    return value
        .split(',')
        .map((y) => parseInt(y, 10))
        .filter((y) => Number.isInteger(y));
}

interface ConfirmUploadRequest {
    docId: string;
    clientUuid: string;
    blobPath: string;
    filename: string;
    sha256Hash: string;
    taxYear: number;
}

// One sandbox service owns the files. Serialize confirmations for the same ID so
// a concurrent rejected confirmation cannot unlink a file just recorded by another.
const confirming = new Set<string>();

const httpTrigger: AzureFunction = async function (
    context: Context,
    req: HttpRequest
): Promise<void> {
    if (req.method === 'OPTIONS') {
        context.res = { status: 200, headers: corsHeaders };
        return;
    }

    const principal = requireAuth(context, req, corsHeaders);
    if (!principal) return;

    try {
        const docId = req.params?.docId;

        switch (req.method) {
            case 'GET':
                if (docId) {
                    await getDocument(context, docId);
                } else {
                    await listDocuments(context, req);
                }
                break;

            case 'POST': {
                const id = req.body?.docId;
                if (confirming.has(id)) {
                    context.res = { status: 409, headers: corsHeaders, body: { error: 'Confirmation in progress' } };
                    return;
                }
                confirming.add(id);
                try { await confirmUpload(context, req.body, principal); }
                finally { confirming.delete(id); }
                break;
            }

            default:
                context.res = {
                    status: 405,
                    body: { error: 'Method not allowed' },
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                };
        }
    } catch (err) {
        // Generic message plus a reference number; the real error goes to the logs only
        serverError(context, 'documents endpoint failed', err, corsHeaders);
    }

    /**
     * POST /api/documents — confirm a completed upload and save the record.
     * Verifies the blob genuinely exists (doesn't trust the browser's word for it)
     * and checks for duplicates via SHA-256 hash before inserting.
     */
    async function confirmUpload(
        ctx: Context,
        body: ConfirmUploadRequest,
        principal: ClientPrincipal
    ): Promise<void> {
        if (!body?.docId || !body?.clientUuid || !body?.blobPath || !body?.filename || !body?.sha256Hash) {
            ctx.res = {
                status: 400,
                body: { error: 'docId, clientUuid, blobPath, filename, and sha256Hash are required' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        const bad = (status: number, error: string) => {
            ctx.res = {
                status,
                body: { error },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
        };

        // ---- Shape checks (nothing touches storage or the database yet) ----
        if (!isUuid(body.docId) || !isUuid(body.clientUuid)) {
            return bad(400, 'docId and clientUuid must be valid ids');
        }
        if (!isSha256Hex(body.sha256Hash)) {
            return bad(400, 'sha256Hash must be a 64-character hex string');
        }
        const validation = validateFilenameAndYear(body.filename, body.taxYear);
        if (!validation.ok) {
            return bad(400, validation.error as string);
        }

        const taxYear = body.taxYear; // validated above: required whole year

        // The blob path must be exactly the one /api/upload-url issued for this
        // client, year and document. This stops someone confirming (and so
        // "claiming") a file that belongs to another client or path.
        const blobPath = buildBlobPath(body.clientUuid, taxYear, body.docId, body.filename);
        if (body.blobPath !== blobPath) {
            return bad(400, 'blobPath does not match this upload');
        }

        const clientCheck = await executeQuery<{ client_id: number }>(
            `SELECT client_id FROM clients WHERE client_uuid = $1 AND is_archived = false`,
            [body.clientUuid]
        );
        if (clientCheck.recordset.length === 0) {
            return bad(404, 'Client not found');
        }

        const alreadySaved = await executeQuery<{ doc_id: string }>(
            `SELECT doc_id FROM documents WHERE doc_id = $1`,
            [body.docId]
        );
        if (alreadySaved.recordset.length > 0) {
            return bad(409, 'This upload was already confirmed');
        }

        // ---- Storage checks: the browser uploaded directly, so inspect what actually arrived ----
        const blob = await verifyBlobExists(blobPath);
        if (!blob.exists) {
            return bad(400, 'The upload link may have expired. Please try again.');
        }

        const maxBytes = getMaxBytes();
        const rejectAndDelete = async (status: number, error: string, reason: string) => {
            await deleteBlob(blobPath);
            ctx.log.warn(`Rejected upload ${body.docId} (${reason}); blob deleted`);
            return bad(status, error);
        };

        if (!blob.sizeBytes || blob.sizeBytes <= 0) {
            return rejectAndDelete(400, 'The uploaded file is empty', 'empty');
        }
        if (blob.sizeBytes > maxBytes) {
            return rejectAndDelete(413, `File is too large. The limit is ${Math.floor(maxBytes / (1024 * 1024))} MB`, 'too_large');
        }

        const ext = getExtension(cleanFilename(body.filename));
        const head = await readBlobHead(blobPath, 16);
        if (!headMatchesExtension(head, ext)) {
            return rejectAndDelete(400, `The file contents do not match a .${ext} file`, 'content_mismatch');
        }

        const actualHash = await computeBlobSha256(blobPath);
        if (actualHash.toLowerCase() !== body.sha256Hash.toLowerCase()) {
            return rejectAndDelete(400, 'The uploaded file does not match its checksum. Please upload it again', 'hash_mismatch');
        }

        // Duplicate check: same client, same tax year, same file content
        const existing = await executeQuery<DocumentRecord>(
            `SELECT doc_id, filename, uploaded_at FROM documents
             WHERE client_uuid = $1 AND tax_year = $2 AND sha256_hash = $3 AND is_archived = false`,
            [body.clientUuid, taxYear, actualHash]
        );

        if (existing.recordset.length > 0) {
            ctx.log(`Duplicate upload detected for client ${body.clientUuid}: matches ${existing.recordset[0].doc_id}`);
            ctx.res = {
                status: 200,
                body: {
                    duplicate: true,
                    message: 'This file was already uploaded for this client and tax year',
                    existingDoc: {
                        doc_id: existing.recordset[0].doc_id,
                        filename: existing.recordset[0].filename,
                        uploaded_at: existing.recordset[0].uploaded_at,
                    },
                },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // Same file already filed under a different tax year: still saved, but staff are told
        const otherYear = await executeQuery<DocumentRecord>(
            `SELECT tax_year, filename, uploaded_at FROM documents
             WHERE client_uuid = $1 AND tax_year <> $2 AND sha256_hash = $3 AND is_archived = false
             ORDER BY uploaded_at DESC NULLS LAST LIMIT 1`,
            [body.clientUuid, taxYear, actualHash]
        );
        const sameFileInOtherYear = otherYear.recordset[0]
            ? {
                  taxYear: otherYear.recordset[0].tax_year,
                  filename: otherYear.recordset[0].filename,
              }
            : undefined;

        const staffIdentity = getStaffIdentity(principal);

        await executeQuery(
            `INSERT INTO documents (
                doc_id, client_uuid, tax_year, blob_path, filename,
                file_size, sha256_hash, uploaded_by
            )
            VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8
            )`,
            [
                body.docId,
                body.clientUuid,
                taxYear,
                blobPath,
                cleanFilename(body.filename),
                blob.sizeBytes || 0,
                actualHash,
                staffIdentity,
            ]
        );

        ctx.log(`Document ${body.docId} saved for client ${body.clientUuid}`);

        ctx.res = {
            status: 201,
            body: { message: 'Document recorded successfully', sameFileInOtherYear },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
    }

    /**
     * GET /api/documents?clientUuid=...&taxYear=... — list documents.
     * clientUuid is required; taxYear optionally narrows to one filing year.
     */
    async function listDocuments(ctx: Context, request: HttpRequest): Promise<void> {
        const clientUuid = request.query?.clientUuid;
        const taxYear = request.query?.taxYear;

        if (!clientUuid || !isUuid(clientUuid)) {
            ctx.res = {
                status: 400,
                body: { error: 'A valid clientUuid query parameter is required' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // also_in_years: other tax years in which this client has a file with the same
        // checksum ("2022,2023"), worked out here so nothing extra is stored. It looks at
        // every year, even when taxYear narrows the list.
        let query = `
            SELECT d.doc_id, d.tax_year, d.filename, d.uploaded_at,
                   (SELECT string_agg(y.tax_year::text, ',' ORDER BY y.tax_year)
                      FROM (SELECT DISTINCT o.tax_year FROM documents o
                             WHERE o.client_uuid = d.client_uuid
                               AND o.is_archived = false
                               AND o.sha256_hash = d.sha256_hash
                               AND o.tax_year <> d.tax_year) y) AS also_in_years
            FROM documents d
            WHERE d.client_uuid = $1 AND d.is_archived = false
              AND EXISTS (SELECT 1 FROM clients c WHERE c.client_uuid = d.client_uuid AND c.is_archived = false)`;

        const params: unknown[] = [clientUuid];

        if (taxYear) {
            query += ` AND d.tax_year = $2`;
            const year = parseInt(taxYear, 10);
            params.push(year);
            if (!Number.isInteger(year)) {
                ctx.res = {
                    status: 400,
                    body: { error: 'taxYear must be a whole number' },
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                };
                return;
            }
        }

        query += ` ORDER BY d.uploaded_at DESC NULLS LAST`;

        const result = await executeQuery<DocumentRecord & { also_in_years?: string | null }>(query, params);

        ctx.log(`Listed ${result.recordset.length} documents for client ${clientUuid}`);

        ctx.res = {
            status: 200,
            body: {
                documents: result.recordset.map(doc => ({
                    doc_id: doc.doc_id,
                    tax_year: doc.tax_year,
                    filename: doc.filename,
                    uploaded_at: doc.uploaded_at,
                    also_in_years: parseYearList(doc.also_in_years),
                })),
            },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
    }

    /**
     * GET /api/documents/:docId — single document record.
     */
    async function getDocument(ctx: Context, id: string): Promise<void> {
        if (!isUuid(id)) {
            ctx.res = {
                status: 400,
                body: { error: 'docId must be a valid id' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }
        const result = await executeQuery<DocumentRecord>(
            `SELECT doc_id
             FROM documents
             WHERE doc_id = $1 AND is_archived = false
               AND EXISTS (SELECT 1 FROM clients c WHERE c.client_uuid = documents.client_uuid AND c.is_archived = false)`,
            [id]
        );

        if (result.recordset.length === 0) {
            ctx.res = {
                status: 404,
                body: { error: 'Document not found' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        ctx.res = {
            status: 200,
            body: {},
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
    }
};

export default httpTrigger;