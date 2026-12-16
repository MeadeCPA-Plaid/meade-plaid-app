import exportClient from '../export-client-data';
import { executeQuery } from '../shared/database';

const mockAppend = jest.fn();
jest.mock('archiver', () => ({
    ZipArchive: class {
        pipe() {}
        append = mockAppend;
        finalize() {}
    },
}));
jest.mock('../shared/auth', () => ({ requireAuth: () => ({}) }));
jest.mock('../shared/database', () => ({ executeQuery: jest.fn() }));

test('ZIP entries use fixed CSV headers and preserve sandbox account and bank visibility', async () => {
    const query = executeQuery as jest.Mock;
    query.mockResolvedValue({ recordset: [{ client_id: 1, item_id: 2, account_id: 3, unexpected_column: 'private' }] });
    const ctx: any = { log: Object.assign(jest.fn(), { error: jest.fn() }) };
    await exportClient(ctx, { method: 'GET', query: { clientUuid: 'example' } } as any);
    expect(ctx.res.status).toBe(200);
    expect(Buffer.isBuffer(ctx.res.body)).toBe(true);
    const headers = Object.fromEntries(mockAppend.mock.calls.map(([csv, { name }]) => {
        expect(csv).not.toContain('private');
        return [name.split('/').pop(), csv.split('\r\n')[0]];
    }));
    expect(headers).toEqual({
        'client_info.csv': 'First Name,Last Name,Business Name,Email,Phone Number,Account Type,State,Fiscal Year Start,Federal Tax Rate,State Tax Rate,Self-Employment Tax Rate,Income Type',
        'accounts.csv': 'Account ID,Account Name,Official Name,Type,Subtype,Mask (Last 4),Current Balance,Available Balance,Credit Limit,Status',
        'transactions.csv': 'Account ID,Account Name,Date,Merchant,Description,Amount,Currency,Pending,Category,Detailed Category,Verified,Manually Verified',
        'liabilities_credit.csv': 'Account ID,Account Name,Overdue,Last Payment Amount,Last Payment Date,Last Statement Balance,Last Statement Date,Minimum Payment,Next Payment Due',
        'liabilities_credit_aprs.csv': 'Account ID,Account Name,APR Type,APR %,Balance Subject to APR,Interest Charge Amount',
        'liabilities_student.csv': 'Account ID,Account Name,Loan Name,Origination Date,Original Principal,Interest Rate,Status,Outstanding Interest,Last Statement Balance,Last Statement Date,Overdue,Last Payment Amount,Last Payment Date,Next Payment Due',
        'liabilities_mortgage.csv': 'Account ID,Account Name,Loan Type,Origination Date,Original Principal,Maturity Date,Interest Rate,Rate Type,Escrow Balance,Last Statement Balance,Past Due,Last Payment Amount,Last Payment Date,Next Monthly Payment,Next Payment Due',
        'holdings.csv': 'Account ID,Account Name,Ticker,Security Name,Type,Quantity,Price,Value,Cost Basis,Currency',
        'investment_transactions.csv': 'Account ID,Account Name,Ticker,Security Name,Date,Description,Type,Subtype,Amount,Price,Quantity,Fees,Currency',
    });
    for (const [sql] of query.mock.calls) {
        if (sql.includes('FROM items WHERE')) expect(sql).not.toMatch(/is_archived|status IS DISTINCT FROM/);
        if (sql.includes('FROM accounts') || sql.includes('JOIN accounts')) expect(sql).not.toMatch(/is_active\s*=/);
    }
});
