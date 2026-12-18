/**
 * Transaction Types
 * 
 * TypeScript interfaces for transaction data used across frontend and API.
 * These types map to the transactions table schema and Plaid API responses.
 * 
 * @module types/transactions
 */


// ============================================================================
// Database Record Types
// ============================================================================

/**
 * Transaction record as stored in the database
 */
export interface TransactionRecord {
    transaction_id: number;
    transaction_date: string; // DATE format: YYYY-MM-DD
    merchant_name: string | null;
    original_description: string;
    merchant_logo_url: string | null;
    amount: number; // Positive = debit/expense, Negative = credit/income
    payment_channel: 'online' | 'in_store' | 'other' | null;
    pending: boolean;
    is_transfer: boolean;
    plaid_primary_category: string | null;
    plaid_detailed_category: string | null;
    plaid_confidence_score: number | string | null; // 0.00 to 1.00
    category_verified: boolean;      // True if HIGH/VERY_HIGH confidence OR manually verified
    manually_verified: boolean;      // True ONLY if CPA manually verified/changed
    manual_primary_category: string | null;   // CPA override (raw Plaid format)
    manual_detailed_category: string | null;  // CPA override (raw Plaid format)
}

/**
 * Transaction with related account and item details
 * Returned from list/get endpoints
 */
export type TransactionWithDetails = TransactionRecord;

// ============================================================================
// API Request/Response Types
// ============================================================================

/**
 * Transaction list query parameters
 */
export interface TransactionListParams {
    accountId?: number;
    itemId?: number;
    clientId?: number;
    startDate?: string; // YYYY-MM-DD
    endDate?: string;   // YYYY-MM-DD
    pending?: boolean;
    isTransfer?: boolean;
    uncategorized?: boolean;
    limit?: number;
    offset?: number;
}

/**
 * Response from GET /api/transactions
 */
export interface TransactionListResponse {
    transactions: TransactionWithDetails[];
    pagination: {
        total: number;
    };
}

/**
 * Result of a sync operation
 */
export interface TransactionSyncResult {
    success: boolean;
    transactions: {
        added: number;
        modified: number;
        removed: number;
    };
    error?: string;
}

/**
 * Response from POST /api/transactions/sync (bulk)
 */
export type BulkSyncResponse = Record<string, never>;

/**
 * Response from POST /api/transactions/refresh
 */
export type RefreshResponse = Record<string, never>;

// ============================================================================
// Category Types
// ============================================================================

/**
 * Plaid Personal Finance Category
 */
export interface PersonalFinanceCategory {
    primary: string;
    detailed: string;
    confidence_level: 'VERY_HIGH' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
}

/**
 * Primary categories from Plaid PFC taxonomy
 */
export type PlaidPrimaryCategory =
    | 'INCOME'
    | 'TRANSFER_IN'
    | 'TRANSFER_OUT'
    | 'LOAN_PAYMENTS'
    | 'BANK_FEES'
    | 'ENTERTAINMENT'
    | 'FOOD_AND_DRINK'
    | 'GENERAL_MERCHANDISE'
    | 'HOME_IMPROVEMENT'
    | 'MEDICAL'
    | 'PERSONAL_CARE'
    | 'GENERAL_SERVICES'
    | 'GOVERNMENT_AND_NON_PROFIT'
    | 'TRANSPORTATION'
    | 'TRAVEL'
    | 'RENT_AND_UTILITIES';

// ============================================================================
// CPA Alert Types
// ============================================================================

/**
 * Alert type for transactions needing CPA attention
 */
export type TransactionAlertType =
    | 'uncategorized'      // Low confidence, needs manual categorization
    | 'low_confidence'     // Medium confidence, might need review
    | 'large_amount'       // Large transaction, might need review
    | 'potential_transfer' // Detected as transfer, needs verification
    | 'modified'           // Recently modified, might need re-review
    | 'error';             // Sync error

/**
 * Transaction alert for CPA dashboard
 */
export interface TransactionAlert {
    transaction_id: number;
    alert_type: TransactionAlertType;
    transaction_date: string;
    amount: number;
    merchant_name: string | null;
    original_description: string;
    client_id: number;
    client_name?: string;
    confidence_score: number | null;
    suggested_category?: string;
}

// ============================================================================
// Utility Types
// ============================================================================

/**
 * Transaction amount sign convention
 * - Positive: Money out (expense/debit)
 * - Negative: Money in (income/credit)
 */
export type AmountDirection = 'expense' | 'income';

/**
 * Get the direction based on amount
 */
export function getAmountDirection(amount: number): AmountDirection {
    return amount > 0 ? 'expense' : 'income';
}

/**
 * Format amount for display (absolute value with direction indicator)
 */
export function formatTransactionAmount(amount: number, currencyCode = 'USD'): string {
    const formatter = new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: currencyCode,
    });
    const formatted = formatter.format(Math.abs(amount));
    return amount > 0 ? `-${formatted}` : `+${formatted}`;
}

/**
 * Check if a transaction needs CPA review based on confidence score
 * Scores at or above HIGH don't need review
 */
export function needsCategoryReview(
    confidenceScore: TransactionRecord['plaid_confidence_score'],
    categoryVerified: boolean
): boolean {
    if (categoryVerified) return false;
    if (confidenceScore === null) return true;
    return Number(confidenceScore) < 0.80; // Below HIGH threshold
}