import { getTransactionCategory } from './transaction-category';

const plaidRow = {
    plaid_primary_category: 'TRAVEL',
    manual_primary_category: null,
    manually_verified: false,
    plaid_confidence_score: null,
};

test.each([
    [0.99, true],
    ['0.9900', true],
    [0.95, false],
    [0.92, false],
    [0.40, false],
    [null, false],
] as const)('Plaid score %s gives verified=%s', (score, verified) => {
    expect(getTransactionCategory({ ...plaidRow, plaid_confidence_score: score }))
        .toEqual({ category: 'TRAVEL', verified, manuallyVerified: false });
});

test.each([0.40, 0.99])('a saved staff pick takes priority at score %s', score => {
    expect(getTransactionCategory({
        ...plaidRow,
        plaid_confidence_score: score,
        manual_primary_category: 'INCOME',
        manually_verified: true,
    })).toEqual({ category: 'INCOME', verified: true, manuallyVerified: true });
});

test.each([[0.40, false], [0.99, true]] as const)(
    'a manual category counts as manual even without the flag at score %s', (score, verified) => {
        expect(getTransactionCategory({
            ...plaidRow,
            plaid_confidence_score: score,
            manual_primary_category: 'INCOME',
        })).toEqual({ category: 'INCOME', verified, manuallyVerified: true });
    }
);

test('staff can verify the Plaid category even without a score', () => {
    expect(getTransactionCategory({ ...plaidRow, manually_verified: true }))
        .toEqual({ category: 'TRAVEL', verified: true, manuallyVerified: true });
});

test('verification requires a category', () => {
    expect(getTransactionCategory({
        ...plaidRow,
        plaid_primary_category: null,
        plaid_confidence_score: 0.99,
        manually_verified: true,
    })).toEqual({ category: null, verified: false, manuallyVerified: true });
});
