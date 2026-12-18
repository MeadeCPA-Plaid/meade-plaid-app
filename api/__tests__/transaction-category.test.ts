import { getTransactionCategory } from '../shared/transaction-category';

const plaidRow = {
    manual_primary_category: null,
    manual_detailed_category: null,
    plaid_primary_category: 'FOOD_AND_DRINK',
    plaid_detailed_category: 'FOOD_AND_DRINK_COFFEE',
    manually_verified: false,
    plaid_confidence_score: null,
};

test.each([
    [0.99, 'yes'], ['0.9900', 'yes'], [0.9899, 'no'],
    [0.92, 'no'], [0.40, 'no'], [null, 'no'],
] as const)('Plaid score %s gives Verified = %s', (score, verified) => {
    expect(getTransactionCategory({ ...plaidRow, plaid_confidence_score: score })).toEqual({
        category: plaidRow.plaid_primary_category,
        detailedCategory: plaidRow.plaid_detailed_category,
        verified,
        manuallyVerified: 'no',
    });
});

test.each([
    [0.40, true, 'yes'], [0.40, false, 'no'], [0.99, false, 'yes'],
] as const)('staff pick overrides Plaid at %s with manually_verified = %s', (score, flag, verified) => {
    expect(getTransactionCategory({
        ...plaidRow,
        manual_primary_category: 'TRAVEL',
        manual_detailed_category: 'TRAVEL_FLIGHTS',
        manually_verified: flag,
        plaid_confidence_score: score,
    })).toEqual({ category: 'TRAVEL', detailedCategory: 'TRAVEL_FLIGHTS', verified, manuallyVerified: 'yes' });
});

test('staff verification works with only a Plaid category', () => {
    expect(getTransactionCategory({ ...plaidRow, manually_verified: true })).toEqual({
        category: plaidRow.plaid_primary_category,
        detailedCategory: plaidRow.plaid_detailed_category,
        verified: 'yes',
        manuallyVerified: 'yes',
    });
});

test('verification still requires a primary category when both verification signals are present', () => {
    expect(getTransactionCategory({
        ...plaidRow,
        plaid_primary_category: null,
        plaid_detailed_category: null,
        plaid_confidence_score: 0.99,
        manually_verified: true,
    })).toEqual({ category: null, detailedCategory: null, verified: 'no', manuallyVerified: 'yes' });
});
