import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { createApp } from '../server';
import { verifyAccessAssertion } from '../shared/auth';

jest.mock('../shared/auth', () => ({
    ...jest.requireActual('../shared/auth'),
    verifyAccessAssertion: jest.fn(),
}));

describe('Node host', () => {
    let server: Server;
    let root: string;
    let base: string;

    const signedHeaders = { 'Cf-Access-Jwt-Assertion': 'test-assertion' };
    const principal = { userId: 'staff@example.org', userDetails: 'staff@example.org',
        userRoles: ['authenticated'], identityProvider: 'cloudflare-access' };

    beforeAll(async () => {
        jest.mocked(verifyAccessAssertion).mockImplementation(async token =>
            token === signedHeaders['Cf-Access-Jwt-Assertion'] ? principal : null);
        root = mkdtempSync(path.join(tmpdir(), 'meade-host-'));
        const api = path.join(root, 'api');
        const route = path.join(api, 'sample');
        mkdirSync(route, { recursive: true });
        mkdirSync(path.join(api, 'dist'));
        mkdirSync(path.join(root, 'frontend/build'), { recursive: true });
        writeFileSync(path.join(root, 'frontend/build/index.html'), 'app shell');
        writeFileSync(path.join(route, 'function.json'), JSON.stringify({
            scriptFile: '../dist/echo.js',
            bindings: [{ type: 'httpTrigger', route: 'sample/{id?}', methods: ['post'] }],
        }));
        writeFileSync(path.join(api, 'dist/echo.js'), `exports.default = async (ctx, req) => {
            ctx.res = { status: 201, headers: { 'X-Invocation': ctx.invocationId },
                body: Buffer.isBuffer(req.body) ? req.body : { ...req, bindingData: ctx.bindingData } };
        }`);
        server = createApp(api).listen(0, '127.0.0.1');
        await new Promise<void>(resolve => server.once('listening', resolve));
        base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    });

    afterAll(async () => {
        server.closeIdleConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
    });

    it('passes the original JSON text, parsed inputs and route bindings to the handler', async () => {
        const body = '{ "message": "hello" }\n';
        const url = base + '/api/sample/42?year=2026';
        const res = await fetch(url, { method: 'POST', body, headers: {
            ...signedHeaders, 'Content-Type': 'application/json', 'X-Test': 'ok', 'X-Ms-Client-Principal': 'untrusted',
        } });
        expect(res.status).toBe(201);
        expect(res.headers.get('x-invocation')).toMatch(/^[\da-f-]{36}$/);
        const echo = await res.json();
        expect(echo).toMatchObject({ method: 'POST', url, rawBody: body, body: JSON.parse(body),
            params: { id: '42' }, bindingData: { id: '42' }, query: { year: '2026' }, headers: { 'x-test': 'ok' } });
        expect(echo).toHaveProperty('principal', principal);
        expect(echo).not.toHaveProperty('headers.cf-access-jwt-assertion');
        expect(echo).not.toHaveProperty('headers.x-ms-client-principal');
    });

    it('preserves binary responses and matches an omitted optional parameter', async () => {
        const body = Buffer.from([0, 255, 32]);
        const res = await fetch(base + '/api/sample', { method: 'POST', body,
            headers: { ...signedHeaders, 'Content-Type': 'application/octet-stream' } });
        expect(res.status).toBe(201);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(body);
    });

    it('requires an assertion before dispatch, including for OPTIONS and unknown routes', async () => {
        for (const method of ['POST', 'OPTIONS']) {
            expect((await fetch(base + '/api/sample', { method })).status).toBe(401);
        }
        expect((await fetch(base + '/api/missing')).status).toBe(401);
    });

    it('passes the public API paths through to routing without an assertion', async () => {
        // The fixture registers only /sample, so reaching routing returns 404.
        for (const route of ['/ping', '/plaid/webhook']) {
            expect((await fetch(base + '/api' + route)).status).toBe(404);
            expect((await fetch(base + '/api' + route + '/private')).status).toBe(401);
        }
    });

    it('keeps unmatched API requests out of the frontend fallback', async () => {
        expect((await fetch(base + '/api/sample', { headers: signedHeaders })).status).toBe(404);
        expect((await fetch(base + '/api/missing', { headers: signedHeaders })).status).toBe(404);
        expect(await (await fetch(base + '/bank/link-complete')).text()).toBe('app shell');
    });
});
