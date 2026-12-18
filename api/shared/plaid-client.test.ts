/**
 * Tests for Plaid Client Wrapper
 */

// Store original env
const originalEnv = process.env;

describe('Plaid Client', () => {
    beforeEach(() => {
        // Reset modules to clear singleton
        jest.resetModules();
        // Reset env
        process.env = { ...originalEnv };
        process.env.PLAID_CLIENT_ID = 'test-client-id';
        process.env.PLAID_SECRET = 'test-secret';
        process.env.PLAID_ENV = 'sandbox';
    });

    afterEach(() => {
        process.env = originalEnv;
    });

    describe('getPlaidClient', () => {
        it('should throw error if PLAID_CLIENT_ID is not set', () => {
            delete process.env.PLAID_CLIENT_ID;
            
            const { getPlaidClient } = require('./plaid-client');
            
            expect(() => getPlaidClient()).toThrow('PLAID_CLIENT_ID and PLAID_SECRET must be set');
        });

        it('should throw error if PLAID_SECRET is not set', () => {
            delete process.env.PLAID_SECRET;
            
            const { getPlaidClient } = require('./plaid-client');
            
            expect(() => getPlaidClient()).toThrow('PLAID_CLIENT_ID and PLAID_SECRET must be set');
        });

        it('should return a PlaidApi instance when credentials are set', () => {
            const { getPlaidClient } = require('./plaid-client');
            
            const client = getPlaidClient();
            
            expect(client).toBeDefined();
            expect(typeof client.linkTokenCreate).toBe('function');
        });

        it('should return the same instance on subsequent calls (singleton)', () => {
            const { getPlaidClient } = require('./plaid-client');
            
            const client1 = getPlaidClient();
            const client2 = getPlaidClient();
            
            expect(client1).toBe(client2);
        });
    });

    describe('getWebhookUrl', () => {
        it('should return PLAID_WEBHOOK_URL if set', () => {
            process.env.PLAID_WEBHOOK_URL = 'https://custom.webhook.url/api/webhook';
            
            const { getWebhookUrl } = require('./plaid-client');
            
            expect(getWebhookUrl()).toBe('https://custom.webhook.url/api/webhook');
        });

        it('should throw if PLAID_WEBHOOK_URL is not set', () => {
            delete process.env.PLAID_WEBHOOK_URL;
            
            const { getWebhookUrl } = require('./plaid-client');
            
            expect(() => getWebhookUrl()).toThrow('PLAID_WEBHOOK_URL is required');
        });
    });

    describe('optional products for new links', () => {
        it.each([
            [undefined, ['liabilities', 'investments'], false],
            ['liabilities', ['liabilities'], false],
            ['', [], false],
            ['unknown,liabilities', ['liabilities'], true],
        ] as const)('uses the configured products for %p', async (setting, expected, shouldWarn) => {
            if (setting === undefined) delete process.env.PLAID_OPTIONAL_PRODUCTS;
            else process.env.PLAID_OPTIONAL_PRODUCTS = setting;
            process.env.PLAID_WEBHOOK_URL = 'https://example.invalid/webhook';
            const { createLinkToken, getPlaidClient } = require('./plaid-client');
            const create = jest.spyOn(getPlaidClient(), 'linkTokenCreate').mockResolvedValue({ data: {} });
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                await createLinkToken({ clientUserId: '1' });
                expect(create).toHaveBeenCalledWith(expect.objectContaining({
                    products: ['transactions'], optional_products: expected,
                }));
                expect(warn).toHaveBeenCalledTimes(shouldWarn ? 1 : 0);
            } finally {
                jest.restoreAllMocks();
            }
        });
    });

    describe('sandbox functions', () => {
        it('sandboxCreatePublicToken should throw in non-sandbox environment', async () => {
            process.env.PLAID_ENV = 'production';
            
            const { sandboxCreatePublicToken } = require('./plaid-client');
            
            await expect(sandboxCreatePublicToken()).rejects.toThrow('only available in sandbox');
        });

        it('sandboxFireWebhook should throw in non-sandbox environment', async () => {
            process.env.PLAID_ENV = 'production';
            
            const { sandboxFireWebhook, SandboxWebhookCodes } = require('./plaid-client');
            
            await expect(
                sandboxFireWebhook('access-token', SandboxWebhookCodes.DefaultUpdate)
            ).rejects.toThrow('only available in sandbox');
        });

        it('sandboxResetLogin should throw in non-sandbox environment', async () => {
            process.env.PLAID_ENV = 'production';
            
            const { sandboxResetLogin } = require('./plaid-client');
            
            await expect(sandboxResetLogin('access-token')).rejects.toThrow('only available in sandbox');
        });
    });

    describe('createLinkToken options', () => {
        it('requests 730 days of transactions only for new links', async () => {
            const { createLinkToken, getPlaidClient } = require('./plaid-client');
            const linkTokenCreate = jest.spyOn(getPlaidClient(), 'linkTokenCreate')
                .mockResolvedValue({ data: {} });
            process.env.PLAID_WEBHOOK_URL = 'https://example.invalid/api/plaid/webhook';
            const options = { clientUserId: 'test-user' };

            await createLinkToken(options);
            await createLinkToken({ ...options, accessToken: 'test-access-token' });

            expect(linkTokenCreate.mock.calls[0][0]).toHaveProperty('transactions.days_requested', 730);
            expect(linkTokenCreate.mock.calls[1][0]).not.toHaveProperty('transactions');
        });

        it('should be exported and callable', () => {
            const { createLinkToken } = require('./plaid-client');
            
            expect(typeof createLinkToken).toBe('function');
        });
    });

    describe('environment configuration', () => {
        it('should default to sandbox if PLAID_ENV is not set', () => {
            delete process.env.PLAID_ENV;
            
            // We can't easily test the internal getPlaidEnvironment function,
            // but we can verify the client is created without errors
            const { getPlaidClient } = require('./plaid-client');
            
            expect(() => getPlaidClient()).not.toThrow();
        });
    });
});

describe('Plaid Client Type Exports', () => {
    it('should export SandboxWebhookCodes', () => {
        const { SandboxWebhookCodes } = require('./plaid-client');
        
        expect(SandboxWebhookCodes).toBeDefined();
        expect(SandboxWebhookCodes.DefaultUpdate).toBeDefined();
        expect(SandboxWebhookCodes.SyncUpdatesAvailable).toBeDefined();
    });
});