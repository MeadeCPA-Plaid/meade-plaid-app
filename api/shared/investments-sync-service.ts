/**
 * Investments Sync Service
 * 
 * Fetches investment data from Plaid and syncs to database.
 * Handles holdings, securities, and investment transactions.
 * 
 * Key differences from regular transactions:
 * - Uses /investments/holdings/get for current positions
 * - Uses /investments/transactions/get for historical activity (offset-based, not cursor)
 * - Securities are stored globally (deduplicated by plaid_security_id)
 * - Both holdings AND transactions sync automatically on SESSION_FINISHED
 * 
 * @module shared/investments-sync-service
 */

import { Context } from '@azure/functions';
import { 
    PlaidApi, 
    Security, 
    Holding, 
    InvestmentTransaction,
    InvestmentsHoldingsGetResponse,
    InvestmentsTransactionsGetResponse 
} from 'plaid';
import { executeQuery } from './database';
import { logError } from './safe-log';

// ============================================================================
// Types
// ============================================================================

export interface InvestmentsSyncResult {
    success: boolean;
    item_id: number;
    holdings: { added: number; updated: number; removed: number };
    securities: { added: number; updated: number };
    transactions: { added: number; updated: number };
    error?: string;
}

interface AccountMapping {
    account_id: number;
    plaid_account_id: string;
}

interface SecurityMapping {
    security_id: number;
    plaid_security_id: string;
}

// ============================================================================
// Main Sync Functions
// ============================================================================

/**
 * Sync all investment data for an item (holdings + transactions)
 * Called on SESSION_FINISHED and on webhook updates
 */
export async function syncInvestmentsForItem(
    plaidClient: PlaidApi,
    itemId: number,
    accessToken: string,
    context: Context
): Promise<InvestmentsSyncResult> {
    const result: InvestmentsSyncResult = {
        success: false,
        item_id: itemId,
        holdings: { added: 0, updated: 0, removed: 0 },
        securities: { added: 0, updated: 0 },
        transactions: { added: 0, updated: 0 },
    };

    try {
        context.log(`Syncing investments for item ${itemId}`);

        // 1. Get account mapping (plaid_account_id → our account_id)
        const accountMap = await getAccountMapping(itemId);
        if (accountMap.size === 0) {
            context.log.warn(`No active accounts found for item ${itemId}`);
            result.error = 'No active accounts';
            return result;
        }

        // 2. Sync holdings (also returns securities)
        const holdingsResult = await syncHoldings(plaidClient, accessToken, itemId, accountMap, context);
        result.holdings = holdingsResult.holdings;
        result.securities = holdingsResult.securities;

        // 3. Sync investment transactions
        const transactionsResult = await syncInvestmentTransactions(plaidClient, accessToken, itemId, accountMap, context);
        result.transactions = transactionsResult;

        // 4. Update item's last sync time and clear error
        await executeQuery(
            `UPDATE items 
             SET investments_last_successful_update = now(),
                 investments_error_code = NULL,
                 updated_at = now()
             WHERE item_id = $1`,
            [itemId]
        );

        result.success = true;
        context.log(`Investments sync complete for item ${itemId}: ${result.holdings.added} holdings added, ${result.transactions.added} transactions added`);

    } catch (err: any) {
        logError(context, `Investments sync failed for item ${itemId}`, err);
        
        const plaidErrorCode = err.response?.data?.error_code;
        
        if (plaidErrorCode === 'PRODUCTS_NOT_SUPPORTED') {
            result.error = 'PRODUCTS_NOT_SUPPORTED';
            await executeQuery(
                `UPDATE items SET investments_error_code = $1, updated_at = now() WHERE item_id = $2`,
                ['PRODUCTS_NOT_SUPPORTED', itemId]
            );
            context.log(`Investments sync: Institution does not support investments product`);
        } else {
            result.error = plaidErrorCode || err.message || 'Unknown error';
            if (plaidErrorCode) {
                await executeQuery(
                    `UPDATE items SET investments_error_code = $1, updated_at = now() WHERE item_id = $2`,
                    [plaidErrorCode, itemId]
                );
            }
        }
    }

    return result;
}

/**
 * Sync only holdings (for HOLDINGS: DEFAULT_UPDATE webhook)
 */
export async function syncHoldingsOnly(
    plaidClient: PlaidApi,
    itemId: number,
    accessToken: string,
    context: Context
): Promise<InvestmentsSyncResult> {
    const result: InvestmentsSyncResult = {
        success: false,
        item_id: itemId,
        holdings: { added: 0, updated: 0, removed: 0 },
        securities: { added: 0, updated: 0 },
        transactions: { added: 0, updated: 0 },
    };

    try {
        context.log(`Syncing holdings only for item ${itemId}`);

        const accountMap = await getAccountMapping(itemId);
        if (accountMap.size === 0) {
            result.error = 'No active accounts';
            return result;
        }

        const holdingsResult = await syncHoldings(plaidClient, accessToken, itemId, accountMap, context);
        result.holdings = holdingsResult.holdings;
        result.securities = holdingsResult.securities;

        // Update last sync time
        await executeQuery(
            `UPDATE items 
             SET investments_last_successful_update = now(),
                 investments_error_code = NULL,
                 updated_at = now()
             WHERE item_id = $1`,
            [itemId]
        );

        result.success = true;
        context.log(`Holdings sync complete for item ${itemId}`);

    } catch (err: any) {
        const plaidErrorCode = err.response?.data?.error_code;
        result.error = plaidErrorCode || err.message || 'Unknown error';
        logError(context, `Holdings sync failed for item ${itemId}`, err);
    }

    return result;
}

// ============================================================================
// Holdings Sync
// ============================================================================

async function syncHoldings(
    plaidClient: PlaidApi,
    accessToken: string,
    itemId: number,
    accountMap: Map<string, number>,
    context: Context
): Promise<{ holdings: { added: number; updated: number; removed: number }; securities: { added: number; updated: number } }> {
    
    // Call Plaid /investments/holdings/get
    const response: InvestmentsHoldingsGetResponse = (await plaidClient.investmentsHoldingsGet({
        access_token: accessToken,
    })).data;

    context.log(`Plaid returned: ${response.holdings?.length || 0} holdings, ${response.securities?.length || 0} securities`);

    // 1. Process securities first (so we have security_id for holdings)
    const securitiesStats = await processSecurities(response.securities || [], context);

    // 2. Build security mapping (plaid_security_id → our security_id)
    const securityMap = await getSecurityMapping();

    // 3. Process holdings
    const holdingsStats = await processHoldings(
        response.holdings || [], 
        accountMap, 
        securityMap, 
        itemId, 
        context
    );

    return {
        holdings: holdingsStats,
        securities: securitiesStats,
    };
}

async function processSecurities(
    securities: Security[],
    context: Context
): Promise<{ added: number; updated: number }> {
    const stats = { added: 0, updated: 0 };

    for (const sec of securities) {
        if (!sec.security_id) {
            context.log.warn('Security missing security_id, skipping');
            continue;
        }

        // Check if security already exists (global table)
        const existing = await executeQuery<{ security_id: number }>(
            `SELECT security_id FROM securities WHERE plaid_security_id = $1`,
            [sec.security_id]
        );

        if (existing.recordset.length > 0) {
            // UPDATE existing security (market data changes)
            await updateSecurity(existing.recordset[0].security_id, sec);
            stats.updated++;
        } else {
            // INSERT new security
            await insertSecurity(sec);
            stats.added++;
        }
    }

    return stats;
}

async function insertSecurity(sec: Security): Promise<void> {
    // Note: Plaid SDK Security type may not have all these properties
    // We use optional chaining and type assertions for safety
    const secAny = sec as any;
    
    // Serialize option_contract and fixed_income as JSON strings
    const optionContractJson = secAny.option_contract ? JSON.stringify(secAny.option_contract) : null;
    const fixedIncomeJson = secAny.fixed_income ? JSON.stringify(secAny.fixed_income) : null;
    
    await executeQuery(
        `INSERT INTO securities (
            plaid_security_id, ticker_symbol, name, isin, cusip,
            institution_security_id, institution_id, proxy_security_id,
            security_type, security_subtype, is_cash_equivalent,
            close_price, close_price_as_of, update_datetime,
            iso_currency_code, unofficial_currency_code, market_identifier_code,
            sector, industry,
            option_contract, fixed_income
        )
        VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8,
            $9, $10, $11,
            $12, $13, $14,
            $15, $16, $17,
            $18, $19,
            $20, $21
        )`,
        [
            sec.security_id,
            sec.ticker_symbol,
            sec.name,
            sec.isin,
            sec.cusip,
            sec.institution_security_id,
            sec.institution_id,
            sec.proxy_security_id,
            sec.type,
            secAny.subtype || null,
            Boolean(sec.is_cash_equivalent),
            sec.close_price,
            sec.close_price_as_of,
            sec.update_datetime,
            sec.iso_currency_code,
            sec.unofficial_currency_code,
            secAny.market_identifier_code || null,
            secAny.sector || null,
            secAny.industry || null,
            optionContractJson,
            fixedIncomeJson,
        ]
    );
}

async function updateSecurity(securityId: number, sec: Security): Promise<void> {
    // Note: Plaid SDK Security type may not have all these properties
    // We use optional chaining and type assertions for safety
    const secAny = sec as any;
    
    // Serialize option_contract and fixed_income as JSON strings
    const optionContractJson = secAny.option_contract ? JSON.stringify(secAny.option_contract) : null;
    const fixedIncomeJson = secAny.fixed_income ? JSON.stringify(secAny.fixed_income) : null;
    
    await executeQuery(
        `UPDATE securities SET
            ticker_symbol = $1, name = $2, isin = $3, cusip = $4,
            institution_security_id = $5, institution_id = $6,
            proxy_security_id = $7,
            security_type = $8, security_subtype = $9,
            is_cash_equivalent = $10,
            close_price = $11, close_price_as_of = $12,
            update_datetime = $13,
            iso_currency_code = $14, unofficial_currency_code = $15,
            market_identifier_code = $16,
            sector = $17, industry = $18,
            option_contract = $19, fixed_income = $20,
            updated_at = now()
        WHERE security_id = $21`,
        [
            sec.ticker_symbol,
            sec.name,
            sec.isin,
            sec.cusip,
            sec.institution_security_id,
            sec.institution_id,
            sec.proxy_security_id,
            sec.type,
            secAny.subtype || null,
            Boolean(sec.is_cash_equivalent),
            sec.close_price,
            sec.close_price_as_of,
            sec.update_datetime,
            sec.iso_currency_code,
            sec.unofficial_currency_code,
            secAny.market_identifier_code || null,
            secAny.sector || null,
            secAny.industry || null,
            optionContractJson,
            fixedIncomeJson,
            securityId,
        ]
    );
}

async function processHoldings(
    holdings: Holding[],
    accountMap: Map<string, number>,
    securityMap: Map<string, number>,
    itemId: number,
    context: Context
): Promise<{ added: number; updated: number; removed: number }> {
    const stats = { added: 0, updated: 0, removed: 0 };
    const processedHoldingKeys: string[] = []; // account_id + security_id combinations

    for (const holding of holdings) {
        // Get our account_id
        const accountId = accountMap.get(holding.account_id);
        if (!accountId) {
            context.log.warn(`No account mapping for holding account ${holding.account_id}`);
            continue;
        }

        // Get our security_id
        const securityId = securityMap.get(holding.security_id);
        if (!securityId) {
            context.log.warn(`No security mapping for holding security ${holding.security_id}`);
            continue;
        }

        const holdingKey = `${accountId}-${securityId}`;
        processedHoldingKeys.push(holdingKey);

        // Check if holding already exists (by account + security)
        const existing = await executeQuery<{ holding_id: number }>(
            `SELECT holding_id FROM holdings 
             WHERE account_id = $1 AND security_id = $2 AND is_archived = false`,
            [accountId, securityId]
        );

        if (existing.recordset.length > 0) {
            // UPDATE existing holding
            await updateHolding(existing.recordset[0].holding_id, holding);
            stats.updated++;
        } else {
            // INSERT new holding
            await insertHolding(accountId, securityId, holding, holding.security_id);
            stats.added++;
        }
    }

    // Archive holdings that are no longer present in Plaid response
    // (User sold all shares of a security)
    const archivedCount = await archiveRemovedHoldings(itemId, processedHoldingKeys, context);
    stats.removed = archivedCount;

    return stats;
}

async function insertHolding(accountId: number, securityId: number, h: Holding, plaidSecurityId: string): Promise<void> {
    await executeQuery(
        `INSERT INTO holdings (
            account_id, security_id, plaid_account_id, plaid_security_id,
            quantity, institution_price,
            institution_price_as_of, institution_price_datetime,
            institution_value, cost_basis,
            iso_currency_code, unofficial_currency_code,
            vested_quantity, vested_value
        )
        VALUES (
            $1, $2, $3, $4,
            $5, $6,
            $7, $8,
            $9, $10,
            $11, $12,
            $13, $14
        )`,
        [
            accountId,
            securityId,
            h.account_id,
            plaidSecurityId,
            h.quantity,
            h.institution_price,
            h.institution_price_as_of,
            h.institution_price_datetime,
            h.institution_value,
            h.cost_basis,
            h.iso_currency_code,
            h.unofficial_currency_code,
            h.vested_quantity,
            h.vested_value,
        ]
    );
}

async function updateHolding(holdingId: number, h: Holding): Promise<void> {
    await executeQuery(
        `UPDATE holdings SET
            quantity = $1, institution_price = $2,
            institution_price_as_of = $3,
            institution_price_datetime = $4,
            institution_value = $5, cost_basis = $6,
            iso_currency_code = $7, unofficial_currency_code = $8,
            vested_quantity = $9, vested_value = $10,
            updated_at = now()
        WHERE holding_id = $11`,
        [
            h.quantity,
            h.institution_price,
            h.institution_price_as_of,
            h.institution_price_datetime,
            h.institution_value,
            h.cost_basis,
            h.iso_currency_code,
            h.unofficial_currency_code,
            h.vested_quantity,
            h.vested_value,
            holdingId,
        ]
    );
}

async function archiveRemovedHoldings(
    itemId: number, 
    processedHoldingKeys: string[], 
    context: Context
): Promise<number> {
    // Get all current holdings for this item's accounts
    const currentHoldings = await executeQuery<{ holding_id: number; account_id: number; security_id: number }>(
        `SELECT h.holding_id, h.account_id, h.security_id
         FROM holdings h
         JOIN accounts a ON h.account_id = a.account_id
         WHERE a.item_id = $1 AND h.is_archived = false`,
        [itemId]
    );

    let archivedCount = 0;
    
    for (const holding of currentHoldings.recordset) {
        const holdingKey = `${holding.account_id}-${holding.security_id}`;
        if (!processedHoldingKeys.includes(holdingKey)) {
            // This holding is no longer in Plaid response - archive it
            await executeQuery(
                `UPDATE holdings 
                 SET is_archived = true, archived_at = now(), archive_reason = 'not_in_plaid_response', updated_at = now()
                 WHERE holding_id = $1`,
                [holding.holding_id]
            );
            archivedCount++;
        }
    }

    if (archivedCount > 0) {
        context.log(`Archived ${archivedCount} holdings no longer present in Plaid response`);
    }

    return archivedCount;
}

// ============================================================================
// Investment Transactions Sync
// ============================================================================

async function syncInvestmentTransactions(
    plaidClient: PlaidApi,
    accessToken: string,
    itemId: number,
    accountMap: Map<string, number>,
    context: Context
): Promise<{ added: number; updated: number }> {
    const stats = { added: 0, updated: 0 };

    // Get last synced datetime to only fetch new transactions
    const itemResult = await executeQuery<{ investment_transactions_last_synced_at: Date | null }>(
        `SELECT investment_transactions_last_synced_at FROM items WHERE item_id = $1`,
        [itemId]
    );

    const lastSynced = itemResult.recordset[0]?.investment_transactions_last_synced_at;
    
    // Calculate date range
    // If first sync: fetch last 24 months (max allowed by Plaid)
    // If subsequent sync: fetch from last synced date to now
    const endDate = new Date();
    let startDate: Date;
    
    if (lastSynced) {
        // Start from the last synced date
        startDate = new Date(lastSynced);
    } else {
        // First sync - go back 24 months
        startDate = new Date();
        startDate.setMonth(startDate.getMonth() - 24);
    }

    const startDateStr = startDate.toISOString().split('T')[0];
    const endDateStr = endDate.toISOString().split('T')[0];

    context.log(`Fetching investment transactions from ${startDateStr} to ${endDateStr}`);

    // Build security mapping
    const securityMap = await getSecurityMapping();

    // Fetch all transactions with pagination
    let offset = 0;
    const count = 500; // Max per request
    let hasMore = true;
    let totalFetched = 0;

    while (hasMore) {
        const response: InvestmentsTransactionsGetResponse = (await plaidClient.investmentsTransactionsGet({
            access_token: accessToken,
            start_date: startDateStr,
            end_date: endDateStr,
            options: {
                count,
                offset,
            },
        })).data;

        const transactions = response.investment_transactions || [];
        const securities = response.securities || [];
        totalFetched += transactions.length;

        // Process any new securities from this batch
        if (securities.length > 0) {
            await processSecurities(securities, context);
            // Refresh security map with any new securities
            const updatedSecurityMap = await getSecurityMapping();
            for (const [key, value] of updatedSecurityMap) {
                securityMap.set(key, value);
            }
        }

        // Process transactions
        for (const txn of transactions) {
            const txnStats = await processInvestmentTransaction(txn, accountMap, securityMap, context);
            if (txnStats === 'added') stats.added++;
            else if (txnStats === 'updated') stats.updated++;
        }

        // Check if there are more transactions
        hasMore = totalFetched < response.total_investment_transactions;
        offset += count;

        context.log(`Fetched ${totalFetched}/${response.total_investment_transactions} investment transactions`);
    }

    // Update last synced datetime
    await executeQuery(
        `UPDATE items SET investment_transactions_last_synced_at = now(), updated_at = now() WHERE item_id = $1`,
        [itemId]
    );

    return stats;
}

async function processInvestmentTransaction(
    txn: InvestmentTransaction,
    accountMap: Map<string, number>,
    securityMap: Map<string, number>,
    context: Context
): Promise<'added' | 'updated' | 'skipped'> {
    // Get our account_id
    const accountId = accountMap.get(txn.account_id);
    if (!accountId) {
        context.log.warn(`No account mapping for transaction account ${txn.account_id}`);
        return 'skipped';
    }

    // Get our security_id (may be null for cash transactions)
    let securityId: number | null = null;
    if (txn.security_id) {
        securityId = securityMap.get(txn.security_id) || null;
    }

    // Check if transaction already exists
    const existing = await executeQuery<{ investment_transaction_id: number }>(
        `SELECT investment_transaction_id FROM investment_transactions 
         WHERE plaid_investment_transaction_id = $1`,
        [txn.investment_transaction_id]
    );

    if (existing.recordset.length > 0) {
        // UPDATE existing transaction
        await updateInvestmentTransaction(existing.recordset[0].investment_transaction_id, txn, securityId);
        return 'updated';
    } else {
        // INSERT new transaction
        await insertInvestmentTransaction(accountId, securityId, txn);
        return 'added';
    }
}

async function insertInvestmentTransaction(
    accountId: number,
    securityId: number | null,
    txn: InvestmentTransaction
): Promise<void> {
    await executeQuery(
        `INSERT INTO investment_transactions (
            account_id, security_id, plaid_investment_transaction_id,
            plaid_account_id, plaid_security_id,
            transaction_date, name, transaction_type, transaction_subtype,
            amount, price, quantity, fees, cancel_transaction_id,
            iso_currency_code, unofficial_currency_code
        )
        VALUES (
            $1, $2, $3,
            $4, $5,
            $6, $7, $8, $9,
            $10, $11, $12, $13, $14,
            $15, $16
        )`,
        [
            accountId,
            securityId,
            txn.investment_transaction_id,
            txn.account_id,
            txn.security_id || null,
            txn.date,
            txn.name,
            txn.type,
            txn.subtype,
            txn.amount,
            txn.price,
            txn.quantity,
            txn.fees,
            txn.cancel_transaction_id,
            txn.iso_currency_code,
            txn.unofficial_currency_code,
        ]
    );
}

async function updateInvestmentTransaction(
    investmentTransactionId: number,
    txn: InvestmentTransaction,
    securityId: number | null
): Promise<void> {
    await executeQuery(
        `UPDATE investment_transactions SET
            security_id = $1,
            transaction_date = $2, name = $3,
            transaction_type = $4, transaction_subtype = $5,
            amount = $6, price = $7, quantity = $8,
            fees = $9, cancel_transaction_id = $10,
            iso_currency_code = $11, unofficial_currency_code = $12,
            updated_at = now()
        WHERE investment_transaction_id = $13`,
        [
            securityId,
            txn.date,
            txn.name,
            txn.type,
            txn.subtype,
            txn.amount,
            txn.price,
            txn.quantity,
            txn.fees,
            txn.cancel_transaction_id,
            txn.iso_currency_code,
            txn.unofficial_currency_code,
            investmentTransactionId,
        ]
    );
}

// ============================================================================
// Mapping Helpers
// ============================================================================

async function getAccountMapping(itemId: number): Promise<Map<string, number>> {
    const accounts = await executeQuery<AccountMapping>(
        `SELECT account_id, plaid_account_id FROM accounts WHERE item_id = $1 AND is_active = true`,
        [itemId]
    );

    const map = new Map<string, number>();
    for (const acc of accounts.recordset) {
        map.set(acc.plaid_account_id, acc.account_id);
    }
    return map;
}

async function getSecurityMapping(): Promise<Map<string, number>> {
    const securities = await executeQuery<SecurityMapping>(
        `SELECT security_id, plaid_security_id FROM securities`
    );

    const map = new Map<string, number>();
    for (const sec of securities.recordset) {
        map.set(sec.plaid_security_id, sec.security_id);
    }
    return map;
}

// ============================================================================
// Cascade Archive Functions
// ============================================================================

/**
 * Archive all investment holdings and transactions for an item
 */
export async function archiveInvestmentsForItem(itemId: number, reason: string): Promise<void> {
    // Holdings
    await executeQuery(
        `UPDATE holdings h SET is_archived = true, archived_at = now(), archive_reason = $1
         FROM accounts a
         WHERE h.account_id = a.account_id AND a.item_id = $2 AND h.is_archived = false`,
        [reason, itemId]
    );

    // Transactions
    await executeQuery(
        `UPDATE investment_transactions t SET is_archived = true, archived_at = now(), archive_reason = $1
         FROM accounts a
         WHERE t.account_id = a.account_id AND a.item_id = $2 AND t.is_archived = false`,
        [reason, itemId]
    );
}

/**
 * Archive investment holdings and transactions for specific accounts
 */
export async function archiveInvestmentsForAccounts(accountIds: number[], reason: string): Promise<void> {
    if (accountIds.length === 0) return;
    

    await executeQuery(
        `UPDATE holdings SET is_archived = true, archived_at = now(), archive_reason = $1
         WHERE account_id = ANY($2::integer[]) AND is_archived = false`,
        [reason, accountIds]
    );

    await executeQuery(
        `UPDATE investment_transactions SET is_archived = true, archived_at = now(), archive_reason = $1
         WHERE account_id = ANY($2::integer[]) AND is_archived = false`,
        [reason, accountIds]
    );
}