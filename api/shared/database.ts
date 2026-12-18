import { Pool, types, defaults } from 'pg';

let pool: Pool | null = null;

// Match the numeric and UTC calendar-date values consumed by existing handlers.
defaults.parseInputDatesAsUTC = true;
types.setTypeParser(types.builtins.NUMERIC, Number);
types.setTypeParser(types.builtins.DATE, value => new Date(value + 'T00:00:00.000Z'));

export async function getPool(): Promise<Pool> {
    if (!pool) {
        // pg reads PGHOST, PGPORT, PGDATABASE, PGUSER and PGPASSWORD itself.
        pool = new Pool({ max: 10, idleTimeoutMillis: 30_000 });
        pool.on('error', () => console.error('Idle PostgreSQL connection failed'));
    }
    return pool;
}

export async function executeQuery<T = any>(query: string, params: unknown[] = []) {
    const db = await getPool();
    try {
        const result = await db.query(query, params);
        const recordset = result.rows as T[];
        return {
            recordset,
            recordsets: result.fields.length ? [recordset] : [],
            output: {},
            rowsAffected: [result.rowCount ?? 0],
        };
    } catch (err) {
        // PostgreSQL diagnostics can include the offending input or an entire row.
        const { code, constraint } = err as { code?: string; constraint?: string };
        if (!code || !/^[0-9A-Z]{5}$/.test(code)) {
            throw new Error('PostgreSQL query failed');
        }
        // Only schema metadata is needed to distinguish conflicting unique indexes.
        throw Object.assign(new Error(`PostgreSQL query failed (${code})`), { code, constraint });
    }
}

export async function executeScalar<T = any>(query: string, params: unknown[] = []): Promise<T | null> {
    const { recordset } = await executeQuery<Record<string, T>>(query, params);
    return recordset.length ? Object.values(recordset[0])[0] : null;
}

export async function closePool(): Promise<void> {
    const current = pool;
    pool = null;
    await current?.end();
}
