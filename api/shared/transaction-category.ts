const PLAID_VERY_HIGH_CONFIDENCE = 0.99;

interface TransactionCategoryFields {
    manual_primary_category: string | null;
    plaid_primary_category: string | null;
    manual_detailed_category: string | null;
    plaid_detailed_category: string | null;
    manually_verified: boolean | null;
    plaid_confidence_score: number | string | null;
}

export function getTransactionCategory(row: TransactionCategoryFields) {
    const category = row.manual_primary_category ?? row.plaid_primary_category;
    const score = row.plaid_confidence_score;
    const verifiedByScore = score != null && Number(score) >= PLAID_VERY_HIGH_CONFIDENCE;
    const verified = category != null && (row.manually_verified === true || verifiedByScore);
    const manuallyVerified = row.manual_primary_category != null || row.manually_verified === true;

    return {
        category,
        detailedCategory: row.manual_detailed_category ?? row.plaid_detailed_category,
        verified: verified ? 'yes' : 'no',
        manuallyVerified: manuallyVerified ? 'yes' : 'no',
    };
}
