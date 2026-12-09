import { createHash, randomBytes, randomUUID } from 'crypto';
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink } from 'fs/promises';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { Readable } from 'stream';
import { createApp } from '../server';
import { verifyAccessAssertion } from '../shared/auth';
import { executeQuery } from '../shared/database';
import {
    buildBlobPath, checkDocumentStorage, computeBlobSha256, deleteBlob, generateUploadUrl,
    readBlobHead, signedUploadPath, storeUpload, verifyBlobExists,
} from '../shared/storage';

jest.mock('../shared/auth', () => ({ ...jest.requireActual('../shared/auth'), verifyAccessAssertion: jest.fn() }));
jest.mock('../shared/database', () => ({ executeQuery: jest.fn() }));

const email = 'test@example.org';
const client = randomUUID();
const pdf = Buffer.from('%PDF-test');
const signed = { 'Cf-Access-Jwt-Assertion': 'test' };
const oldEnv = process.env;
let root: string;
let base: string;
let server: Server;
let id: string;
let relative: string;

beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'document-storage-'));
    process.env = { ...oldEnv, DOCUMENT_STORAGE_DIR: root, UPLOAD_SIGNING_KEY: randomBytes(32).toString('hex') };
    jest.mocked(verifyAccessAssertion).mockImplementation(async token => token === 'test'
        ? { userId: email, userDetails: email, userRoles: [], identityProvider: 'test' } : null);
    server = createApp(root).listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
    server.closeIdleConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    process.env = oldEnv;
    await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
    id = randomUUID();
    relative = buildBlobPath(client, 2025, id, 'test.pdf');
    jest.mocked(executeQuery).mockReset();
});

test('startup requires a signing key and writable directory', async () => {
    checkDocumentStorage();
    const key = process.env.UPLOAD_SIGNING_KEY;
    delete process.env.UPLOAD_SIGNING_KEY;
    expect(checkDocumentStorage).toThrow('UPLOAD_SIGNING_KEY');
    process.env.UPLOAD_SIGNING_KEY = key;
    process.env.DOCUMENT_STORAGE_DIR = path.join(root, 'missing');
    expect(checkDocumentStorage).toThrow('DOCUMENT_STORAGE_DIR');
    process.env.DOCUMENT_STORAGE_DIR = root;
    await chmod(root, 0o500);
    try { expect(checkDocumentStorage).toThrow('DOCUMENT_STORAGE_DIR'); }
    finally { await chmod(root, 0o700); }
});

test('traversal, absolute paths and symlinked directories or files are rejected', async () => {
    for (const bad of ['../private', '/etc/passwd', relative + '/../../other', relative + '\\..\\x']) {
        await expect(verifyBlobExists(bad)).rejects.toThrow();
    }
    await storeUpload(relative, Readable.from([pdf]));
    const link = buildBlobPath(client, 2025, randomUUID(), 'link.txt');
    await symlink(path.join(root, relative), path.join(root, link));
    await expect(readBlobHead(link)).rejects.toThrow();
    const otherClient = randomUUID();
    await symlink(root, path.join(root, 'clients', otherClient));
    const escape = buildBlobPath(otherClient, 2025, id, 'a.pdf');
    await expect(storeUpload(escape, Readable.from([pdf]))).rejects.toThrow();
});

test('PUT requires Access and a valid unexpired signature bound to the path', async () => {
    const { uploadUrl, expiresAt } = generateUploadUrl(relative);
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(899000);
    const url = new URL(uploadUrl, base);
    expect((await fetch(url, { method: 'PUT' })).status).toBe(401);
    for (const [key, value] of [['signature', '0'.repeat(64)], ['path', relative + 'x']]) {
        const bad = new URL(url);
        bad.searchParams.set(key, value);
        expect((await fetch(bad, { method: 'PUT', headers: signed })).status).toBe(403);
    }
    const now = jest.spyOn(Date, 'now').mockReturnValue(expiresAt.getTime());
    try { expect(signedUploadPath(Object.fromEntries(url.searchParams))).toBeUndefined(); }
    finally { now.mockRestore(); }
});

test('stream limit removes partially written data and permits retry', async () => {
    process.env.UPLOAD_MAX_BYTES = '8';
    try {
        await expect(storeUpload(relative, Readable.from([Buffer.alloc(7), Buffer.alloc(2)])))
            .rejects.toMatchObject({ status: 413 });
        const { uploadUrl } = generateUploadUrl(relative);
        expect((await fetch(base + uploadUrl, { method: 'PUT', body: '123456789', headers: signed })).status).toBe(413);
        expect((await readdir(path.join(root, path.dirname(relative)))).filter(n => n.includes(id) || n.endsWith('.part'))).toEqual([]);
    } finally { delete process.env.UPLOAD_MAX_BYTES; }
    await storeUpload(relative, Readable.from([pdf]));
});

test('simultaneous uploads publish one private file, and the link stays consumed after rejection', async () => {
    const { uploadUrl } = generateUploadUrl(relative);
    const put = () => fetch(base + uploadUrl, { method: 'PUT', body: pdf, headers: signed });
    const results = await Promise.all([put(), put()]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await stat(path.join(root, relative))).mode & 0o777).toBe(0o600);
    expect(await readBlobHead(relative, 4)).toEqual(Buffer.from('%PDF'));
    expect(await computeBlobSha256(relative)).toBe(createHash('sha256').update(pdf).digest('hex'));
    await deleteBlob(relative);
    expect(await verifyBlobExists(relative)).toEqual({ exists: false });
    expect((await put()).status).toBe(409);
});

test('download uses the stored path and archive preserves bytes, actor and timestamp', async () => {
    let archived = false;
    let clientArchived = false;
    const db = jest.mocked(executeQuery);
    db.mockImplementation(async (sql, params) => {
        if (sql.includes('INSERT INTO document_downloads')) {
            expect(sql).toMatch(/\(doc_id, staff_email\) VALUES \(\$1, \$2\)/);
            expect(params).toEqual([id, email]);
        } else if (sql.includes('UPDATE documents')) {
            expect(sql).toMatch(/SET is_archived = true, archived_at = now\(\), archived_by = \$2/);
            expect(sql).toContain('WHERE doc_id = $1 AND is_archived = false');
            expect(params).toEqual([id, email]);
            archived = true;
        } else {
            expect(params).toEqual([id]);
            expect(sql).toContain('JOIN clients c ON c.client_uuid = d.client_uuid');
            expect(sql).toContain('d.doc_id = $1 AND d.is_archived = false AND c.is_archived = false');
        }
        return { recordset: archived || clientArchived ? [] : [{ filename: '測試.pdf', blob_path: relative }],
            recordsets: [], output: {}, rowsAffected: [] };
    });
    await storeUpload(relative, Readable.from([pdf]));
    const docUrl = base + '/api/documents/' + id;
    const download = () => fetch(docUrl + '/download?path=ignored', { headers: signed });
    const res = await download();
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(pdf);
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''" + encodeURIComponent('測試.pdf'));
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(db).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO document_downloads'), [id, email]);
    expect(await readdir(root)).not.toContain('.download-audit.jsonl');
    clientArchived = true;
    expect((await download()).status).toBe(404);
    clientArchived = false;
    for (let i = 0; i < 2; i++) {
        expect((await fetch(docUrl, { method: 'DELETE', headers: signed })).status).toBe(204);
    }
    expect((await download()).status).toBe(404);
    expect(await readFile(path.join(root, relative))).toEqual(pdf);
});

test('an audit insert failure returns an error before sending the attachment', async () => {
    await storeUpload(relative, Readable.from([pdf]));
    const db = jest.mocked(executeQuery);
    db.mockResolvedValueOnce({ recordset: [{ filename: 'test.pdf', blob_path: relative }],
        recordsets: [], output: {}, rowsAffected: [1] });
    db.mockRejectedValueOnce(new Error('PostgreSQL query failed'));

    const res = await fetch(base + '/api/documents/' + id + '/download', { headers: signed });
    expect(db).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO document_downloads'), [id, email]);
    expect(res.status).toBe(500);
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(await res.json()).toMatchObject({ error: 'Internal server error', correlationId: expect.any(String) });
});
