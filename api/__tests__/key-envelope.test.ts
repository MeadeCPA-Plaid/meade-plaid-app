import crypto from 'crypto';
import fs from 'fs';
import { executeQuery, getPool } from '../shared/database';
import { rotateKey, rewrapAllKeys } from '../shared/encryption';
import { loadMasterKey, readMasterKeyFile, unwrapKey, wrapKey } from '../shared/key-envelope';

jest.mock('../shared/database');
const master = crypto.randomBytes(32);
const nextMaster = crypto.randomBytes(32);
const dataKey = crypto.randomBytes(32);
const name = 'plaid_access_token_v1';
const originalPath = process.env.MASTER_KEY_FILE;

afterEach(() => {
    jest.restoreAllMocks();
    if (originalPath === undefined) delete process.env.MASTER_KEY_FILE;
    else process.env.MASTER_KEY_FILE = originalPath;
});

test('requires a configured, readable base64 file with exactly 32 decoded bytes', () => {
    delete process.env.MASTER_KEY_FILE;
    expect(loadMasterKey).toThrow('MASTER_KEY_FILE must be set');
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('private details'); });
    expect(() => readMasterKeyFile('missing')).toThrow(/^Cannot read master key file$/);
    read.mockReturnValue(crypto.randomBytes(31).toString('base64'));
    expect(() => readMasterKeyFile('short')).toThrow('exactly 32 bytes');
    read.mockReturnValue(master.toString('base64') + '!');
    expect(() => readMasterKeyFile('invalid')).toThrow(/^Master key file contains invalid base64$/);
});

test('accepts whitespace throughout the file and caches the startup key', () => {
    const base64 = master.toString('base64');
    const read = jest.spyOn(fs, 'readFileSync').mockReturnValue(base64.slice(0, 10) + ' \t' + base64.slice(10) + '\n');
    process.env.MASTER_KEY_FILE = 'master';
    jest.isolateModules(() => {
        const { loadMasterKey } = require('../shared/key-envelope');
        expect(loadMasterKey().equals(master)).toBe(true);
        expect(loadMasterKey().equals(master)).toBe(true);
    });
    expect(read.mock.calls.filter(([path]) => path === 'master')).toHaveLength(1);
});

test('versioned envelopes authenticate the data key and its name', () => {
    const sealed = wrapKey(dataKey, master, name);
    expect(sealed).toHaveLength(61);
    expect(sealed[0]).toBe(1);
    expect(unwrapKey(sealed, master, name).equals(dataKey)).toBe(true);
    expect(wrapKey(dataKey, master, name).equals(sealed)).toBe(false);
    expect(() => unwrapKey(sealed, nextMaster, name)).toThrow();
    expect(() => unwrapKey(sealed, master, 'renamed')).toThrow();
    for (const index of [0, 1, 13, 29]) {
        const corrupt = Buffer.from(sealed);
        corrupt[index] ^= 1;
        expect(() => unwrapKey(corrupt, master, name)).toThrow();
    }
});

test('rotateKey sends only the authenticated envelope to the database', async () => {
    process.env.MASTER_KEY_FILE = 'master';
    jest.spyOn(fs, 'readFileSync').mockReturnValue(master.toString('base64'));
    const random = jest.spyOn(crypto, 'randomBytes').mockImplementationOnce(() => Buffer.from(dataKey));
    const db = jest.mocked(executeQuery);
    db.mockResolvedValue({ recordset: [{ key_id: 42 }], recordsets: [], output: {}, rowsAffected: [1] });
    expect(await rotateKey(name, 'previous')).toBe(42);
    expect(random.mock.calls[0]).toEqual([32]);
    const params = db.mock.calls[0][1]!;
    const sealed = params[1] as Buffer;
    expect(params).toHaveLength(2);
    expect(params[0]).toBe(name);
    expect(sealed.includes(dataKey)).toBe(false);
    expect(unwrapKey(sealed, master, name).equals(dataKey)).toBe(true);
    expect(db.mock.calls[1][1]).toEqual(['previous']);
});

test.each(['success', 'bad source', 'bad stored result'])('transactional master rotation: %s', async scenario => {
    jest.spyOn(fs, 'readFileSync').mockImplementation(path => (path === 'old' ? master : nextMaster).toString('base64'));
    const keys = [dataKey, crypto.randomBytes(32)];
    const initial = keys.map((key, i) => ({
        key_id: i + 1, key_name: 'key-' + i, is_active: i === 0,
        key_value: wrapKey(key, master, 'key-' + i),
    }));
    if (scenario === 'bad source') initial[1].key_value[60] ^= 1;
    let committed = initial;
    let pending = initial.slice();
    const query = jest.fn(async (sql: string, params?: [Buffer, number]) => {
        if (sql === 'BEGIN') pending = committed.slice();
        else if (sql === 'LOCK TABLE encryption_keys IN SHARE ROW EXCLUSIVE MODE') return;
        else if (sql.startsWith('SELECT')) return { rows: pending.slice() };
        else if (sql.startsWith('UPDATE') && params) {
            const [wrapped, id] = params;
            const row = { ...pending[id - 1], key_value: Buffer.from(wrapped) };
            if (scenario === 'bad stored result' && id === 2) row.key_value[60] ^= 1;
            pending[id - 1] = row;
            return { rows: [row] };
        } else if (sql === 'COMMIT') committed = pending;
        else if (sql === 'ROLLBACK') pending = committed.slice();
        else throw new Error('Unexpected query');
        return;
    });
    const release = jest.fn();
    jest.mocked(getPool).mockResolvedValue({ connect: async () => ({ query, release }) } as any);
    const rotation = rewrapAllKeys('old', 'new');
    if (scenario === 'success') {
        await rotation;
        for (const [i, row] of committed.entries()) {
            expect(unwrapKey(row.key_value, nextMaster, row.key_name).equals(keys[i])).toBe(true);
            expect(() => unwrapKey(row.key_value, master, row.key_name)).toThrow();
        }
    } else {
        await expect(rotation).rejects.toThrow('Master key rotation failed');
        expect(query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(true);
        expect(query).toHaveBeenLastCalledWith('ROLLBACK');
        expect(query).not.toHaveBeenCalledWith('COMMIT');
        expect(committed).toBe(initial);
    }
    expect(release).toHaveBeenCalled();
});
