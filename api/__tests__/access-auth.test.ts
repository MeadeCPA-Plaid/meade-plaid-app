import { webcrypto } from 'crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { verifyAccessAssertion } from '../shared/auth';

const domain = 'access.example.test';
const audience = 'sandbox-test';
const issuer = 'https://' + domain;
const originalEnv = process.env;
let key: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

function sign(claims: JWTPayload = {}, signingKey = key) {
    return new SignJWT({
        email: 'Staff@Example.org', iss: issuer, aud: audience,
        exp: Math.floor(Date.now() / 1000) + 300, ...claims,
    }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(signingKey);
}

beforeAll(async () => {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    key = privateKey;
    const keys = [{ ...await exportJWK(publicKey), kid: 'test' }];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ keys }));
});

beforeEach(() => { process.env = { ...originalEnv, CF_ACCESS_TEAM_DOMAIN: domain, CF_ACCESS_AUD: audience }; });
afterEach(() => { process.env = originalEnv; });
afterAll(() => { jest.restoreAllMocks(); });

test('verifies a token with the team signing keys and normalizes its email', async () => {
    expect(await verifyAccessAssertion(await sign())).toEqual({
        userId: 'staff@example.org', userDetails: 'staff@example.org',
        userRoles: ['authenticated'], identityProvider: 'cloudflare-access',
    });
    expect(fetch).toHaveBeenCalledWith(issuer + '/cdn-cgi/access/certs', expect.objectContaining({ method: 'GET' }));
});

test.each<[string, JWTPayload]>([
    ['wrong audience', { aud: 'other' }],
    ['wrong issuer', { iss: 'https://other.example.test' }],
    ['expired', { exp: 1 }],
    ['missing expiration', { exp: undefined }],
    ['missing email', { email: undefined }],
    ['blank email', { email: ' ' }],
])('rejects a token with %s', async (_label, claims) => {
    expect(await verifyAccessAssertion(await sign(claims))).toBeNull();
});

test('rejects a signature made with a different key', async () => {
    const other = await generateKeyPair('RS256');
    expect(await verifyAccessAssertion(await sign({}, other.privateKey))).toBeNull();
});

test.each(['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD'])('fails closed without %s', async setting => {
    delete process.env[setting];
    expect(await verifyAccessAssertion(await sign())).toBeNull();
});

test('rejects a missing header', async () => {
    expect(await verifyAccessAssertion(undefined)).toBeNull();
});
