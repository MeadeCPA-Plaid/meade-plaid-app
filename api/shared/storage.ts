import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { accessSync, constants, realpathSync, statSync } from 'fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { cleanFilename, getMaxBytes, isUuid } from './upload-validation';

export const storageRoot = () => path.resolve(process.env.DOCUMENT_STORAGE_DIR || '/var/lib/meade-sandbox/files');

function signingKey(): string {
    const key = process.env.UPLOAD_SIGNING_KEY;
    if (!key?.trim()) throw new Error('UPLOAD_SIGNING_KEY is required');
    return key;
}

export function checkDocumentStorage(): void {
    signingKey();
    const root = storageRoot();
    try {
        if (!statSync(root).isDirectory() || realpathSync(root) !== root) throw new Error();
        accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch {
        throw new Error('DOCUMENT_STORAGE_DIR must be a writable, accessible directory without symbolic links');
    }
}

export function buildBlobPath(clientUuid: string, taxYear: number, docId: string, filename: string): string {
    if (!isUuid(clientUuid) || !isUuid(docId) || !Number.isInteger(taxYear)) throw new Error('Invalid upload identity');
    return `clients/${clientUuid}/${taxYear}/${docId}-${cleanFilename(filename).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
}

// The root and its parents are controlled by the administrator. Only the service
// can change descendants. Walk one directory at a time before creating or opening files.
async function diskPath(relative: string, create = false): Promise<string> {
    const parts = relative.split('/');
    const leaf = parts[3] || '';
    if (parts.length !== 4 || parts[0] !== 'clients' || !isUuid(parts[1]) || !/^\d{4}$/.test(parts[2])
        || !isUuid(leaf.slice(0, 36)) || !/^-[a-zA-Z0-9._-]+$/.test(leaf.slice(36))) {
        throw new Error('Invalid document storage path');
    }
    let parent = storageRoot();
    if (await realpath(parent) !== parent) throw new Error('Invalid document storage root');
    for (const component of parts.slice(0, -1)) {
        parent = path.join(parent, component);
        if (create) {
            try { await mkdir(parent, { mode: 0o700 }); }
            catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
        }
        if (!(await lstat(parent)).isDirectory()) throw new Error('Invalid document storage directory');
    }
    return path.join(parent, leaf);
}

function signature(relative: string, expires: string): Buffer {
    return createHmac('sha256', signingKey()).update(JSON.stringify([relative, expires])).digest();
}

export function generateUploadUrl(blobPath: string) {
    const expires = String(Date.now() + 15 * 60_000);
    const params = new URLSearchParams({ path: blobPath, expires, signature: signature(blobPath, expires).toString('hex') });
    return { uploadUrl: '/api/document-upload?' + params, expiresAt: new Date(Number(expires)) };
}

export function signedUploadPath(query: Record<string, unknown>): string | undefined {
    const { path: relative, expires, signature: sig } = query;
    if (typeof relative !== 'string' || typeof expires !== 'string' || !/^\d{13}$/.test(expires)
        || Number(expires) <= Date.now() || typeof sig !== 'string' || !/^[a-f0-9]{64}$/.test(sig)) return;
    return timingSafeEqual(signature(relative, expires), Buffer.from(sig, 'hex')) ? relative : undefined;
}

export async function storeUpload(relative: string, body: Readable): Promise<void> {
    const dest = await diskPath(relative, true);
    const parent = path.dirname(dest);
    const temp = path.join(parent, '.' + randomUUID() + '.part');
    // Exclusive reservation serializes rename (which alone can overwrite on Linux).
    // Retain the consumed marker even when confirmation later rejects the contents.
    const marker = path.join(parent, '.' + path.basename(dest).slice(0, 36) + '.used');
    try { await (await open(marker, 'wx', 0o600)).close(); }
    catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw Object.assign(new Error('Upload already used'), { status: 409 });
        throw err;
    }
    let published = false;
    try {
        try {
            await lstat(dest);
            throw Object.assign(new Error('Document already exists'), { status: 409 });
        } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
        const handle = await open(temp, 'wx', 0o600);
        try {
            let bytes = 0;
            const limit = getMaxBytes();
            try {
                for await (const chunk of body.iterator({ destroyOnReturn: false })) {
                    bytes += chunk.length;
                    if (bytes > limit) throw Object.assign(new Error('Upload too large'), { status: 413 });
                    await handle.writeFile(chunk);
                }
            } finally { await handle.close(); }
            await rename(temp, dest);
            published = true;
        } finally { if (!published) await unlink(temp); }
    } finally { if (!published) await unlink(marker); }
}

export async function openDocument(relative: string) {
    const handle = await open(await diskPath(relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if (!(await handle.stat()).isFile()) throw new Error('Invalid document file');
        return handle;
    } catch (err) { await handle.close(); throw err; }
}

export async function readBlobHead(relative: string, bytes = 16): Promise<Buffer> {
    const file = await openDocument(relative);
    try {
        const head = Buffer.alloc(bytes);
        const { bytesRead } = await file.read(head, 0, bytes, 0);
        return head.subarray(0, bytesRead);
    } finally { await file.close(); }
}

export async function computeBlobSha256(relative: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of (await openDocument(relative)).createReadStream()) hash.update(chunk);
    return hash.digest('hex');
}

export async function deleteBlob(relative: string): Promise<void> {
    try { await unlink(await diskPath(relative)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
}

export async function verifyBlobExists(relative: string): Promise<{ exists: boolean; sizeBytes?: number }> {
    try {
        const file = await openDocument(relative);
        try { return { exists: true, sizeBytes: (await file.stat()).size }; }
        finally { await file.close(); }
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
        throw err;
    }
}
