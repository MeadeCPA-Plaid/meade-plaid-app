/**
 * Investments Sync Endpoint
 * 
 * POST /api/investments/sync/:itemId - Manually trigger investments sync for an item
 * 
 * This endpoint syncs both holdings and investment transactions.
 * Unlike regular transactions, investments sync automatically on webhooks,
 * but this endpoint allows CPAs to manually trigger a refresh if needed.
 * 
 * @module investments-sync
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { executeQuery } from '../shared/database';
import { decrypt } from '../shared/encryption';
import { getPlaidClient } from '../shared/plaid-client';
import { syncInvestmentsForItem } from '../shared/investments-sync-service';
import { requireAuth } from '../shared/auth';
import { serverError, allowOriginHeader } from '../shared/http';

const corsHeaders = {
    ...allowOriginHeader(),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

interface ItemRow {
    item_id: number;
    access_token: Buffer;
    access_token_key_id: number;
    status: string;
    is_archived: number;
}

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

    if (req.method !== 'POST') {
        context.res = {
            status: 405,
            body: { error: 'Method not allowed' },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
        return;
    }

    try {
        const itemId = parseInt(req.params.itemId, 10);

        if (isNaN(itemId)) {
            context.res = {
                status: 400,
                body: { error: 'Invalid itemId' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // Get item and validate
        const itemResult = await executeQuery<ItemRow>(
            `SELECT item_id, access_token, access_token_key_id, status, is_archived
             FROM items WHERE item_id = $1`,
            [itemId]
        );

        if (itemResult.recordset.length === 0) {
            context.res = {
                status: 404,
                body: { error: 'Item not found' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        const item = itemResult.recordset[0];

        // Check if archived
        if (item.is_archived) {
            context.res = {
                status: 400,
                body: { error: 'Cannot sync investments for archived item' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // Check if item needs re-auth
        if (item.status === 'login_required' || item.status === 'error') {
            context.res = {
                status: 400,
                body: { 
                    error: 'Item requires re-authentication before syncing',
                    status: item.status,
                },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // Decrypt access token
        const accessToken = await decrypt(item.access_token, item.access_token_key_id);

        // Get Plaid client and sync
        const plaidClient = getPlaidClient();
        const result = await syncInvestmentsForItem(plaidClient, itemId, accessToken, context);

        if (result.error === 'PRODUCTS_NOT_SUPPORTED' ||
            result.error === 'ADDITIONAL_CONSENT_REQUIRED' ||
            result.error === 'PRODUCT_NOT_READY') {
            context.res = {
                status: 200,
                body: { available: false, message: 'Investment data is not available.', code: result.error },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        if (!result.success) {
            context.res = {
                status: 500,
                body: {
                    error: 'Investments sync failed',
                    details: result.error,
                },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        context.res = {
            status: 200,
            body: {},
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };

    } catch (err) {
        serverError(context, 'Investments sync endpoint error', err, corsHeaders);
    }
};

export default httpTrigger;