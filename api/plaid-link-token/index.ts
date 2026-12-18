/**
 * Create Link Token Endpoint
 * 
 * Creates a Plaid Hosted Link for a client to connect their bank.
 * Supports both new connections and update mode (re-authentication).
 * 
 * MULTI-ITEM SUPPORT:
 * - NEW LINKS: Multi-item enabled (client can connect multiple banks in one session)
 * - UPDATE MODE: Single-item only (re-authenticate one existing connection)
 * 
 * POST /api/plaid/link-token
 * Body: { clientId: number, itemId?: number }
 * 
 * @module plaid-link-token
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { executeQuery } from '../shared/database';
import { createLinkToken, createPlaidUser } from '../shared/plaid-client';
import { decrypt } from '../shared/encryption';
import { requireAuth } from '../shared/auth';
import { logError } from '../shared/safe-log';
import { allowOriginHeader, serverError } from '../shared/http';

/**
 * Client record from database
 */
interface ClientRecord {
    client_id: number;
    first_name: string;
    last_name: string;
    email: string;
    phone_number: string | null;
    plaid_user_id: string | null;  // Added for Multi-Item Link
}

/**
 * Item record for update mode
 */
interface ItemRecord {
    item_id: number;
    client_id: number;
    access_token: Buffer;
    access_token_key_id: number;
    institution_name: string | null;
}

const httpTrigger: AzureFunction = async function (
    context: Context,
    req: HttpRequest
): Promise<void> {
    const corsHeaders = {
        ...allowOriginHeader(),
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        context.res = { status: 200, headers: corsHeaders };
        return;
    }

    const principal = requireAuth(context, req, corsHeaders);
    if (!principal) return;

    // Only accept POST
    if (req.method !== 'POST') {
        context.res = {
            status: 405,
            body: { error: 'Method not allowed' },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
        return;
    }

    try {
        const { clientId, itemId } = req.body || {};

        // Validate clientId
        if (!clientId) {
            context.res = {
                status: 400,
                body: { error: 'clientId is required' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        context.log(`Creating link token for client: ${clientId}, itemId: ${itemId || 'new'}`);

        // Fetch client from database (now includes plaid_user_id)
        const clientResult = await executeQuery<ClientRecord>(
            `SELECT client_id, email, phone_number, plaid_user_id
             FROM clients
             WHERE client_id = $1`,
            [clientId]
        );

        if (clientResult.recordset.length === 0) {
            context.res = {
                status: 404,
                body: { error: 'Client not found' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        const client = clientResult.recordset[0];
        context.log(`Found client ${clientId}`);

        // Both OAuth and Hosted Link completion use the configured return page.
        const baseUrl = process.env.PLAID_REDIRECT_URI_BASE?.trim();
        if (!baseUrl) throw new Error('PLAID_REDIRECT_URI_BASE is required');
        const redirectUri = `${baseUrl}/bank/link-complete`;
        context.log('Using redirect_uri (OAuth)');

        // Determine if this is update mode
        const isUpdateMode = !!itemId;

        // ============================================================
        // UPDATE MODE: Re-authenticate existing item (single-item only)
        // ============================================================
        if (isUpdateMode) {
            context.log(`UPDATE MODE for item: ${itemId}`);
            
            // Fetch item for update mode
            const itemResult = await executeQuery<ItemRecord>(
                `SELECT item_id, client_id, access_token, access_token_key_id, institution_name
                 FROM items
                 WHERE item_id = $1 AND client_id = $2`,
                [itemId, clientId]
            );

            if (itemResult.recordset.length === 0) {
                context.res = {
                    status: 404,
                    body: { error: 'Item not found or does not belong to this client' },
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                };
                return;
            }

            const item = itemResult.recordset[0];
            context.log(`Update mode for item: ${item.institution_name}`);

            // Decrypt the access token for update mode
            const accessToken = await decrypt(item.access_token, item.access_token_key_id);

            // Create UPDATE MODE link token (single-item, no multi-item)
            const linkResponse = await createLinkToken({
                clientUserId: String(client.client_id),
                phoneNumber: client.phone_number || undefined,
                email: client.email,
                accessToken, // This triggers update mode
                redirectUri,  // REQUIRED for OAuth banks! Must be in Plaid Dashboard.
                completionRedirectUri: redirectUri,
                accountSelectionEnabled: true,
                // NOTE: No plaidUserId for update mode - single item only
            });

            context.log(`Link token created (update mode)`);

            // Save link token to database
            await executeQuery(
                `INSERT INTO link_tokens (link_token, client_id, hosted_link_url, expires_at, status)
                 VALUES ($1, $2, $3, $4, 'pending')`,
                [
                    linkResponse.link_token,
                    client.client_id,
                    linkResponse.hosted_link_url,
                    linkResponse.expiration,
                ]
            );

            context.log(`Link token saved to database`);

            // Return response for update mode
            context.res = {
                status: 200,
                body: {
                    hostedLinkUrl: linkResponse.hosted_link_url,
                    expiresAt: linkResponse.expiration,
                },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // ============================================================
        // NEW LINK: Multi-item enabled (client can connect multiple banks)
        // ============================================================
        context.log(`NEW LINK (multi-item) for client: ${clientId}`);

        let plaidUserId = client.plaid_user_id;

        // Step 1: Check if client has a plaid_user_id, create one if not
        if (!plaidUserId) {
            context.log(`Client ${clientId} has no plaid_user_id, creating one...`);
            
            try {
                // Call Plaid /user/create
                const userResponse = await createPlaidUser(String(client.client_id));
                plaidUserId = userResponse.user_id;
                
                context.log(`Created Plaid user for client ${clientId}`);
                
                // Save the plaid_user_id to the clients table
                await executeQuery(
                    `UPDATE clients SET plaid_user_id = $1 WHERE client_id = $2`,
                    [plaidUserId, clientId]
                );
                
                context.log(`Saved plaid_user_id to clients table`);
            } catch (userError) {
                // Log the error but continue - we can still create a single-item link
                logError(context, 'Error creating Plaid user', userError);
                context.log.warn('Proceeding without multi-item link due to user creation error');
                plaidUserId = null;
            }
        } else {
            context.log(`Client ${clientId} already has a Plaid user`);
        }

        // Step 2: Create link token with multi-item enabled (if we have plaidUserId)
        const linkResponse = await createLinkToken({
            clientUserId: String(client.client_id),
            phoneNumber: client.phone_number || undefined,
            email: client.email,
            plaidUserId: plaidUserId || undefined,  // Enable multi-item if available
            redirectUri,  // REQUIRED for OAuth banks! Must be in Plaid Dashboard.
            completionRedirectUri: redirectUri,
            // No accessToken = new link, not update mode
            accountSelectionEnabled: true,
        });

        context.log(`Link token created (new link)`);
        context.log(`Multi-item enabled: ${!!plaidUserId}`);

        // Save link token to database
        await executeQuery(
            `INSERT INTO link_tokens (link_token, client_id, hosted_link_url, expires_at, status)
             VALUES ($1, $2, $3, $4, 'pending')`,
            [linkResponse.link_token, client.client_id, linkResponse.hosted_link_url, linkResponse.expiration]
        );

        context.log(`Link token saved to database`);

        // Return response for new link
        context.res = {
            status: 200,
            body: {
                hostedLinkUrl: linkResponse.hosted_link_url,
                expiresAt: linkResponse.expiration,
            },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };

    } catch (error) {
        serverError(context, 'Error creating link token', error, corsHeaders, 'Failed to create link token');
    }
};

export default httpTrigger;