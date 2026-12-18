import type { Context, HttpRequest } from '@azure/functions';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface ClientPrincipal {
    identityProvider: string;
    userId: string;
    userDetails: string;
    userRoles: string[];
}

let cachedKeys: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

export async function verifyAccessAssertion(assertion: string | undefined): Promise<ClientPrincipal | null> {
    const domain = process.env.CF_ACCESS_TEAM_DOMAIN?.trim();
    const audience = process.env.CF_ACCESS_AUD?.trim();
    if (!assertion || !domain || !audience || !/^[a-z0-9.-]+$/i.test(domain)) return null;

    const issuer = `https://${domain}`;
    try {
        if (cachedKeys?.issuer !== issuer) {
            cachedKeys = { issuer, keys: createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer)) };
        }
        const { payload } = await jwtVerify(assertion, cachedKeys.keys, {
            algorithms: ['RS256'], issuer, audience, requiredClaims: ['exp', 'email'],
        });
        if (typeof payload.email !== 'string') return null;
        const email = payload.email.trim().toLowerCase();
        if (!email) return null;
        return { identityProvider: 'cloudflare-access', userId: email, userDetails: email, userRoles: ['authenticated'] };
    } catch {
        return null;
    }
}

export const unauthorizedBody = { error: 'Unauthorized: no valid client principal found' };

export function requireAuth(
    context: Context,
    req: HttpRequest & { principal?: ClientPrincipal },
    corsHeaders: Record<string, string>
): ClientPrincipal | null {
    // The Node adapter supplies this property after verification, outside the browser inputs.
    if (req.principal) return req.principal;
    context.res = {
        status: 401,
        body: unauthorizedBody,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    };
    return null;
}

export function getStaffIdentity(principal: ClientPrincipal): string {
    return principal.userDetails;
}
