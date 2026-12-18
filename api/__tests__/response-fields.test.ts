import clients from '../clients';
import items from '../items';
import { buildBlobPath } from '../shared/storage';
import clientItems from '../client-items';
import documents from '../documents';
import investments from '../investments';
import investmentsSync from '../investments-sync';
import { syncInvestmentsForItem } from '../shared/investments-sync-service';
import liabilities from '../liabilities';
import sessions from '../link-sessions';
import link from '../plaid-link-token';
import transactions from '../transactions';
import sync from '../transactions-sync';
import webhook from '../plaid-webhook';
import sandbox from '../sandbox-test';
import { executeQuery } from '../shared/database';
import { getItemsWithPendingSyncUpdates } from '../shared/transaction-sync-service';
import { AzureFunction } from '@azure/functions';

jest.mock('../shared/auth', () => ({ requireAuth: () => ({}), getStaffIdentity: () => 'test' }));
jest.mock('../shared/database', () => ({ executeQuery: jest.fn() }));
jest.mock('../shared/storage', () => ({
    buildBlobPath: jest.requireActual('../shared/storage').buildBlobPath,
    verifyBlobExists: () => ({ exists: true, sizeBytes: 5 }),
    readBlobHead: () => Buffer.from('%PDF-'),
    computeBlobSha256: () => 'a'.repeat(64),
}));
jest.mock('../shared/archive-item', () => ({
    plaidWarning: jest.requireActual('../shared/archive-item').plaidWarning,
    archiveItem: () => ({ found: true, plaidRemoval: 'removed' }),
}));
jest.mock('../shared/encryption', () => ({ decrypt: jest.fn() }));
jest.mock('../shared/plaid-client', () => ({
    sandboxResetLogin: jest.fn(),
    getPlaidClient: () => ({ sandboxItemResetLogin: jest.fn() }),
    createLinkToken: () => ({ hosted_link_url: 'example', expiration: 'tomorrow', link_token: 'internal' }),
}));
jest.mock('../shared/webhook-verification', () => ({ verifyPlaidWebhook: jest.fn() }));
jest.mock('../shared/investments-sync-service', () => ({ syncInvestmentsForItem: jest.fn(() => ({ success: true })) }));
jest.mock('../shared/transaction-sync-service', () => ({
    syncTransactionsForItem: () => ({ success: true, added: 2, modified: 1, removed: 0 }),
    getItemsWithPendingSyncUpdates: jest.fn(),
    refreshTransactions: () => ({ success: true }),
}));

const query = executeQuery as jest.Mock;
const id = '15555555-5555-4555-8555-555555555555';

function fixture(fields: string) {
    return { ...Object.fromEntries(fields.split(' ').map(key => [key, 1])), unexpected_column: 'private' };
}

function rows(...records: object[]) {
    query.mockResolvedValueOnce({ recordset: records, rowsAffected: [1] });
}

async function call(handler: AzureFunction, method = 'GET', params = {}, filters = {}, body = {}) {
    const ctx: any = { log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }) };
    await handler(ctx, { method, params, query: filters, body, headers: {} } as any);
    expect(ctx.res.status).toBeGreaterThanOrEqual(200);
    expect(ctx.res.status).toBeLessThan(300);
    return ctx.res.body;
}

function keys(value: object, fields: string) {
    expect(Object.keys(value).sort()).toEqual(fields.split(' ').sort());
}

beforeEach(() => query.mockReset());
afterEach(() => jest.restoreAllMocks());

test('client list and detail have separate field contracts', async () => {
    const list = 'client_id first_name last_name business_name email phone_number account_type item_count items_needing_attention';
    const detail = 'client_id client_uuid first_name last_name business_name email phone_number account_type fiscal_year_start_date state';
    rows(fixture(list + ' ' + detail));
    const body = await call(clients);
    keys(body, 'clients');
    keys(body.clients[0], list);
    rows(fixture(detail));
    keys(await call(clients, 'GET', { id: '1' }), detail);
});

test('client create and update', async () => {
    rows();
    rows(fixture('client_id client_uuid'));
    const input = { first_name: 'A', last_name: 'B', email: 'example@example.invalid', account_type: 'personal', fiscal_year_start_date: '2025-01-01', state: 'IL' };
    expect(await call(clients, 'POST', {}, {}, input)).toStrictEqual({ client_id: 1, message: 'Client created successfully' });
    rows({ client_id: 1 });
    rows();
    expect(await call(clients, 'PUT', { id: '1' }, {}, { state: 'IL' })).toStrictEqual({ message: 'Client updated successfully' });
});

test('successful archives return the original message', async () => {
    rows({ client_id: 1 });
    rows();
    rows();
    expect(await call(clients, 'DELETE', { id: '1' })).toEqual({ message: 'Client and all related data deleted successfully' });
    expect(await call(items, 'DELETE', { id: '1' })).toEqual({ message: 'Item and all related data deleted successfully' });
});

test('document confirmation returns the original message for new and duplicate files', async () => {
    const filename = 'test.pdf';
    const body = { docId: id, clientUuid: id, taxYear: 2025, filename,
        blobPath: buildBlobPath(id, 2025, id, filename), sha256Hash: 'a'.repeat(64) };
    rows({ client_id: 1 });
    rows();
    rows();
    rows();
    rows();
    expect(await call(documents, 'POST', {}, {}, body)).toEqual({ message: 'Document recorded successfully' });
    rows({ client_id: 1 });
    rows();
    const existingDoc = { doc_id: id, filename, uploaded_at: '2025-01-01' };
    rows({ ...existingDoc, unexpected_column: 'private' });
    expect(await call(documents, 'POST', {}, {}, body)).toStrictEqual({
        duplicate: true, existingDoc, message: 'This file was already uploaded for this client and tax year',
    });
});

test('bank connections and active accounts', async () => {
    const item = 'item_id institution_name status last_error_code last_error_message consent_expiration_time has_sync_updates transactions_last_successful_update created_at plaid_item_id';
    const account = 'account_id account_name official_name account_type account_subtype current_balance available_balance';
    rows({ client_id: 1 });
    rows({ ...fixture(item), plaid_item_id: 'example-identifier' });
    rows({ ...fixture(account), item_id: 1 });
    const result = await call(clientItems, 'GET', { clientId: '1' });
    keys(result, 'items');
    keys(result.items[0], item + ' accounts');
    expect(result.items[0].plaid_item_id).toBe('example-iden');
    keys(result.items[0].accounts[0], account);
    expect(query.mock.calls[0][0]).not.toContain('is_archived');
    expect(query.mock.calls[1][0]).toContain('is_archived = false');
    expect(query.mock.calls[1][0]).not.toContain("status IS DISTINCT FROM");
    expect(query.mock.calls[2][0]).toContain('AND is_active = true');
});

test('document list and single-document lookup', async () => {
    const doc = 'doc_id filename tax_year uploaded_at';
    rows({ ...fixture(doc), also_in_years: '2023' });
    const result = await call(documents, 'GET', {}, { clientUuid: id });
    keys(result, 'documents');
    keys(result.documents[0], doc + ' also_in_years');
    rows(fixture(doc));
    expect(await call(documents, 'GET', { docId: id })).toEqual({});
});

test('link session history', async () => {
    rows(fixture('last_session_status created_at'));
    const result = await call(sessions);
    keys(result, 'linkTokens');
    keys(result.linkTokens[0], 'last_session_status created_at');
});

test.each([false, true])('hosted link with update mode %s', async update => {
    jest.replaceProperty(process, 'env', { ...process.env, PLAID_REDIRECT_URI_BASE: 'https://example.invalid' });
    rows({ client_id: 1, plaid_user_id: 'existing' });
    if (update) rows(fixture('item_id'));
    rows();
    keys(await call(link, 'POST', {}, {}, { clientId: 1, itemId: update ? 2 : undefined }), 'hostedLinkUrl expiresAt');
});

test.each([false, true])('missing redirect base rejects hosted link with update mode %s', async update => {
    jest.replaceProperty(process, 'env', { ...process.env });
    delete process.env.PLAID_REDIRECT_URI_BASE;
    rows({ client_id: 1, plaid_user_id: 'existing' });
    const ctx: any = { log: Object.assign(jest.fn(), { error: jest.fn() }) };
    await link(ctx, {
        method: 'POST',
        body: { clientId: 1, itemId: update ? 2 : undefined },
        headers: { origin: 'https://example.invalid', referer: 'https://example.invalid/page' },
    } as any);
    expect(ctx.res.status).toBe(500);
    expect(JSON.stringify(ctx.log.error.mock.calls)).toContain('PLAID_REDIRECT_URI_BASE is required');
});

test('transactions, pagination, detail, and category actions', async () => {
    const fields = 'transaction_id transaction_date merchant_name original_description merchant_logo_url amount pending payment_channel is_transfer plaid_primary_category plaid_detailed_category plaid_confidence_score category_verified manually_verified manual_primary_category manual_detailed_category';
    rows({ total: 1 });
    rows(fixture(fields));
    const result = await call(transactions);
    keys(result, 'transactions pagination');
    keys(result.pagination, 'total');
    keys(result.transactions[0], fields);
    rows(fixture(fields));
    expect(await call(transactions, 'GET', { id: '1' })).toEqual({});
    for (const action of ['categorize', 'verify']) {
        rows(fixture(fields));
        rows();
        expect(await call(transactions, 'PUT', { id: '1', action }, {}, { primary_category: 'A', detailed_category: 'B' })).toEqual({});
    }
});

test('investment data, including option and security details', async () => {
    const holding = 'holding_id account_id quantity institution_price institution_price_as_of institution_value cost_basis vested_quantity vested_value';
    const security = 'ticker_symbol is_cash_equivalent close_price close_price_as_of sector industry';
    const option = 'underlying_ticker contract_type strike_price expiration_date';
    const transaction = 'investment_transaction_id account_id transaction_date name transaction_type transaction_subtype amount price quantity fees';
    rows({ ...fixture(holding + ' ' + security + ' security_name security_type'), option_contract: JSON.stringify(fixture(option)) });
    rows(fixture(transaction + ' security_id security_name security_type ticker_symbol'));
    const result = await call(investments, 'GET', {}, { accountId: '1' });
    keys(result, 'holdings transactions');
    keys(result.holdings[0], holding + ' security');
    keys(result.holdings[0].security, security + ' type name option_contract');
    keys(result.holdings[0].security.option_contract, option);
    keys(result.transactions[0], transaction + ' security');
    keys(result.transactions[0].security, 'name type ticker_symbol');
});

test('liabilities and nested APR rows', async () => {
    const credit = 'account_id account_name is_overdue current_balance minimum_payment_amount next_payment_due_date last_payment_amount last_payment_date last_statement_balance last_statement_issue_date';
    const apr = 'apr_percentage apr_type balance_subject_to_apr interest_charge_amount';
    const student = 'account_id loan_name account_name is_overdue account_number current_balance interest_rate_percentage next_payment_due_date minimum_payment_amount loan_status_type repayment_plan_type outstanding_interest_amount expected_payoff_date ytd_interest_paid ytd_principal_paid origination_date origination_principal_amount guarantor';
    const mortgage = 'account_id past_due_amount current_late_fee account_name loan_type_description account_number current_balance next_monthly_payment next_payment_due_date interest_rate_percentage interest_rate_type loan_term maturity_date escrow_balance last_payment_amount last_payment_date origination_principal_amount origination_date has_pmi has_prepayment_penalty ytd_interest_paid ytd_principal_paid property_address_street property_address_city property_address_region property_address_postal_code';
    for (const fields of [credit + ' credit_liability_id', apr, student, mortgage]) rows(fixture(fields));
    const result = await call(liabilities, 'GET', {}, { accountId: '1' });
    keys(result, 'credit student mortgage');
    keys(result.credit[0], credit + ' aprs');
    keys(result.credit[0].aprs[0], apr);
    keys(result.student[0], student);
    keys(result.mortgage[0], mortgage);
});

test('sync and refresh acknowledgments', async () => {
    expect(await call(sync, 'POST', { itemId: '1' })).toEqual({ success: true, transactions: { added: 2, modified: 1, removed: 0 } });
    expect(await call(sync, 'POST', { action: 'refresh', itemId: '1' })).toEqual({});
    for (const items of [[], [{ item_id: 1 }]]) {
        (getItemsWithPendingSyncUpdates as jest.Mock).mockResolvedValueOnce(items);
        expect(await call(sync, 'POST')).toEqual({});
    }
    rows({ status: 'active' });
    expect(await call(investmentsSync, 'POST', { itemId: '1' })).toEqual({});
});

test.each(['PRODUCTS_NOT_SUPPORTED', 'ADDITIONAL_CONSENT_REQUIRED', 'PRODUCT_NOT_READY'])(
    'manual investments sync reports unavailable for %s', async code => {
        rows({ status: 'active' });
        (syncInvestmentsForItem as jest.Mock).mockResolvedValueOnce({ success: false, error: code });
        expect(await call(investmentsSync, 'POST', { itemId: '1' })).toEqual({
            available: false, message: 'Investment data is not available.', code,
        });
    }
);

test('webhook acknowledges new and duplicate events', async () => {
    const event = { webhook_type: 'TEST', webhook_code: 'TEST' };
    rows();
    rows({ log_id: 1 });
    rows();
    expect(await call(webhook, 'POST', {}, {}, event)).toEqual({});
    rows({ log_id: 1 });
    expect(await call(webhook, 'POST', {}, {}, event)).toEqual({});
});

test('health and sandbox diagnostic acknowledgments', async () => {
    expect(await call(require('../ping/index.js'))).toEqual({ ok: true });
    const previous = process.env.PLAID_ENV;
    process.env.PLAID_ENV = 'sandbox';
    try {
        rows({ item_id: 1 });
        expect(await call(sandbox, 'POST', {}, {}, { test: 'reset-login', itemId: 1 })).toEqual({});
    } finally {
        if (previous === undefined) delete process.env.PLAID_ENV;
        else process.env.PLAID_ENV = previous;
    }
});
