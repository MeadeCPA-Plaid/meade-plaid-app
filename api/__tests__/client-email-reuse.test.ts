/** @jest-environment ./__tests__/postgres-environment.cjs */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import clients from '../clients';
import { closePool } from '../shared/database';

jest.mock('../shared/auth', () => ({ requireAuth: () => ({}) }));
jest.mock('pg', () => ({ ...jest.requireActual('pg'), Pool: jest.fn() }));

declare const testDb: PGlite;
const db = testDb;
const schemaFile = (file: string) => readFileSync(resolve(__dirname, '../../database', file), 'utf8');
const client = {
    first_name: 'Test', last_name: 'Client', email: 'Example@example.org',
    account_type: 'individual', fiscal_year_start_date: '2026-01-01', state: 'IL',
};

async function request(method: string, body?: object, id?: number) {
    const context: any = { log: Object.assign(jest.fn(), { error: jest.fn() }) };
    await clients(context, { method, body, params: { id: id?.toString() } } as any);
    return context.res;
}

const query = jest.fn((sql: string, params: unknown[]) => db.query(sql, params));

beforeAll(async () => {
    jest.mocked(Pool).mockImplementation(() => ({ query, on: jest.fn(), end: jest.fn() } as any));
    await db.exec(schemaFile('schema/postgres-draft.sql'));
}, 30000);

afterAll(closePool);

it.each(['fresh schema', 'migrated schema'])('archives and re-creates a client using the %s', async mode => {
    if (mode === 'migrated schema') {
        await db.exec('CREATE SCHEMA migrated; SET search_path TO migrated');
        await db.exec(schemaFile('schema/postgres-draft.sql'));
        await db.exec('DROP INDEX uq_clients_email_active; CREATE UNIQUE INDEX uq_clients_email ON clients (email)');
        const migration = schemaFile('migrations/002_client_email_reuse.sql');
        await db.exec(migration);
        await db.exec(migration);
    }
    const body = { ...client, email: mode.replace(' ', '.') + '@example.org' };
    const original = await request('POST', body);
    expect(original.status).toBe(201);
    const id = original.body.client_id;

    const duplicate = await request('POST', { ...body, email: body.email.toUpperCase() });
    expect(duplicate).toMatchObject({ status: 409, body: {
        error: 'A client with this email already exists', existing_client_id: id,
    } });

    expect((await request('DELETE', undefined, id)).status).toBe(200);
    const replacement = await request('POST', body);
    expect(replacement.status).toBe(201);
    expect(replacement.body.client_id).not.toBe(id);
    expect((await db.query('SELECT client_id, is_archived FROM clients WHERE email = $1 ORDER BY client_id',
        [body.email])).rows).toEqual([
        { client_id: id, is_archived: true },
        { client_id: replacement.body.client_id, is_archived: false },
    ]);
});

it.each([
    ['POST', 'A client with this email already exists'],
    ['PUT', 'Another client with this email already exists'],
])('returns the duplicate-email message when a competing write beats %s', async (method, error) => {
    const original = await request('POST', { ...client, email: method.toLowerCase() + '@example.org' });
    expect(original.status).toBe(201);
    const email = 'race.' + method.toLowerCase() + '@example.org';
    // Insert a competing row after the handler reads the available email, before its write.
    query.mockImplementation(async (sql, params) => {
        const result = await db.query(sql, params);
        if (sql.includes('FROM clients WHERE email =')) {
            await db.query(`INSERT INTO clients (email, first_name, last_name, account_type, fiscal_year_start_date, state)
                VALUES ($1, $2, $3, $4, $5, $6)`, [email, client.first_name, client.last_name,
                client.account_type, client.fiscal_year_start_date, client.state]);
        }
        return result;
    });
    try {
        const response = await request(method, { ...client, email }, original.body.client_id);
        expect(response).toMatchObject({ status: 409, body: { error } });
    } finally {
        query.mockImplementation((sql, params) => db.query(sql, params));
    }
});
