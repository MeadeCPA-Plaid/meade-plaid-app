/**
 * Link Sessions Endpoint
 * 
 * GET /api/link-sessions - List all link tokens with status
 * GET /api/link-sessions?needsAction=true - Only links needing CPA attention
 * GET /api/link-sessions?clientId=3 - Links for specific client
 * 
 * Note: The link_token table uses link_token (the string) as the primary key,
 *       NOT a separate link_token_id column.
 * 
 * This endpoint helps CPAs see:
 * - Failed link attempts (client exited, didn't complete, etc.)
 * - Expired links that need to be resent
 * - Pending links that haven't been used yet
 * 
 * @module link-sessions
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { executeQuery } from '../shared/database';
import { requireAuth } from '../shared/auth';
import { serverError, allowOriginHeader } from '../shared/http';

/**
 * Link token with session info
 */
interface LinkTokenWithStatus {
    created_at: string;
    last_session_status: string | null;
}

const corsHeaders = {
    ...allowOriginHeader(),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

/**
 * Main HTTP trigger handler
 */
const httpTrigger: AzureFunction = async function (
    context: Context,
    req: HttpRequest
): Promise<void> {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        context.res = { status: 200, headers: corsHeaders };
        return;
    }

    const principal = requireAuth(context, req, corsHeaders);
    if (!principal) return;

    try {
        // List all link tokens with optional filters
        await listLinkTokens(context, req);

    } catch (error) {
        serverError(context, 'Link sessions endpoint error', error, corsHeaders);
    }
};

/**
 * List link tokens with filtering options
 * 
 * Query params:
 * - clientId: Filter by client
 * - status: pending, failed, expired, used
 * - needsAction: true to show only links needing CPA attention
 * - days: How many days back to look (default 7)
 */
async function listLinkTokens(context: Context, req: HttpRequest): Promise<void> {
    const clientId = req.query?.clientId;
    const status = req.query?.status; // pending, failed, expired, used
    const needsAction = req.query?.needsAction === 'true';
    const days = parseInt(req.query?.days || '7', 10);

    context.log(`Listing link tokens: clientId=${clientId}, status=${status}, needsAction=${needsAction}, days=${days}`);

    let whereClause = "WHERE c.is_archived = false AND lt.created_at > now() - $1::integer * interval '1 day'";
    const params = [days];

    if (clientId) {
        whereClause += ' AND lt.client_id = $2';
        params.push(parseInt(clientId, 10));
    }

    if (status) {
        switch (status) {
            case 'pending':
                whereClause += " AND lt.status = 'pending' AND lt.expires_at > now()";
                break;
            case 'failed':
                whereClause += " AND lt.last_session_status IS NOT NULL AND lt.last_session_status != 'SUCCESS' AND lt.status != 'used'";
                break;
            case 'expired':
                whereClause += " AND lt.expires_at < now() AND lt.status != 'used'";
                break;
            case 'used':
                whereClause += " AND lt.status = 'used'";
                break;
        }
    }

    if (needsAction) {
        // Filter to only show links that need CPA action
        whereClause += ` AND (
            (lt.expires_at < now() AND lt.status != 'used')  -- Expired
            OR (lt.last_session_status IN ('EXITED', 'REQUIRES_CREDENTIALS', 'REQUIRES_QUESTIONS', 'REQUIRES_SELECTIONS'))  -- User didn't complete
            OR (lt.last_session_status IS NOT NULL AND lt.last_session_status != 'SUCCESS' AND lt.status != 'used')  -- Other failures
        )`;
    }

    const query = `
        SELECT 
            lt.created_at, lt.last_session_status
        FROM link_tokens lt
        JOIN clients c ON lt.client_id = c.client_id
        ${whereClause}
        ORDER BY 
            CASE 
                WHEN lt.status = 'used' THEN 3
                WHEN lt.expires_at < now() THEN 2
                WHEN lt.last_session_status IS NOT NULL AND lt.last_session_status != 'SUCCESS' THEN 1
                ELSE 4
            END,
            lt.created_at DESC NULLS LAST
    `;

    const result = await executeQuery<LinkTokenWithStatus>(query, params);

    context.res = {
        status: 200,
        body: {
            linkTokens: result.recordset.map(session => ({
                created_at: session.created_at,
                last_session_status: session.last_session_status,
            })),
        },
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    };
}

export default httpTrigger;
