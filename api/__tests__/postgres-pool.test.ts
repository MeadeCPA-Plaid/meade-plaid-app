import { randomBytes } from 'crypto';
import { wrapKey } from '../shared/key-envelope';
import { Pool, types } from 'pg';
import { closePool, executeQuery, executeScalar, getPool } from '../shared/database';

jest.mock('pg', () => ({ ...jest.requireActual('pg'), Pool: jest.fn() }));

const query = jest.fn();
const end = jest.fn();

beforeEach(() => {
    jest.clearAllMocks();
    (Pool as unknown as jest.Mock).mockImplementation(() => ({ query, end, on: jest.fn() }));
});

afterEach(closePool);

it('binds the binary value and id separately and returns the affected-row count', async () => {
    const bytes = wrapKey(randomBytes(32), randomBytes(32), 'test-key');
    query.mockResolvedValue({ rows: [{ key_id: 1 }], fields: [{ name: 'key_id' }], rowCount: 1 });
    const sql = 'UPDATE encryption_keys SET key_value = $1 WHERE key_id = $2 RETURNING key_id';
    expect(await executeQuery(sql, [bytes, 1])).toEqual({
        recordset: [{ key_id: 1 }], recordsets: [[{ key_id: 1 }]], rowsAffected: [1], output: {},
    });
    expect(query).toHaveBeenCalledWith(sql, [bytes, 1]);
});

it('reuses one pool and creates a fresh one after shutdown', async () => {
    const [first, second] = await Promise.all([getPool(), getPool()]);
    expect(second).toBe(first);
    await closePool();
    expect(end).toHaveBeenCalledTimes(1);
    expect(await getPool()).not.toBe(first);
});

it('reads scalar values, including zero and an empty result', async () => {
    query.mockResolvedValueOnce({ rows: [{ count: 0 }], fields: [{}], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [], fields: [{}], rowCount: 0 });
    expect(await executeScalar('SELECT 0 AS count')).toBe(0);
    expect(await executeScalar('SELECT 0 WHERE false')).toBeNull();
});

it('preserves decimal numbers and UTC calendar dates used by handlers', () => {
    expect(types.getTypeParser(types.builtins.NUMERIC)('10.25')).toBe(10.25);
    expect(types.getTypeParser(types.builtins.DATE)('2026-03-08')).toEqual(new Date('2026-03-08T00:00:00Z'));
});

it('keeps values from PostgreSQL diagnostics out of the propagated error', async () => {
    query.mockRejectedValueOnce(Object.assign(new Error('confidential input'), { code: '23505' }));
    await expect(executeQuery('SELECT 1')).rejects.toEqual(new Error('PostgreSQL query failed (23505)'));
});
