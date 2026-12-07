/**
 * Transaction Sync Service
 * 
 * Handles synchronization of transactions from Plaid using the /transactions/sync endpoint.
 * Implements cursor-based pagination with proper error handling for:
 * - TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION error
 * - Added, modified, and removed transactions
 * - Pending and posted transaction states
 * - Transfer detection
 * 
 * Per Plaid docs:
 * - When has_more is true, continue calling with next_cursor
 * - If TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION occurs, restart from the original cursor
 * - Save cursor only after all pages are successfully fetched (has_more = false)
 * 
 * @module shared/transaction-sync-service
 */

import { Context } from '@azure/functions';
import { Transaction, RemovedTransaction, TransactionsSyncResponse } from 'plaid';
import { executeQuery } from './database';
import { decrypt } from './encryption';
import { syncTransactions } from './plaid-client';
import { redact } from './safe-log';

// ============================================================================
// Types
// ============================================================================

/**
 * Item record from database with decryption info
 */
interface ItemRecord {
    item_id: number;
    client_id: number;
    plaid_item_id: string;
    access_token: Buffer;
    access_token_key_id: number;
    transactions_cursor: string | null;
    has_sync_updates: boolean;
    status: string;
}

/**
 * Account lookup map: plaid_account_id -> internal account_id
 */
type AccountIdMap = Map<string, number>;

/**
 * Result of a sync operation
 */
export interface TransactionSyncResult {
    success: boolean;
    itemId: number;
    plaidItemId: string;
    added: number;
    modified: number;
    removed: number;
    cursor: string | null;
    error?: string;
    /** True if this was the first sync (no previous cursor) */
    isInitialSync: boolean;
}

/**
 * Database transaction record for insert/update
 */
interface TransactionRecord {
    account_id: number;
    plaid_transaction_id: string;
    transaction_date: Date;
    transaction_datetime: Date | null;
    posted_date: Date | null;
    authorized_date: Date | null;
    merchant_name: string | null;
    original_description: string;
    merchant_logo_url: string | null;
    merchant_website: string | null;
    amount: number;
    iso_currency_code: string | null;
    payment_channel: string | null;
    transaction_code: string | null;
    pending: boolean;
    is_transfer: boolean;
    transaction_status: 'added' | 'modified' | 'removed';
    is_removed: boolean;
    plaid_primary_category: string | null;
    plaid_detailed_category: string | null;
    plaid_confidence_score: number | null;
}

// ============================================================================
// Constants
// ============================================================================

/**
 * Maximum number of retry attempts for pagination errors
 */
const MAX_PAGINATION_RETRIES = 3;

/**
 * Transfer-related personal finance category primaries
 * Used to detect transfers from category data
 */
const TRANSFER_CATEGORIES = new Set([
    'TRANSFER_IN',
    'TRANSFER_OUT',
]);

/**
 * Transaction codes that indicate a transfer
 * These come from Plaid's transaction_code field
 */
const TRANSFER_TRANSACTION_CODES = new Set([
    'transfer',
    'ach',
    'wire',
]);

// ============================================================================
// Main Sync Function
// ============================================================================

/**
 * Sync transactions for a specific item
 * 
 * This is the main entry point for transaction synchronization.
 * CPAs manually trigger this via the frontend button.
 * 
 * @param context - Azure Function context for logging
 * @param itemId - Internal item_id from our database
 * @returns Promise<TransactionSyncResult> - Sync results
 * 
 * @example
 * const result = await syncTransactionsForItem(context, 123);
 * if (result.success) {
 *   console.log(`Synced ${result.added} new, ${result.modified} modified, ${result.removed} removed`);
 * }
 */
export async function syncTransactionsForItem(
    context: Context,
    itemId: number
): Promise<TransactionSyncResult> {
    context.log(`Starting transaction sync for item ${itemId}`);

    try {
        // 1. Get item details with encrypted access token
        const item = await getItemWithAccessToken(itemId);
        if (!item) {
            return {
                success: false,
                itemId,
                plaidItemId: '',
                added: 0,
                modified: 0,
                removed: 0,
                cursor: null,
                error: 'Item not found',
                isInitialSync: false,
            };
        }

        // Check if item is in error state
        if (item.status === 'error' || item.status === 'login_required') {
            return {
                success: false,
                itemId,
                plaidItemId: item.plaid_item_id,
                added: 0,
                modified: 0,
                removed: 0,
                cursor: item.transactions_cursor,
                error: `Item is in ${item.status} state. Re-authentication required.`,
                isInitialSync: false,
            };
        }

        // 2. Decrypt access token
        const accessToken = await decrypt(item.access_token, item.access_token_key_id);

        // 3. Get account ID mapping for this item
        const accountMap = await getAccountIdMap(itemId);
        if (accountMap.size === 0) {
            return {
                success: false,
                itemId,
                plaidItemId: item.plaid_item_id,
                added: 0,
                modified: 0,
                removed: 0,
                cursor: item.transactions_cursor,
                error: 'No accounts found for this item',
                isInitialSync: false,
            };
        }

        // 4. Fetch all transaction updates with pagination
        const isInitialSync = !item.transactions_cursor;
        const syncData = await fetchAllTransactionUpdates(
            context,
            accessToken,
            item.transactions_cursor
        );

        // 5. Process the transactions
        const counts = await processTransactionUpdates(
            context,
            syncData.added,
            syncData.modified,
            syncData.removed,
            accountMap
        );

        // 6. Update item with new cursor and clear sync flag
        await updateItemAfterSync(itemId, syncData.cursor);

        context.log(
            `Transaction sync complete for item ${itemId}: ` +
            `${counts.added} added, ${counts.modified} modified, ${counts.removed} removed`
        );

        return {
            success: true,
            itemId,
            plaidItemId: item.plaid_item_id,
            added: counts.added,
            modified: counts.modified,
            removed: counts.removed,
            cursor: syncData.cursor,
            isInitialSync,
        };

    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        context.log.error(`Transaction sync failed for item ${itemId}: ${redact(errorMessage)}`);

        return {
            success: false,
            itemId,
            plaidItemId: '',
            added: 0,
            modified: 0,
            removed: 0,
            cursor: null,
            error: errorMessage,
            isInitialSync: false,
        };
    }
}

// ============================================================================
// Database Helpers
// ============================================================================

/**
 * Get item record with encrypted access token
 */
async function getItemWithAccessToken(itemId: number): Promise<ItemRecord | null> {
    const result = await executeQuery<ItemRecord>(
        `SELECT 
            item_id,
            client_id,
            plaid_item_id,
            access_token,
            access_token_key_id,
            transactions_cursor,
            has_sync_updates,
            status
        FROM items
        WHERE item_id = $1 AND is_archived = false`,
        [itemId]
    );

    return result.recordset.length > 0 ? result.recordset[0] : null;
}

/**
 * Get mapping of Plaid account IDs to internal account IDs
 */
async function getAccountIdMap(itemId: number): Promise<AccountIdMap> {
    const result = await executeQuery<{ account_id: number; plaid_account_id: string }>(
        `SELECT account_id, plaid_account_id
         FROM accounts
         WHERE item_id = $1 AND is_active = true`,
        [itemId]
    );

    const map: AccountIdMap = new Map();
    for (const row of result.recordset) {
        map.set(row.plaid_account_id, row.account_id);
    }
    return map;
}

/**
 * Update item after successful sync
 */
async function updateItemAfterSync(itemId: number, cursor: string): Promise<void> {
    await executeQuery(
        `UPDATE items 
         SET transactions_cursor = $1,
             transactions_cursor_last_updated = now(),
             transactions_last_successful_update = now(),
             has_sync_updates = false,
             updated_at = now()
         WHERE item_id = $2`,
        [cursor, itemId]
    );
}

// ============================================================================
// Plaid API Helpers
// ============================================================================

/**
 * Fetch all transaction updates with full pagination handling
 * 
 * Per Plaid docs:
 * - Continue calling while has_more is true
 * - If TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION occurs, restart from original cursor
 * - Only save cursor after all pages are fetched
 */
async function fetchAllTransactionUpdates(
    context: Context,
    accessToken: string,
    existingCursor: string | null
): Promise<{
    added: Transaction[];
    modified: Transaction[];
    removed: RemovedTransaction[];
    cursor: string;
}> {
    let added: Transaction[] = [];
    let modified: Transaction[] = [];
    let removed: RemovedTransaction[] = [];
    
    let retryCount = 0;
    let originalCursor = existingCursor;
    
    while (retryCount < MAX_PAGINATION_RETRIES) {
        try {
            // Reset collections for each attempt
            added = [];
            modified = [];
            removed = [];
            
            let cursor: string | null = originalCursor;
            let hasMore = true;
            let pageCount = 0;

            // Paginate through all updates
            while (hasMore) {
                pageCount++;
                context.log(`Fetching transaction page ${pageCount}, cursor: ${cursor ? 'set' : 'null'}`);

                const response: TransactionsSyncResponse = await syncTransactions(accessToken, cursor);

                // Accumulate results from this page
                added = added.concat(response.added);
                modified = modified.concat(response.modified);
                removed = removed.concat(response.removed);

                // Update pagination state
                hasMore = response.has_more;
                cursor = response.next_cursor;

                context.log(
                    `Page ${pageCount}: +${response.added.length} added, ` +
                    `${response.modified.length} modified, ${response.removed.length} removed, ` +
                    `has_more: ${hasMore}`
                );
            }

            // Success! Return all accumulated data
            return { added, modified, removed, cursor: cursor || '' };

        } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            
            // Check for pagination mutation error
            if (errorMessage.includes('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION')) {
                retryCount++;
                context.log.warn(
                    `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION error, ` +
                    `restarting from original cursor (attempt ${retryCount}/${MAX_PAGINATION_RETRIES})`
                );
                
                if (retryCount >= MAX_PAGINATION_RETRIES) {
                    throw new Error(
                        `Failed after ${MAX_PAGINATION_RETRIES} attempts due to ` +
                        `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION`
                    );
                }
                // Continue to retry from the original cursor
                continue;
            }
            
            // Other errors - throw immediately
            throw err;
        }
    }

    // Should never reach here, but TypeScript needs this
    throw new Error('Unexpected state in fetchAllTransactionUpdates');
}

// ============================================================================
// Transaction Processing
// ============================================================================

/**
 * Process all transaction updates (added, modified, removed)
 * 
 * IMPORTANT: When a pending transaction posts, Plaid sends:
 * - The old pending transaction_id in the 'removed' array
 * - A new posted transaction with pending_transaction_id pointing to the old one
 * 
 * Our strategy: REPLACE the pending transaction with the posted data
 * (update the existing record rather than delete + insert)
 */
async function processTransactionUpdates(
    context: Context,
    added: Transaction[],
    modified: Transaction[],
    removed: RemovedTransaction[],
    accountMap: AccountIdMap
): Promise<{ added: number; modified: number; removed: number }> {
    let addedCount = 0;
    let modifiedCount = 0;
    let removedCount = 0;

    // Build a map of pending_transaction_id -> posted transaction
    // This lets us identify which "added" transactions are actually posting of pending ones
    const pendingToPostedMap = new Map<string, Transaction>();
    for (const tx of added) {
        if (tx.pending_transaction_id) {
            pendingToPostedMap.set(tx.pending_transaction_id, tx);
        }
    }

    // Build set of removed transaction IDs for quick lookup
    const removedIds = new Set(removed.map(r => r.transaction_id));

    // Process added transactions
    for (const tx of added) {
        const accountId = accountMap.get(tx.account_id);
        if (!accountId) {
            context.log.warn(`Unknown account ${tx.account_id} for transaction ${tx.transaction_id}`);
            continue;
        }

        // Check if this posted transaction replaces a pending one
        if (tx.pending_transaction_id && removedIds.has(tx.pending_transaction_id)) {
            // This is a pending->posted transition
            // Replace the old pending transaction with new posted data
            context.log(`Replacing pending transaction ${tx.pending_transaction_id} with posted ${tx.transaction_id}`);
            await replacePendingWithPosted(context, tx.pending_transaction_id, tx);
            modifiedCount++; // Count as modified since we're updating existing record
        } else {
            // Truly new transaction
            const record = mapPlaidTransactionToRecord(tx, accountId, 'added');
            await upsertTransaction(context, record);
            addedCount++;
        }
    }

    // Process modified transactions
    for (const tx of modified) {
        const accountId = accountMap.get(tx.account_id);
        if (!accountId) {
            context.log.warn(`Unknown account ${tx.account_id} for transaction ${tx.transaction_id}`);
            continue;
        }

        const record = mapPlaidTransactionToRecord(tx, accountId, 'modified');
        await upsertTransaction(context, record);
        modifiedCount++;
    }

    // Process removed transactions
    // Skip any that were replaced by posted transactions (handled above)
    for (const removedTx of removed) {
        // Check if this removed pending was replaced by a posted transaction
        if (pendingToPostedMap.has(removedTx.transaction_id)) {
            // Already handled in the added loop - skip
            context.log(`Skipping removal of ${removedTx.transaction_id} - replaced by posted transaction`);
            continue;
        }
        
        // Truly removed transaction (e.g., canceled authorization)
        await markTransactionRemoved(context, removedTx.transaction_id);
        removedCount++;
    }

    return { added: addedCount, modified: modifiedCount, removed: removedCount };
}

/**
 * Map Plaid Transaction to our database record structure
 */
function mapPlaidTransactionToRecord(
    tx: Transaction,
    accountId: number,
    status: 'added' | 'modified'
): TransactionRecord {
    // Detect transfers from category or transaction code
    const isTransfer = detectIsTransfer(tx);

    // Extract personal finance category data
    const pfc = tx.personal_finance_category;
    
    // Map confidence level string to numeric score
    const confidenceScore = mapConfidenceLevel(pfc?.confidence_level);

    return {
        account_id: accountId,
        plaid_transaction_id: tx.transaction_id,
        transaction_date: new Date(tx.date),
        transaction_datetime: tx.datetime ? new Date(tx.datetime) : null,
        posted_date: tx.date && !tx.pending ? new Date(tx.date) : null,
        authorized_date: tx.authorized_date ? new Date(tx.authorized_date) : null,
        merchant_name: tx.merchant_name || null,
        original_description: tx.name || tx.original_description || '',
        merchant_logo_url: tx.logo_url || null,
        merchant_website: tx.website || null,
        amount: tx.amount,
        iso_currency_code: tx.iso_currency_code || null,
        payment_channel: tx.payment_channel || null,
        transaction_code: tx.transaction_code || null,
        pending: tx.pending,
        is_transfer: isTransfer,
        transaction_status: status,
        is_removed: false,
        plaid_primary_category: pfc?.primary || null,
        plaid_detailed_category: pfc?.detailed || null,
        plaid_confidence_score: confidenceScore,
    };
}

/**
 * Detect if a transaction is a transfer
 * Uses category data and transaction codes
 */
function detectIsTransfer(tx: Transaction): boolean {
    // Check personal finance category
    const pfc = tx.personal_finance_category;
    if (pfc && TRANSFER_CATEGORIES.has(pfc.primary)) {
        return true;
    }

    // Check transaction code
    if (tx.transaction_code && TRANSFER_TRANSACTION_CODES.has(tx.transaction_code.toLowerCase())) {
        return true;
    }

    // Check for detailed category containing 'transfer'
    if (pfc?.detailed && pfc.detailed.toLowerCase().includes('transfer')) {
        return true;
    }

    return false;
}

/**
 * Map Plaid confidence level string to numeric score
 * 
 * VERY_HIGH: >98% -> 0.99
 * HIGH: >90% -> 0.92
 * MEDIUM: moderate -> 0.70
 * LOW: may reflect -> 0.40
 * UNKNOWN: don't know -> null
 */
function mapConfidenceLevel(level: string | null | undefined): number | null {
    switch (level) {
        case 'VERY_HIGH':
            return 0.99;
        case 'HIGH':
            return 0.92;
        case 'MEDIUM':
            return 0.70;
        case 'LOW':
            return 0.40;
        case 'UNKNOWN':
        default:
            return null;
    }
}

/**
 * Upsert a transaction (insert or update)
 * 
 * Uses ON CONFLICT for atomic upsert based on plaid_transaction_id
 */
async function upsertTransaction(
    context: Context,
    record: TransactionRecord
): Promise<void> {
    try {
        await executeQuery(
            `INSERT INTO transactions AS target (
                     account_id,
                     plaid_transaction_id,
                     transaction_date,
                     transaction_datetime,
                     posted_date,
                     authorized_date,
                     merchant_name,
                     original_description,
                     merchant_logo_url,
                     merchant_website,
                     amount,
                     iso_currency_code,
                     payment_channel,
                     transaction_code,
                     pending,
                     is_transfer,
                     transaction_status,
                     is_removed,
                     plaid_primary_category,
                     plaid_detailed_category,
                     plaid_confidence_score
                 )
                 VALUES (
                     $1,
                     $2,
                     $3,
                     $4,
                     $5,
                     $6,
                     $7,
                     $8,
                     $9,
                     $10,
                     $11,
                     $12,
                     $13,
                     $14,
                     $15,
                     $16,
                     $17,
                     false,
                     $18,
                     $19,
                     $20
                 )
             ON CONFLICT (plaid_transaction_id) DO UPDATE SET
                 account_id = EXCLUDED.account_id,
                 transaction_date = EXCLUDED.transaction_date,
                 transaction_datetime = EXCLUDED.transaction_datetime,
                 posted_date = EXCLUDED.posted_date,
                 authorized_date = EXCLUDED.authorized_date,
                 merchant_name = EXCLUDED.merchant_name,
                 original_description = EXCLUDED.original_description,
                 merchant_logo_url = EXCLUDED.merchant_logo_url,
                 merchant_website = EXCLUDED.merchant_website,
                 amount = EXCLUDED.amount,
                 iso_currency_code = EXCLUDED.iso_currency_code,
                 payment_channel = EXCLUDED.payment_channel,
                 transaction_code = EXCLUDED.transaction_code,
                 pending = EXCLUDED.pending,
                 is_transfer = EXCLUDED.is_transfer,
                 transaction_status = EXCLUDED.transaction_status,
                 is_removed = false,
                 plaid_primary_category = EXCLUDED.plaid_primary_category,
                 plaid_detailed_category = EXCLUDED.plaid_detailed_category,
                 plaid_confidence_score = EXCLUDED.plaid_confidence_score,
                 updated_since_process = COALESCE(target.processed_into_ledger, false),
                 updated_at = now()`,
            [
                record.account_id,
                record.plaid_transaction_id,
                record.transaction_date,
                record.transaction_datetime,
                record.posted_date,
                record.authorized_date,
                record.merchant_name,
                record.original_description,
                record.merchant_logo_url,
                record.merchant_website,
                record.amount,
                record.iso_currency_code,
                record.payment_channel,
                record.transaction_code,
                record.pending,
                record.is_transfer,
                record.transaction_status,
                record.plaid_primary_category,
                record.plaid_detailed_category,
                record.plaid_confidence_score,
            ]
        );
    } catch (err) {
        context.log.error(
            `Failed to upsert transaction ${record.plaid_transaction_id}: ` +
            (err instanceof Error ? err.message : String(err))
        );
        throw err;
    }
}

/**
 * Mark a transaction as removed
 * 
 * Plaid removes pending transactions when they post as new transactions.
 * We mark them as removed but keep the record for audit purposes.
 */
async function markTransactionRemoved(
    context: Context,
    plaidTransactionId: string
): Promise<void> {
    try {
        const result = await executeQuery(
            `UPDATE transactions
             SET is_removed = true,
                 transaction_status = 'removed',
                 updated_at = now()
             WHERE plaid_transaction_id = $1`,
            [plaidTransactionId]
        );

        if (result.rowsAffected[0] === 0) {
            // Transaction might not exist (e.g., removed before we synced it)
            context.log.warn(`Transaction ${plaidTransactionId} not found for removal`);
        }
    } catch (err) {
        context.log.error(
            `Failed to mark transaction ${plaidTransactionId} as removed: ` +
            (err instanceof Error ? err.message : String(err))
        );
        // Don't throw - removed transactions are not critical
    }
}

/**
 * Replace a pending transaction with its posted version
 * 
 * When a pending transaction posts, we update the existing record with:
 * - New plaid_transaction_id (the posted transaction's ID)
 * - All new transaction data from the posted version
 * - pending = false
 * - posted_date set
 * 
 * This preserves the original transaction_id (our internal ID) and any
 * manual categorization that was done on the pending transaction.
 */
async function replacePendingWithPosted(
    context: Context,
    pendingPlaidId: string,
    postedTx: Transaction
): Promise<void> {
    try {
        // Detect if it's a transfer
        const isTransfer = detectIsTransfer(postedTx);
        
        // Extract personal finance category data
        const pfc = postedTx.personal_finance_category;
        const confidenceScore = mapConfidenceLevel(pfc?.confidence_level);

        await executeQuery(
            `UPDATE transactions
             SET 
                 -- Update to new posted transaction ID
                 plaid_transaction_id = $1,
                 
                 -- Update dates
                 transaction_date = $2,
                 transaction_datetime = $3,
                 posted_date = $4,
                 authorized_date = $5,
                 
                 -- Update merchant info (may change from pending to posted)
                 merchant_name = $6,
                 original_description = $7,
                 merchant_logo_url = $8,
                 merchant_website = $9,
                 
                 -- Update amount (tip may be added, etc.)
                 amount = $10,
                 iso_currency_code = $11,
                 
                 -- Update status
                 payment_channel = $12,
                 transaction_code = $13,
                 pending = false,
                 is_transfer = $14,
                 transaction_status = 'modified',
                 
                 -- Update categories (posted version may have better data)
                 plaid_primary_category = $15,
                 plaid_detailed_category = $16,
                 plaid_confidence_score = $17,
                 
                 -- Mark as updated if already processed
                 updated_since_process = CASE WHEN processed_into_ledger = true THEN true ELSE updated_since_process END,
                 
                 updated_at = now()
             WHERE plaid_transaction_id = $18`,
            [
                postedTx.transaction_id,
                new Date(postedTx.date),
                postedTx.datetime ? new Date(postedTx.datetime) : null,
                new Date(postedTx.date),
                postedTx.authorized_date ? new Date(postedTx.authorized_date) : null,
                postedTx.merchant_name || null,
                postedTx.name || postedTx.original_description || '',
                postedTx.logo_url || null,
                postedTx.website || null,
                postedTx.amount,
                postedTx.iso_currency_code || null,
                postedTx.payment_channel || null,
                postedTx.transaction_code || null,
                isTransfer,
                pfc?.primary || null,
                pfc?.detailed || null,
                confidenceScore,
                pendingPlaidId,
            ]
        );

        context.log(`Successfully replaced pending ${pendingPlaidId} with posted ${postedTx.transaction_id}`);
    } catch (err) {
        context.log.error(
            `Failed to replace pending transaction ${pendingPlaidId}: ` +
            (err instanceof Error ? err.message : String(err))
        );
        throw err;
    }
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Get items that have pending sync updates
 * Used by background jobs or admin dashboard
 */
export async function getItemsWithPendingSyncUpdates(): Promise<
    Array<{ item_id: number; client_id: number; plaid_item_id: string; institution_name: string }>
> {
    const result = await executeQuery<{
        item_id: number;
        client_id: number;
        plaid_item_id: string;
        institution_name: string;
    }>(
        `SELECT item_id, client_id, plaid_item_id, institution_name
         FROM items
         WHERE has_sync_updates = true
           AND status = 'active'
           AND is_archived = false
         ORDER BY updated_at ASC NULLS FIRST`
    );

    return result.recordset;
}

/**
 * Force refresh transactions for an item
 * Calls Plaid's /transactions/refresh endpoint to trigger a refresh
 * 
 * Note: This is a Plaid add-on feature. The actual refresh happens async
 * and we'll receive a SYNC_UPDATES_AVAILABLE webhook when data is ready.
 */
export async function refreshTransactions(
    context: Context,
    itemId: number
): Promise<{ success: boolean; error?: string }> {
    try {
        const item = await getItemWithAccessToken(itemId);
        if (!item) {
            return { success: false, error: 'Item not found' };
        }

        const accessToken = await decrypt(item.access_token, item.access_token_key_id);

        // Import the Plaid client and call refresh
        const { getPlaidClient } = await import('./plaid-client');
        const client = getPlaidClient();
        
        await client.transactionsRefresh({
            access_token: accessToken,
        });

        context.log(`Transactions refresh requested for item ${itemId}`);
        return { success: true };

    } catch (err) {
        const plaidError = (err as any)?.response?.data;
        const errorMessage = err instanceof Error ? err.message : String(err);
        context.log.error(
            `Failed to refresh transactions for item ${itemId}: ${errorMessage}`,
            plaidError ? JSON.stringify(plaidError) : ''
        );
        if (plaidError?.error_code === 'ITEM_LOGIN_REQUIRED') {
            await executeQuery(
                `UPDATE items 
                 SET status = 'login_required',
                     last_error_code = $1,
                     last_error_message = $2,
                     last_error_timestamp = now(),
                     error_attempt_count = error_attempt_count + 1,
                     updated_at = now()
                 WHERE item_id = $3`,
                [plaidError.error_code, plaidError.error_message, itemId]
            );
        }

        return { success: false, error: errorMessage };
    }
}