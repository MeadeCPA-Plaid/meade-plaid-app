import crypto from 'crypto';
import fs from 'fs';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 1;
let masterKey: Buffer | undefined;

export function readMasterKeyFile(path: string): Buffer {
    let encoded: string;
    try {
        encoded = fs.readFileSync(path, 'utf8').replace(/\s/g, '');
    } catch {
        throw new Error('Cannot read master key file');
    }
    const key = Buffer.from(encoded, 'base64');
    // Node's decoder silently skips invalid characters. Require canonical base64,
    // allowing either standard padding or an entirely unpadded encoding.
    const canonical = key.toString('base64');
    if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) {
        throw new Error('Master key file contains invalid base64');
    }
    if (key.length !== KEY_BYTES) throw new Error('Master key must decode to exactly 32 bytes');
    return key;
}

export function loadMasterKey(): Buffer {
    if (!masterKey) {
        const path = process.env.MASTER_KEY_FILE;
        if (!path) throw new Error('MASTER_KEY_FILE must be set');
        masterKey = readMasterKeyFile(path);
    }
    return masterKey;
}

export function wrapKey(dataKey: Buffer, master: Buffer, name: string): Buffer {
    if (dataKey.length !== KEY_BYTES) throw new Error('Invalid data key length');
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', master, iv);
    cipher.setAAD(Buffer.from(name, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ciphertext]);
}

export function unwrapKey(envelope: Buffer, master: Buffer, name: string): Buffer {
    const tagStart = 1 + IV_BYTES;
    const dataStart = tagStart + TAG_BYTES;
    if (envelope.length !== dataStart + KEY_BYTES || envelope[0] !== VERSION) {
        throw new Error('Invalid data key envelope');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', master, envelope.subarray(1, tagStart));
    decipher.setAAD(Buffer.from(name, 'utf8'));
    decipher.setAuthTag(envelope.subarray(tagStart, dataStart));
    return Buffer.concat([decipher.update(envelope.subarray(dataStart)), decipher.final()]);
}
