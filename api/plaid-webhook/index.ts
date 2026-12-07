/**
 * Plaid Webhook Handler
 * 
 * Receives webhooks from Plaid and processes them:
 * - SESSION_FINISHED: Exchange token(s), save item(s) + accounts (with duplicate prevention)
 *   - SUPPORTS MULTI-ITEM: Loops through public_tokens[] array
 * - ITEM webhooks: Update item status (including ERROR with ITEM_LOGIN_REQUIRED)
 * - TRANSACTIONS webhooks: Set sync flag (only when historical_update_complete=true for new items)
 * - LIABILITIES webhooks: Sync liability data automatically
 * - USER_ACCOUNT_REVOKED: Mark specific account as inactive
 * 
 * Endpoint: POST /api/plaid/webhook
 * 
 * @module plaid-webhook
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { PlaidApi } from 'plaid';
import { executeQuery } from '../shared/database';
import { encrypt, decrypt } from '../shared/encryption';
import { exchangePublicToken, getItem, getAccounts, getPlaidClient } from '../shared/plaid-client';
import { syncTransactionsForItem } from '../shared/transaction-sync-service';
import { verifyPlaidWebhook } from '../shared/webhook-verification';

import { 
    syncLiabilitiesForItem, 
    archiveLiabilitiesForItem, 
    archiveLiabilitiesForAccounts 
} from '../shared/liabilities-sync-service';
import {
    syncInvestmentsForItem,
    syncHoldingsOnly,
    archiveInvestmentsForItem,
    archiveInvestmentsForAccounts,
} from '../shared/investments-sync-service';
import { serverError, allowOriginHeader } from '../shared/http';
import { redact } from '../shared/safe-log';

// OAuth institutions - these use OAuth flow instead of credential-based
// This list is not exhaustive but covers major OAuth banks
const OAUTH_INSTITUTIONS = [
    'ins_127989', // Chase
    'ins_127991', // Wells Fargo
    'ins_56',     // Chase (alternate)
    'ins_4',      // Wells Fargo (alternate)
    'ins_5',      // Bank of America
    'ins_127990', // Bank of America
    'ins_3',      // US Bank
    'ins_12',     // US Bank (alternate)
    'ins_127987', // Capital One
    'ins_9',      // Capital One (alternate)
    'ins_10',     // American Express
    'ins_127986', // Citi
    'ins_7',      // TD Bank
    'ins_13',     // PNC
    'ins_14',     // Regions
];

/**
 * Check if an institution uses OAuth
 */
function isOAuthInstitution(institutionId: string | null): boolean {
    if (!institutionId) return false;
    return OAUTH_INSTITUTIONS.includes(institutionId);
}

/**
 * Plaid webhook payload structure
 * 
 * Note: Different webhooks have different fields.
 * - ERROR webhook has error details in the `error` object
 * - USER_ACCOUNT_REVOKED has `account_id` for the specific revoked account
 * - SESSION_FINISHED has `public_token` OR `public_tokens[]` (for multi-item)
 * - SYNC_UPDATES_AVAILABLE has `initial_update_complete` and `historical_update_complete`
 */
interface PlaidWebhook {
    webhook_type: string;
    webhook_code: string;
    item_id?: string;
    account_id?: string;  // For USER_ACCOUNT_REVOKED - specific account that was revoked
    error?: {
        error_type: string;
        error_code: string;        // e.g., "ITEM_LOGIN_REQUIRED" lives HERE, not in webhook_code!
        error_code_reason?: string; // e.g., "OAUTH_INVALID_TOKEN", "OAUTH_CONSENT_EXPIRED"
        error_message: string;
    };
    new_transactions?: number;
    removed_transactions?: string[];
    consent_expiration_time?: string;
    // SESSION_FINISHED specific fields
    public_token?: string;      // Single-item (legacy or update mode)
    public_tokens?: string[];   // Multi-item array!
    status?: string;
    link_session_id?: string;
    link_token?: string;
    // PENDING_DISCONNECT specific
    reason?: string;  // "INSTITUTION_MIGRATION" or "INSTITUTION_TOKEN_EXPIRATION"
    // SYNC_UPDATES_AVAILABLE specific fields
    initial_update_complete?: boolean;      // First 30 days of transactions ready
    historical_update_complete?: boolean;   // Full history ready (up to 24 months)
}

/**
 * Result of looking up an item by plaid_item_id
 */
interface ItemLookup {
    item_id: number;
}

/**
 * Generate a unique webhook ID for idempotency
 */
function generateWebhookId(webhook: PlaidWebhook, timestamp: Date): string {
    const components = [
        webhook.webhook_type,
        webhook.webhook_code,
        webhook.item_id || 'no-item',
        webhook.account_id || '',  // Include account_id for USER_ACCOUNT_REVOKED
        webhook.link_session_id || '',
        timestamp.toISOString().substring(0, 16),
    ];
    
    const str = components.join('|');
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    
    return `wh_${Math.abs(hash).toString(16)}_${Date.now()}`;
}

/**
 * Log the webhook to the database
 */
async function logWebhook(
    context: Context,
    webhook: PlaidWebhook,
    webhookId: string
): Promise<{ isNew: boolean; logId?: number }> {
    const existingResult = await executeQuery<{ log_id: number }>(
        `SELECT log_id FROM webhook_log WHERE webhook_id = $1`,
        [webhookId]
    );

    if (existingResult.recordset.length > 0) {
        context.log.warn(`Duplicate webhook received: ${webhookId}`);
        return { isNew: false, logId: existingResult.recordset[0].log_id };
    }

    let internalItemId: number | null = null;
    if (webhook.item_id) {
        const itemResult = await executeQuery<ItemLookup>(
            `SELECT item_id FROM items WHERE plaid_item_id = $1`,
            [webhook.item_id]
        );
        if (itemResult.recordset.length > 0) {
            internalItemId = itemResult.recordset[0].item_id;
        }
    }

    const insertResult = await executeQuery<{ log_id: number }>(
        `INSERT INTO webhook_log (
            webhook_type, webhook_code, item_id, plaid_item_id, 
            payload, webhook_id, processed, created_at
        )
        VALUES (
            $1, $2, $3, $4,
            $5, $6, false, now()
        )
        RETURNING log_id`,
        [
            webhook.webhook_type,
            webhook.webhook_code,
            internalItemId,
            webhook.item_id || null,
            JSON.stringify(webhook),
            webhookId,
        ]
    );

    return { isNew: true, logId: insertResult.recordset[0].log_id };
}

/**
 * Update item status based on webhook
 * 
 * IMPORTANT: The ERROR webhook contains the specific error code (like ITEM_LOGIN_REQUIRED)
 * inside the `error.error_code` field, NOT in `webhook_code`.
 * 
 * Webhook structure for ERROR:
 * {
 *   webhook_type: "ITEM",
 *   webhook_code: "ERROR",           <-- This is always "ERROR"
 *   error: {
 *     error_code: "ITEM_LOGIN_REQUIRED"  <-- The specific error is HERE
 *   }
 * }
 */
async function updateItemStatus(
    context: Context,
    webhook: PlaidWebhook
): Promise<void> {
    if (!webhook.item_id) return;

    let newStatus: string | null = null;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;

    switch (webhook.webhook_code) {
        // ============================================================
        // ERROR webhook - Must check error.error_code for specifics!
        // This is how ITEM_LOGIN_REQUIRED actually arrives.
        // ============================================================
        case 'ERROR':
            if (webhook.error) {
                errorCode = webhook.error.error_code;
                errorMessage = webhook.error.error_message;

                // Check the ACTUAL error code inside the error object
                switch (webhook.error.error_code) {
                    case 'ITEM_LOGIN_REQUIRED':
                        newStatus = 'login_required';
                        context.log(`Item ${webhook.item_id} requires re-authentication (ITEM_LOGIN_REQUIRED)`);
                        break;
                    default:
                        newStatus = 'error';
                        context.log(`Item ${webhook.item_id} has error: ${webhook.error.error_code}`);
                }
            } else {
                newStatus = 'error';
            }
            break;

        // ============================================================
        // These webhooks come as standalone codes (not under ERROR)
        // ============================================================

        case 'PENDING_DISCONNECT':
            // US/CA: Item will be disconnected in 7 days
            newStatus = 'login_required';
            context.log(`Item ${webhook.item_id} pending disconnect. Reason: ${webhook.reason}`);
            break;

        case 'LOGIN_REPAIRED':
            // User fixed the item (possibly in another app)
            newStatus = 'active';
            errorCode = null;
            errorMessage = null;
            context.log(`Item ${webhook.item_id} login repaired`);
            break;

        case 'USER_PERMISSION_REVOKED':
            // User revoked ALL permissions for this Item
            newStatus = 'archived';
            context.log(`Item ${webhook.item_id} permissions revoked by user`);
            
            // Get internal item_id
            const itemLookup = await executeQuery<{ item_id: number }>(
                `SELECT item_id FROM items WHERE plaid_item_id = $1`,
                [webhook.item_id]
            );
            
            if (itemLookup.recordset.length > 0) {
                const internalItemId = itemLookup.recordset[0].item_id;
                
                // One meaning of "archived": also set the flag the app filters on,
                // so a connection the client revoked is hidden like a removed one.
                await executeQuery(
                    `UPDATE items SET is_archived = true, updated_at = now() WHERE item_id = $1`,
                    [internalItemId]
                );
                
                // Archive all accounts for this item
                await executeQuery(
                    `UPDATE accounts 
                     SET is_active = false, updated_at = now()
                     WHERE item_id = $1`,
                    [internalItemId]
                );
                
                // Archive transactions
                try {
                    await executeQuery(
                        `UPDATE transactions t
                         SET is_archived = true, archived_at = now(), archive_reason = 'item_archived'
                         FROM accounts a
                         WHERE t.account_id = a.account_id AND a.item_id = $1 AND t.is_archived = false`,
                        [internalItemId]
                    );
                    context.log(`Archived transactions for item ${internalItemId}`);
                } catch (txnError) {
                    context.log.warn(`Could not archive transactions: ${redact(txnError)}`);
                }
                
                // Archive liabilities
                try {
                    await archiveLiabilitiesForItem(internalItemId, 'item_archived');
                    context.log(`Archived liabilities for item ${internalItemId}`);
                } catch (liabError) {
                    context.log.warn(`Could not archive liabilities: ${redact(liabError)}`);
                }
                
                // Archive investments
                try {
                    await archiveInvestmentsForItem(internalItemId, 'item_archived');
                    context.log(`Archived investments for item ${internalItemId}`);
                } catch (invError) {
                    context.log.warn(`Could not archive investments: ${redact(invError)}`);
                }
            }
            break;

        case 'NEW_ACCOUNTS_AVAILABLE':
            // New accounts detected - CPA should send update mode link
            newStatus = 'needs_update';
            context.log(`Item ${webhook.item_id} has new accounts available`);
            break;

        case 'SYNC_UPDATES_AVAILABLE':
            // ============================================================
            // TRANSACTION SYNC STRATEGY
            // 
            // We ONLY sync when we have FULL transaction history:
            // - For NEW items (no cursor): Wait for historical_update_complete = true
            // - For EXISTING items (have cursor): Sync any incremental updates
            //
            // This follows Plaid's recommended approach and avoids the "optional"
            // early sync pattern that only gets 30 days of data.
            // ============================================================
            {
                const plaidItemId = webhook.item_id;
                
                // Check if this is an established item (has cursor from previous sync)
                const cursorCheck = await executeQuery<{ transactions_cursor: string | null }>(
                    `SELECT transactions_cursor FROM items 
                     WHERE plaid_item_id = $1 AND is_archived = false`,
                    [plaidItemId]
                );
                
                const hasExistingCursor = cursorCheck.recordset.length > 0 && 
                                          cursorCheck.recordset[0].transactions_cursor !== null;
                
                if (hasExistingCursor) {
                    // EXISTING ITEM with cursor: Always flag incremental updates for sync
                    context.log(`Item ${plaidItemId} has incremental updates available - flagging for sync`);
                    await executeQuery(
                        `UPDATE items 
                         SET has_sync_updates = true, updated_at = now()
                         WHERE plaid_item_id = $1`,
                        [plaidItemId]
                    );
                } else if (webhook.historical_update_complete === true) {
                    // NEW ITEM with FULL history ready: Flag for initial sync
                    context.log(`Item ${plaidItemId} has FULL transaction history available - flagging for initial sync`);
                    await executeQuery(
                        `UPDATE items 
                         SET has_sync_updates = true, updated_at = now()
                         WHERE plaid_item_id = $1`,
                        [plaidItemId]
                    );
                } else {
                    // NEW ITEM without full history: Wait for historical_update_complete
                    const status = webhook.initial_update_complete 
                        ? 'initial 30 days ready, waiting for full history' 
                        : 'transaction data still loading';
                    context.log(`Item ${plaidItemId}: ${status} - NOT flagging for sync yet`);
                    // Don't set has_sync_updates - CPA will see it when historical_update_complete fires
                }
            }
            return; // Don't update status
    }

    if (newStatus) {
        await executeQuery(
            `UPDATE items 
             SET status = $1,
                 last_error_code = $2,
                 last_error_message = $3,
                 last_error_timestamp = CASE WHEN $2::varchar IS NOT NULL THEN now() ELSE last_error_timestamp END,
                 updated_at = now()
             WHERE plaid_item_id = $4`,
            [newStatus, errorCode, errorMessage, webhook.item_id]
        );
        context.log(`Updated item ${webhook.item_id} status to: ${newStatus}`);
    }
}

/**
 * Handle LIABILITIES webhook - sync immediately on DEFAULT_UPDATE
 */
async function handleLiabilitiesWebhook(
    context: Context,
    webhook: PlaidWebhook,
    plaidClient: PlaidApi
): Promise<void> {
    const plaidItemId = webhook.item_id;
    
    if (!plaidItemId) {
        context.log.warn('LIABILITIES webhook missing item_id');
        return;
    }
    
    context.log(`Liabilities webhook: ${webhook.webhook_code} for item ${plaidItemId}`);
    
    // Get internal item_id and access_token
    const itemResult = await executeQuery<{ item_id: number; access_token: Buffer; access_token_key_id: number }>(
        `SELECT item_id, access_token, access_token_key_id 
         FROM items WHERE plaid_item_id = $1 AND is_archived = false`,
        [plaidItemId]
    );
    
    if (itemResult.recordset.length === 0) {
        context.log.warn(`No item found for plaid_item_id: ${plaidItemId}`);
        return;
    }
    
    const item = itemResult.recordset[0];
    
    switch (webhook.webhook_code) {
        case 'DEFAULT_UPDATE':
            // Liabilities data has been updated - sync immediately
            context.log(`Liabilities updated for item ${item.item_id}, syncing...`);
            
            // Decrypt access token
            const accessToken = await decrypt(item.access_token, item.access_token_key_id);
            
            // Sync liabilities
            const result = await syncLiabilitiesForItem(
                plaidClient,
                item.item_id,
                accessToken,
                context
            );
            
            if (result.success) {
                context.log(`Liabilities sync complete: credit=${result.credit.added}+${result.credit.updated}, student=${result.student.added}+${result.student.updated}, mortgage=${result.mortgage.added}+${result.mortgage.updated}`);
            } else {
                context.log.error(`Liabilities sync failed: ${result.error}`);
            }
            break;
            
        default:
            context.log(`Unhandled liabilities webhook code: ${webhook.webhook_code}`);
    }
}

/**
 * Handle HOLDINGS webhook - sync holdings automatically on DEFAULT_UPDATE
 */
async function handleHoldingsWebhook(
    context: Context,
    webhook: PlaidWebhook,
    plaidClient: PlaidApi
): Promise<void> {
    const plaidItemId = webhook.item_id;
    
    if (!plaidItemId) {
        context.log.warn('HOLDINGS webhook missing item_id');
        return;
    }
    
    context.log(`Holdings webhook: ${webhook.webhook_code} for item ${plaidItemId}`);
    
    // Get internal item_id and access_token
    const itemResult = await executeQuery<{ item_id: number; access_token: Buffer; access_token_key_id: number }>(
        `SELECT item_id, access_token, access_token_key_id 
         FROM items WHERE plaid_item_id = $1 AND is_archived = false`,
        [plaidItemId]
    );
    
    if (itemResult.recordset.length === 0) {
        context.log.warn(`No item found for plaid_item_id: ${plaidItemId}`);
        return;
    }
    
    const item = itemResult.recordset[0];
    
    switch (webhook.webhook_code) {
        case 'DEFAULT_UPDATE':
            // Holdings data has been updated - sync immediately (automatic)
            context.log(`Holdings updated for item ${item.item_id}, syncing...`);
            
            // Decrypt access token
            const accessToken = await decrypt(item.access_token, item.access_token_key_id);
            
            // Sync holdings (includes securities)
            const result = await syncHoldingsOnly(
                plaidClient,
                item.item_id,
                accessToken,
                context
            );
            
            if (result.success) {
                context.log(
                    `Holdings sync complete: ` +
                    `securities=${result.securities.added}+${result.securities.updated}, ` +
                    `holdings=${result.holdings.added}+${result.holdings.updated}+${result.holdings.removed}`
                );
            } else {
                context.log.error(`Holdings sync failed: ${result.error}`);
            }
            break;
            
        default:
            context.log(`Unhandled holdings webhook code: ${webhook.webhook_code}`);
    }
}

/**
 * Handle INVESTMENTS_TRANSACTIONS webhook - sync investment transactions automatically
 */
async function handleInvestmentTransactionsWebhook(
    context: Context,
    webhook: PlaidWebhook,
    plaidClient: PlaidApi
): Promise<void> {
    const plaidItemId = webhook.item_id;
    
    if (!plaidItemId) {
        context.log.warn('INVESTMENTS_TRANSACTIONS webhook missing item_id');
        return;
    }
    
    context.log(`Investment transactions webhook: ${webhook.webhook_code} for item ${plaidItemId}`);
    
    // Get internal item_id and access_token
    const itemResult = await executeQuery<{ item_id: number; access_token: Buffer; access_token_key_id: number }>(
        `SELECT item_id, access_token, access_token_key_id 
         FROM items WHERE plaid_item_id = $1 AND is_archived = false`,
        [plaidItemId]
    );
    
    if (itemResult.recordset.length === 0) {
        context.log.warn(`No item found for plaid_item_id: ${plaidItemId}`);
        return;
    }
    
    const item = itemResult.recordset[0];
    
    switch (webhook.webhook_code) {
        case 'DEFAULT_UPDATE':
        case 'HISTORICAL_UPDATE':
            // Investment transactions are available - sync immediately (automatic)
            context.log(`Investment transactions ${webhook.webhook_code} for item ${item.item_id}, syncing...`);
            
            // Decrypt access token
            const accessToken = await decrypt(item.access_token, item.access_token_key_id);
            
            // Sync all investments (holdings + transactions)
            const result = await syncInvestmentsForItem(
                plaidClient,
                item.item_id,
                accessToken,
                context
            );
            
            if (result.success) {
                context.log(
                    `Investments sync complete: ` +
                    `holdings=${result.holdings.added}+${result.holdings.updated}, ` +
                    `transactions=${result.transactions.added}+${result.transactions.updated}`
                );
            } else {
                context.log.error(`Investments sync failed: ${result.error}`);
            }
            break;
            
        default:
            context.log(`Unhandled investment transactions webhook code: ${webhook.webhook_code}`);
    }
}

/**
 * Handle USER_ACCOUNT_REVOKED webhook
 * This is for when a user revokes access to a SINGLE account, not the whole item
 */
async function handleAccountRevoked(
    context: Context,
    webhook: PlaidWebhook
): Promise<void> {
    if (!webhook.account_id) {
        context.log.warn('USER_ACCOUNT_REVOKED webhook missing account_id');
        return;
    }

    context.log(`Account ${webhook.account_id} permissions revoked by user`);

    // Get account_id before marking inactive
    const accountResult = await executeQuery<{ account_id: number }>(
        `SELECT account_id FROM accounts WHERE plaid_account_id = $1`,
        [webhook.account_id]
    );

    // Mark the specific account as inactive
    await executeQuery(
        `UPDATE accounts 
         SET is_active = false, updated_at = now()
         WHERE plaid_account_id = $1`,
        [webhook.account_id]
    );

    context.log(`Marked account ${webhook.account_id} as inactive`);
    
    // Archive liabilities for this account
    if (accountResult.recordset.length > 0) {
        const accountId = accountResult.recordset[0].account_id;
        try {
            await archiveLiabilitiesForAccounts([accountId], 'account_revoked');
            context.log(`Archived liabilities for account ${accountId}`);
        } catch (err) {
            context.log.warn(`Could not archive liabilities for account: ${redact(err)}`);
        }
        
        // Archive investments for this account
        try {
            await archiveInvestmentsForAccounts([accountId], 'account_revoked');
            context.log(`Archived investments for account ${accountId}`);
        } catch (err) {
            context.log.warn(`Could not archive investments for account: ${redact(err)}`);
        }
    }
}

/**
 * Process a SINGLE public token → create/update item + accounts
 * 
 * This is extracted from handleSessionFinished so it can be called
 * in a loop for multi-item sessions.
 * 
 * Contains ALL the original logic:
 * - Duplicate prevention (same plaid_item_id OR same client+institution)
 * - Archived item validation
 * - Institution mismatch validation
 * - Remove old Plaid item on duplicate
 * - OAuth institution detection
 * - Account upsert with inactive marking
 * 
 * @param context - Azure context for logging
 * @param publicToken - The public token to exchange
 * @param clientId - The client ID from link_token lookup
 * @param tokenIndex - Index in the array (for logging, 0-based)
 * @param totalTokens - Total tokens being processed (for logging)
 * @returns Object with item_id, plaid_item_id, institutionName, isDuplicate
 */
async function processSinglePublicToken(
    context: Context,
    publicToken: string,
    clientId: number,
    tokenIndex: number,
    totalTokens: number
): Promise<{ itemId: number; plaidItemId: string; institutionName: string | null; isDuplicate: boolean; isOAuth: boolean }> {
    // Log prefix for multi-item sessions
    const logPrefix = totalTokens > 1 ? `[Token ${tokenIndex + 1}/${totalTokens}] ` : '';
    
    // Step 1: Exchange public_token → access_token
    context.log(`${logPrefix}Exchanging public_token for access_token...`);
    const exchangeResult = await exchangePublicToken(publicToken);
    const accessToken = exchangeResult.access_token;
    const plaidItemId = exchangeResult.item_id;
    context.log(`${logPrefix}Got access_token and item_id: ${plaidItemId}`);

    // Step 2: Get item details (institution name, etc.)
    context.log(`${logPrefix}Fetching item details...`);
    const itemDetails = await getItem(accessToken);
    const institutionId = itemDetails.item.institution_id || null;
    // Note: institution_name is on the item object but TypeScript types are incomplete
    const institutionName = (itemDetails.item as any).institution_name as string | null || null;
    context.log(`${logPrefix}Institution: ${institutionName} (${institutionId})`);

    // Determine if this is an OAuth institution
    const isOAuth = isOAuthInstitution(institutionId);
    if (isOAuth) {
        context.log(`${logPrefix}Institution ${institutionId} uses OAuth flow`);
    }

    // Step 3: Encrypt access_token
    context.log(`${logPrefix}Encrypting access_token...`);
    const { encryptedBuffer, keyId } = await encrypt(accessToken);

    // Step 4: Check for existing item - DUPLICATE PREVENTION
    // 
    // Per Plaid docs (https://plaid.com/docs/link/duplicate-items/):
    // "A duplicate Item will be created if the end user logs into the same 
    // institution using the same credentials again using Plaid Link"
    //
    // Detection methods (in order of priority):
    // A. Same plaid_item_id = UPDATE MODE (user re-authenticated existing Item)
    // B. Same client + institution_id (active) = DUPLICATE (user linked same bank again)
    // C. Same client + institution_id (archived) = NEW ITEM (don't restore archived)
    // D. Neither = NEW ITEM
    //
    // Note: Plaid docs also suggest comparing account mask/name, but institution_id
    // is sufficient for our use case since we want to prevent ANY duplicate at same bank.
    // This is more conservative but prevents all billing duplicates.
    //
    // Special handling for Chase/PNC/NFCU/Schwab:
    // Per Plaid docs, at these institutions, creating a duplicate Item may invalidate
    // the old Item. We handle this by updating the existing item with the new credentials.
    
    const existingItemByPlaidId = await executeQuery<{ 
        item_id: number; 
        status: string; 
        institution_id: string | null;
    }>(
        `SELECT item_id, status, institution_id FROM items WHERE plaid_item_id = $1`,
        [plaidItemId]
    );

    // Check for same client + institution (active items - duplicate prevention).
    // A bank removed in the app (is_archived = true) or revoked by the client does not count.
    // The status check can go once old rows are backfilled (database/schema/one-off-backfill-archived-items.sql).
    const existingActiveItemByInstitution = await executeQuery<{ item_id: number; plaid_item_id: string }>(
        `SELECT item_id, plaid_item_id FROM items 
         WHERE client_id = $1
           AND institution_id = $2
           AND is_archived = false
           AND status != 'archived'
           AND plaid_item_id != $3`,
        [clientId, institutionId, plaidItemId]
    );

    let itemId: number;
    let isDuplicate = false;

    if (existingItemByPlaidId.recordset.length > 0) {
        // Case A: Same plaid_item_id - this is UPDATE MODE
        // User went through Link to re-authenticate or update accounts
        const existingItem = existingItemByPlaidId.recordset[0];
        
        // Log if we're unarchiving an item
        if (existingItem.status === 'archived') {
            context.log(`${logPrefix}Unarchiving previously archived item ${existingItem.item_id}`);
        }
        
        // VALIDATION: Reject if institution changed during update mode
        // This shouldn't happen but indicates something is wrong
        if (existingItem.institution_id && institutionId && existingItem.institution_id !== institutionId) {
            context.log.error(`${logPrefix}REJECTED: Institution mismatch during update mode`);
            context.log.error(`${logPrefix}Expected institution: ${existingItem.institution_id}, Got: ${institutionId}`);
            context.log.error(`${logPrefix}This indicates a potential security issue or data corruption`);
            throw new Error(`Institution mismatch during update mode. Expected ${existingItem.institution_id}, got ${institutionId}. Please investigate.`);
        }
        
        itemId = existingItem.item_id;
        context.log(`${logPrefix}Update mode: Updating existing item ${itemId}`);
        
        await executeQuery(
            `UPDATE items 
             SET access_token = $1,
                 access_token_key_id = $2,
                 status = 'active',
                 is_archived = false,
                 is_oauth = $3,
                 transactions_cursor = NULL,
                 transactions_cursor_last_updated = NULL,
                 last_error_code = NULL,
                 last_error_message = NULL,
                 last_error_timestamp = NULL,
                 updated_at = now()
             WHERE item_id = $4`,
            [encryptedBuffer, keyId, Boolean(isOAuth), itemId]
        );
        context.log(`${logPrefix}Updated item ${itemId} - cleared errors, set status to active, unarchived, cleared cursor`);
        
    } else if (existingActiveItemByInstitution.recordset.length > 0) {
        // Case B: DUPLICATE PREVENTION
        // Same client already has an active item at this institution
        // This can happen if user goes through Link again for the same bank
        // 
        // Per Plaid docs: We should NOT create a new item, but update the existing one
        // The old plaid_item_id may become invalid, so we update to the new one
        //
        // For Chase/PNC/NFCU/Schwab: The old Item is automatically invalidated
        // For other institutions: We should call /item/remove on the old Item
        
        const existingItem = existingActiveItemByInstitution.recordset[0];
        itemId = existingItem.item_id;
        isDuplicate = true;
        
        context.log(`${logPrefix}DUPLICATE PREVENTION: Client ${clientId} already has item ${itemId} at ${institutionName}`);
        context.log(`${logPrefix}Old plaid_item_id: ${existingItem.plaid_item_id}, New: ${plaidItemId}`);
        
        // Try to remove the OLD item from Plaid (best effort - may already be invalid)
        // This prevents "ghost" items on Plaid's side
        try {
            const oldItemResult = await executeQuery<{ access_token: Buffer; access_token_key_id: number }>(
                `SELECT access_token, access_token_key_id FROM items WHERE item_id = $1`,
                [itemId]
            );
            
            if (oldItemResult.recordset.length > 0) {
                const oldAccessToken = await decrypt(
                    oldItemResult.recordset[0].access_token,
                    oldItemResult.recordset[0].access_token_key_id
                );
                
                const plaidClient = getPlaidClient();
                await plaidClient.itemRemove({ access_token: oldAccessToken });
                context.log(`${logPrefix}Removed old Plaid item: ${existingItem.plaid_item_id}`);
            }
        } catch (removeErr) {
            // Expected to fail if item already invalid (e.g., Chase/PNC auto-invalidation)
            context.log.warn(`${logPrefix}Could not remove old Plaid item (may already be invalid): ${redact(removeErr)}`);
        }
        
        // Update the existing item with the new plaid_item_id and access_token
        // The old access_token is now invalid per Plaid docs for Chase/PNC/etc
        // Also clear the transactions_cursor since it belongs to the old access_token
        await executeQuery(
            `UPDATE items 
             SET plaid_item_id = $1,
                 access_token = $2,
                 access_token_key_id = $3,
                 status = 'active',
                 is_archived = false,
                 is_oauth = $4,
                 transactions_cursor = NULL,
                 transactions_cursor_last_updated = NULL,
                 has_sync_updates = false,
                 last_error_code = NULL,
                 last_error_message = NULL,
                 last_error_timestamp = NULL,
                 updated_at = now()
             WHERE item_id = $5`,
            [plaidItemId, encryptedBuffer, keyId, Boolean(isOAuth), itemId]
        );
        context.log(`${logPrefix}Updated existing item ${itemId} with new plaid_item_id (duplicate prevention, unarchived, cursor cleared)`);
        
    } else {
        // Case C & D: New item - INSERT
        // Note: We no longer restore archived items - they stay archived
        // This gives a clean separation between old and new connections
        context.log(`${logPrefix}Inserting new item...`);
        const insertResult = await executeQuery<{ item_id: number }>(
            `INSERT INTO items (
                client_id, plaid_item_id, access_token, access_token_key_id,
                institution_id, institution_name, status, is_oauth
            )
            VALUES (
                $1, $2, $3, $4,
                $5, $6, 'active', $7
            )
            RETURNING item_id`,
            [clientId, plaidItemId, encryptedBuffer, keyId, institutionId, institutionName, Boolean(isOAuth)]
        );
        itemId = insertResult.recordset[0].item_id;
        context.log(`${logPrefix}Created new item: ${itemId}${isOAuth ? ' (OAuth)' : ''}`);
    }

    // Step 5: Fetch and save accounts
    // 
    // ACCOUNT HANDLING LOGIC:
    // - If plaid_account_id exists → update that account (same Plaid session/update mode)
    // - Otherwise → create NEW account
    // - Mark any accounts for this item NOT in Plaid response as inactive
    // 
    // This means:
    // - Deselected accounts stay inactive with their history preserved
    // - Re-selected accounts become NEW records (fresh start)
    // - Old inactive accounts are never overwritten
    
    context.log(`${logPrefix}Fetching accounts from Plaid...`);
    const accountsResult = await getAccounts(accessToken);
    
    // Track which plaid_account_ids we've processed (for Step 6)
    const processedPlaidAccountIds: string[] = [];
    
    for (const account of accountsResult.accounts) {
        const mask = account.mask || null;
        
        // Check if this exact plaid_account_id already exists
        const existingAccount = await executeQuery<{ account_id: number }>(
            `SELECT account_id FROM accounts WHERE plaid_account_id = $1`,
            [account.account_id]
        );

        if (existingAccount.recordset.length > 0) {
            // Exact plaid_account_id match - update existing account
            const accountId = existingAccount.recordset[0].account_id;
            
            await executeQuery(
                `UPDATE accounts 
                 SET account_name = $1,
                     official_name = $2,
                     current_balance = $3,
                     available_balance = $4,
                     credit_limit = $5,
                     mask = $6,
                     is_active = true,
                     last_updated_datetime = now(),
                     updated_at = now()
                 WHERE account_id = $7`,
                [
                    account.name,
                    account.official_name,
                    account.balances.current,
                    account.balances.available,
                    account.balances.limit,
                    mask,
                    accountId,
                ]
            );
            context.log(`${logPrefix}Updated existing account ${account.account_id}`);
            
        } else {
            // No match - create new account
            // This happens for:
            // - Brand new accounts
            // - Re-selected accounts that were previously deselected (new plaid_account_id)
            await executeQuery(
                `INSERT INTO accounts (
                    item_id, plaid_account_id, account_name, official_name,
                    account_type, account_subtype, mask,
                    current_balance, available_balance, credit_limit,
                    is_active, last_updated_datetime
                )
                VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7,
                    $8, $9, $10,
                    true, now()
                )`,
                [
                    itemId,
                    account.account_id,
                    account.name,
                    account.official_name,
                    account.type,
                    account.subtype,
                    mask,
                    account.balances.current,
                    account.balances.available,
                    account.balances.limit,
                ]
            );
            context.log(`${logPrefix}Created new account ${account.account_id}`);
        }
        
        processedPlaidAccountIds.push(account.account_id);
    }

    // Step 6: Mark accounts NOT in Plaid response as inactive
    // These are accounts the user deselected or that no longer exist at the bank
    if (processedPlaidAccountIds.length > 0) {
        const params = [itemId, processedPlaidAccountIds];
        
        // First, get the account_ids that will be deselected (for transaction/liability archiving)
        const deselectedAccounts = await executeQuery<{ account_id: number }>(
            `SELECT account_id FROM accounts 
             WHERE item_id = $1
               AND plaid_account_id <> ALL($2::text[])
               AND is_active = true`,
            params
        );
        const deselectedAccountIds = deselectedAccounts.recordset.map(a => a.account_id);
        
        // Mark accounts as inactive
        await executeQuery(
            `UPDATE accounts 
             SET is_active = false, updated_at = now()
             WHERE item_id = $1
               AND plaid_account_id <> ALL($2::text[])
               AND is_active = true`,
            params
        );
        context.log(`${logPrefix}Marked deselected accounts as inactive for item ${itemId}`);
        
        // Archive transactions for deselected accounts
        if (deselectedAccountIds.length > 0) {
            try {
                await executeQuery(
                    `UPDATE transactions 
                     SET is_archived = true,
                         archived_at = now(),
                         archive_reason = 'account_deselected',
                         updated_at = now()
                     WHERE account_id = ANY($1::integer[])
                       AND is_archived = false`,
                    [deselectedAccountIds]
                );
                context.log(`${logPrefix}Archived transactions for ${deselectedAccountIds.length} deselected accounts`);
            } catch (txError) {
                context.log.warn(`${logPrefix}Could not archive transactions for deselected accounts`);
            }
            
            // Archive liabilities for deselected accounts
            try {
                await archiveLiabilitiesForAccounts(deselectedAccountIds, 'account_deselected');
                context.log(`${logPrefix}Archived liabilities for ${deselectedAccountIds.length} deselected accounts`);
            } catch (liabError) {
                context.log.warn(`${logPrefix}Could not archive liabilities for deselected accounts`);
            }
            
            // Archive investments for deselected accounts
            try {
                await archiveInvestmentsForAccounts(deselectedAccountIds, 'account_deselected');
                context.log(`${logPrefix}Archived investments for ${deselectedAccountIds.length} deselected accounts`);
            } catch (invError) {
                context.log.warn(`${logPrefix}Could not archive investments for deselected accounts`);
            }
        }
    }

    // Step 7: Perform initial transaction sync
    // Note: Plaid may not have transaction data ready immediately after Link completes.
    // If we get 0 transactions, set has_sync_updates=1 so CPA can retry when ready.
    try {
        context.log(`${logPrefix}Performing initial transaction sync for item ${itemId}...`);
        const syncResult = await syncTransactionsForItem(context, itemId);
        
        if (syncResult.success) {
            context.log(
                `${logPrefix}Initial sync complete: ` +
                `${syncResult.added} added, ${syncResult.modified} modified, ${syncResult.removed} removed`
            );
            
            // If we got 0 transactions, Plaid might not have data ready yet
            // Set has_sync_updates=1 so CPA can try again when SYNC_UPDATES_AVAILABLE fires
            if (syncResult.added === 0 && syncResult.modified === 0 && syncResult.isInitialSync) {
                context.log(`${logPrefix}Initial sync returned 0 transactions - Plaid may still be processing. Setting has_sync_updates=1`);
                await executeQuery(
                    `UPDATE items SET has_sync_updates = true, updated_at = now() WHERE item_id = $1`,
                    [itemId]
                );
            }
        } else {
            context.log.warn(`${logPrefix}Initial sync returned error: ${syncResult.error}`);
            // Set flag so CPA can retry
            await executeQuery(
                `UPDATE items SET has_sync_updates = true, updated_at = now() WHERE item_id = $1`,
                [itemId]
            );
        }
    } catch (syncErr) {
        context.log.warn(`${logPrefix}Could not perform initial transaction sync (non-fatal): ${redact(syncErr)}`);
        // Set flag so CPA can retry
        await executeQuery(
            `UPDATE items SET has_sync_updates = true, updated_at = now() WHERE item_id = $1`,
            [itemId]
        );
    }

    // Step 8: Perform initial liabilities sync
    try {
        context.log(`${logPrefix}Performing initial liabilities sync for item ${itemId}...`);
        const plaidClient = getPlaidClient();
        const liabilitiesResult = await syncLiabilitiesForItem(plaidClient, itemId, accessToken, context);
        
        if (liabilitiesResult.success) {
            context.log(
                `${logPrefix}Initial liabilities sync complete: ` +
                `credit=${liabilitiesResult.credit.added}, student=${liabilitiesResult.student.added}, mortgage=${liabilitiesResult.mortgage.added}`
            );
        } else {
            // Liabilities might not be available for all institutions - this is normal
            context.log.warn(`${logPrefix}Liabilities sync: ${liabilitiesResult.error}`);
        }
    } catch (liabErr) {
        // Non-fatal - liabilities product might not be enabled or supported
        context.log.warn(`${logPrefix}Could not perform initial liabilities sync (non-fatal): ${redact(liabErr)}`);
    }

    // Step 9: Perform initial investments sync (holdings + investment transactions)
    try {
        context.log(`${logPrefix}Performing initial investments sync for item ${itemId}...`);
        const plaidClient = getPlaidClient();
        const investmentsResult = await syncInvestmentsForItem(plaidClient, itemId, accessToken, context);
        
        if (investmentsResult.success) {
            context.log(
                `${logPrefix}Initial investments sync complete: ` +
                `securities=${investmentsResult.securities.added} added/${investmentsResult.securities.updated} updated, ` +
                `holdings=${investmentsResult.holdings.added} added/${investmentsResult.holdings.updated} updated, ` +
                `transactions=${investmentsResult.transactions.added} added`
            );
        } else {
            // Investments might not be available for all institutions - this is normal
            context.log.warn(`${logPrefix}Investments sync: ${investmentsResult.error}`);
        }
    } catch (invErr) {
        // Non-fatal - investments product might not be enabled or supported
        context.log.warn(`${logPrefix}Could not perform initial investments sync (non-fatal): ${redact(invErr)}`);
    }

    return { itemId, plaidItemId, institutionName, isDuplicate, isOAuth };
}

/**
 * Handle SESSION_FINISHED webhook - the main flow!
 * 
 * This fires when a client completes the Plaid Link flow (initial or update mode).
 * 
 * MULTI-ITEM SUPPORT:
 * - For single-item sessions: public_token is a string
 * - For multi-item sessions: public_tokens is an ARRAY
 * 
 * This handler processes ALL tokens in the array, creating multiple items.
 * 
 * Key logic (preserved from original):
 * 1. Session tracking (link_sessions table, attempt_count)
 * 2. Non-success status handling with detailed logging
 * 3. Duplicate prevention
 * 4. Account upsert with inactive marking
 */
async function handleSessionFinished(
    context: Context,
    webhook: PlaidWebhook
): Promise<void> {
    context.log('SESSION_FINISHED webhook received');
    
    // Validate link_token exists
    if (!webhook.link_token) {
        context.log.warn('SESSION_FINISHED webhook missing link_token');
        return;
    }

    // Look up client_id from link_token
    // Note: link_token (the string) IS the primary key, not a separate link_token_id
    const linkLookup = await executeQuery<{ link_token: string; client_id: number; status: string }>(
        `SELECT link_token, client_id, status 
         FROM link_tokens 
         WHERE link_token = $1`,
        [webhook.link_token]
    );

    if (linkLookup.recordset.length === 0) {
        context.log.error(`Link token not found: ${webhook.link_token}`);
        throw new Error('Link token not found in database');
    }

    const linkRecord = linkLookup.recordset[0];
    const linkToken = linkRecord.link_token;  // The PK
    const clientId = linkRecord.client_id;
    
    // Record the session attempt
    // Note: webhook.status should be 'SUCCESS' for successful completions per Plaid docs
    // But we also check for public_token presence as a fallback
    const sessionStatus = webhook.status || (webhook.public_token || webhook.public_tokens?.[0] ? 'SUCCESS' : 'UNKNOWN');
    const errorCode = webhook.error?.error_code || null;
    const errorMessage = webhook.error?.error_message || null;
    const errorType = webhook.error?.error_type || null;

    // Insert into link_sessions for history tracking
    try {
        await executeQuery(
            `INSERT INTO link_sessions (
                link_token, link_session_id, status, 
                error_code, error_message, error_type
            )
            VALUES (
                $1, $2, $3,
                $4, $5, $6
            )`,
            [linkToken, webhook.link_session_id || null, sessionStatus, errorCode, errorMessage, errorType]
        );
    } catch (sessionErr) {
        // Table might not exist yet - log but continue
        context.log.warn(`Could not insert link_session (table may not exist): ${redact(sessionErr)}`);
    }

    // Update link_tokens with session info
    try {
        await executeQuery(
            `UPDATE link_tokens 
             SET last_session_status = $1,
                 last_session_error_code = $2,
                 last_session_error_message = $3,
                 attempt_count = COALESCE(attempt_count, 0) + 1,
                 link_session_id = $4
             WHERE link_token = $5`,
            [sessionStatus, errorCode, errorMessage, webhook.link_session_id || null, linkToken]
        );
    } catch (updateErr) {
        // Columns might not exist yet - log but continue
        context.log.warn(`Could not update link_token session info: ${redact(updateErr)}`);
    }

    // Handle non-success statuses
    // Note: Plaid sends "success" (lowercase), so we normalize to lowercase for comparison
    if (sessionStatus?.toLowerCase() !== 'success') {
        context.log(`Link session ended with status: ${sessionStatus}`);
        
        // Log details for CPA visibility
        if (errorCode) {
            context.log(`Error code: ${redact(errorCode)}`);
            context.log(`Error message: ${redact(errorMessage)}`);
        }

        // Determine what happened and log appropriately
        switch (sessionStatus) {
            case 'EXITED':
                context.log(`Client exited Link without completing for client ${clientId}`);
                break;
            case 'REQUIRES_CREDENTIALS':
                context.log(`Client didn't provide credentials for client ${clientId}`);
                break;
            case 'REQUIRES_QUESTIONS':
                context.log(`Client didn't answer security questions for client ${clientId}`);
                break;
            case 'REQUIRES_SELECTIONS':
                context.log(`Client didn't select accounts for client ${clientId}`);
                break;
            case 'INSTITUTION_NOT_FOUND':
                context.log(`Institution not found for client ${clientId}`);
                break;
            case 'INSTITUTION_NOT_SUPPORTED':
                context.log(`Institution not supported for client ${clientId}`);
                break;
            default:
                context.log(`Unknown status: ${sessionStatus} for client ${clientId}`);
        }

        // Don't process further - no public_token to exchange
        return;
    }

    // SUCCESS flow continues below...
    context.log('Processing successful Link completion');

    // ============================================================
    // MULTI-ITEM SUPPORT: Get ALL public tokens
    // ============================================================
    // Per Plaid docs, multi-item sessions return public_tokens[] array
    // Single-item sessions may use public_token (string) for backwards compat
    // We handle both cases here
    // ============================================================
    
    let publicTokens: string[] = [];
    
    if (webhook.public_tokens && webhook.public_tokens.length > 0) {
        // Multi-item: array of tokens
        publicTokens = webhook.public_tokens;
        context.log(`MULTI-ITEM SESSION: Received ${publicTokens.length} public tokens`);
    } else if (webhook.public_token) {
        // Single-item: single token (backwards compatibility)
        publicTokens = [webhook.public_token];
        context.log(`SINGLE-ITEM SESSION: Received 1 public token`);
    } else {
        context.log.warn('SESSION_FINISHED SUCCESS but missing public_token(s)');
        return;
    }

    // Check if already processed
    if (linkRecord.status === 'used') {
        context.log.warn(`Link token already used: ${webhook.link_token}`);
        return;
    }

    context.log(`Found client_id: ${clientId} for link_token`);

    // ============================================================
    // PROCESS ALL TOKENS (the key multi-item logic!)
    // ============================================================
    
    const results: Array<{
        itemId: number;
        plaidItemId: string;
        institutionName: string | null;
        isDuplicate: boolean;
        isOAuth: boolean;
        success: boolean;
        error?: string;
    }> = [];

    for (let i = 0; i < publicTokens.length; i++) {
        const publicToken = publicTokens[i];
        
        try {
            if (publicTokens.length > 1) {
                context.log(`\n--- Processing token ${i + 1} of ${publicTokens.length} ---`);
            }
            
            const result = await processSinglePublicToken(
                context,
                publicToken,
                clientId,
                i,
                publicTokens.length
            );
            
            results.push({
                ...result,
                success: true,
            });
            
        } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            context.log.error(`Error processing token ${i + 1}: ${redact(errorMsg)}`);
            
            results.push({
                itemId: 0,
                plaidItemId: '',
                institutionName: null,
                isDuplicate: false,
                isOAuth: false,
                success: false,
                error: errorMsg,
            });
            
            // Continue processing other tokens even if one fails
        }
    }

    // Step 7: Mark link_token as used
    await executeQuery(
        `UPDATE link_tokens 
         SET status = 'used', used_at = now()
         WHERE link_token = $1`,
        [webhook.link_token]
    );

    // Log summary
    const successCount = results.filter(r => r.success).length;
    const failCount = results.filter(r => !r.success).length;
    
    if (publicTokens.length > 1) {
        context.log(`\n========================================`);
        context.log(`MULTI-ITEM SESSION COMPLETE: ${successCount} succeeded, ${failCount} failed`);
        context.log(`========================================`);
        
        for (const result of results) {
            if (result.success) {
                context.log(`✓ Item ${result.itemId}: ${result.institutionName || 'Unknown'} (${result.plaidItemId})${result.isDuplicate ? ' [duplicate prevented]' : ''}${result.isOAuth ? ' (OAuth)' : ''}`);
            } else {
                context.log(`✗ Failed: ${result.error}`);
            }
        }
    } else if (results.length > 0 && results[0].success) {
        // Single item - use original log format
        const result = results[0];
        context.log(`SESSION_FINISHED processing complete for client ${clientId}, item ${result.itemId}${result.isDuplicate ? ' (duplicate prevented)' : ''}${result.isOAuth ? ' (OAuth)' : ''}`);
    }
}

/**
 * Mark webhook as processed
 */
async function markWebhookProcessed(
    logId: number,
    errorMessage?: string
): Promise<void> {
    await executeQuery(
        `UPDATE webhook_log 
         SET processed = true,
             processed_at = now(),
             error_message = $1
         WHERE log_id = $2`,
        [errorMessage || null, logId]
    );
}

/**
 * Main webhook handler function
 */
const httpTrigger: AzureFunction = async function (
    context: Context,
    req: HttpRequest
): Promise<void> {
    const corsHeaders = {
        ...allowOriginHeader(),
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Plaid-Verification',
    };

    if (req.method === 'OPTIONS') {
        context.res = { status: 200, headers: corsHeaders };
        return;
    }

    if (req.method !== 'POST') {
        context.res = {
            status: 405,
            body: { error: 'Method not allowed' },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
        return;
    }

    context.log('Plaid webhook received');

    try {
        await verifyPlaidWebhook(
            req.headers['plaid-verification'],
            req.rawBody || '',
            getPlaidClient()
        );
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        context.log.error(`Webhook verification failed: ${message}`);
        context.res = {
            status: 401,
            body: { error: 'Webhook verification failed' },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };
        return;
    }

    try {
        const webhook = req.body as PlaidWebhook;

        if (!webhook.webhook_type || !webhook.webhook_code) {
            context.res = {
                status: 400,
                body: { error: 'Missing webhook_type or webhook_code' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        context.log(`Webhook: ${webhook.webhook_type} / ${webhook.webhook_code}`);
        
        // Log additional details for debugging
        if (webhook.error) {
            context.log(`Error details: ${webhook.error.error_code} - ${webhook.error.error_message}`);
        }
        
        // Log SYNC_UPDATES_AVAILABLE specific fields
        if (webhook.webhook_code === 'SYNC_UPDATES_AVAILABLE') {
            context.log(`initial_update_complete: ${webhook.initial_update_complete}, historical_update_complete: ${webhook.historical_update_complete}`);
        }

        const webhookId = generateWebhookId(webhook, new Date());
        const { isNew, logId } = await logWebhook(context, webhook, webhookId);

        if (!isNew) {
            context.res = {
                status: 200,
                body: { 
                    status: 'duplicate',
                    message: 'Webhook already processed',
                    webhook_id: webhookId,
                },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        let processingError: string | undefined;

        try {
            // ============================================================
            // Route webhooks to appropriate handlers
            // ============================================================

            if (webhook.webhook_type === 'ITEM') {
                if (webhook.webhook_code === 'USER_ACCOUNT_REVOKED') {
                    // Special handler for single account revocation
                    await handleAccountRevoked(context, webhook);
                } else {
                    // All other ITEM webhooks (ERROR, LOGIN_REPAIRED, etc.)
                    await updateItemStatus(context, webhook);
                }
            }

            if (webhook.webhook_type === 'TRANSACTIONS') {
                if (webhook.webhook_code === 'SYNC_UPDATES_AVAILABLE') {
                    // Reuse the updateItemStatus handler for this
                    await updateItemStatus(context, webhook);
                }
                // Note: Other TRANSACTIONS webhooks (INITIAL_UPDATE, HISTORICAL_UPDATE, etc.)
                // are deprecated in favor of SYNC_UPDATES_AVAILABLE
            }

            if (webhook.webhook_type === 'LIABILITIES') {
                // Handle liabilities webhooks - sync immediately
                const plaidClient = getPlaidClient();
                await handleLiabilitiesWebhook(context, webhook, plaidClient);
            }

            if (webhook.webhook_type === 'HOLDINGS') {
                // Handle holdings webhooks - sync immediately (automatic)
                const plaidClient = getPlaidClient();
                await handleHoldingsWebhook(context, webhook, plaidClient);
            }

            if (webhook.webhook_type === 'INVESTMENTS_TRANSACTIONS') {
                // Handle investment transactions webhooks - sync immediately (automatic)
                const plaidClient = getPlaidClient();
                await handleInvestmentTransactionsWebhook(context, webhook, plaidClient);
            }

            if (webhook.webhook_type === 'LINK') {
                if (webhook.webhook_code === 'SESSION_FINISHED') {
                    await handleSessionFinished(context, webhook);
                }
                // Note: Other LINK webhooks exist but SESSION_FINISHED is the main one
            }

        } catch (err) {
            processingError = err instanceof Error ? err.message : String(err);
            context.log.error(`Error processing webhook: ${redact(processingError)}`);
        }

        if (logId) {
            await markWebhookProcessed(logId, processingError);
        }

        context.res = {
            status: 200,
            body: {
                status: processingError ? 'error' : 'success',
                message: processingError || 'Webhook processed',
                webhook_id: webhookId,
                log_id: logId,
            },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };

    } catch (err) {
        serverError(context, 'Webhook handler error (early failure)', err, corsHeaders);
    }
};

export default httpTrigger;