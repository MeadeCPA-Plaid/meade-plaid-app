import type { TransactionRecord } from './transactions';

// Keep the screen rule in sync with api/shared/transaction-category.ts.
export const PLAID_VERY_HIGH_CONFIDENCE = 0.99;

type CategoryFields = Pick<TransactionRecord,
    'manual_primary_category' | 'plaid_primary_category' |
    'manually_verified' | 'plaid_confidence_score'
>;

export function getTransactionCategory(row: CategoryFields) {
    const category = row.manual_primary_category ?? row.plaid_primary_category;
    const manuallyVerified = row.manual_primary_category != null || row.manually_verified === true;
    const score = row.plaid_confidence_score;
    const verifiedByScore = score != null && Number(score) >= PLAID_VERY_HIGH_CONFIDENCE;
    const verified = category != null && (row.manually_verified === true || verifiedByScore);

    return { category, verified, manuallyVerified };
}
