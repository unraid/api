import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import type { Cache } from 'cache-manager';

import {
    hashOidcBrowserBinding,
    matchesOidcBrowserBinding,
} from '@app/unraid-api/graph/resolvers/sso/session/oidc-browser-binding.js';

export interface OidcSession {
    id: string;
    providerId: string;
    providerUserId: string;
    browserBindingHash: string;
    createdAt: Date;
    expiresAt: Date;
}

@Injectable()
export class OidcSessionService {
    private readonly logger = new Logger(OidcSessionService.name);
    private readonly SESSION_TTL_MS = 2 * 60 * 1000; // 2 minutes in milliseconds (cache-manager v7 expects milliseconds)
    private readonly sessionsBeingConsumed = new Set<string>();

    constructor(@Inject(CACHE_MANAGER) private readonly cacheManager: Cache) {}

    async createSession(
        providerId: string,
        providerUserId: string,
        browserBinding: string
    ): Promise<string> {
        const sessionId = randomUUID();
        const now = new Date();

        const session: OidcSession = {
            id: sessionId,
            providerId,
            providerUserId,
            browserBindingHash: hashOidcBrowserBinding(browserBinding),
            createdAt: now,
            expiresAt: new Date(now.getTime() + this.SESSION_TTL_MS),
        };

        // Store in cache with TTL (in milliseconds for cache-manager v7)
        await this.cacheManager.set(sessionId, session, this.SESSION_TTL_MS);

        this.logger.log(`Created OIDC session for provider ${providerId}`);

        return this.createPaddedToken(sessionId);
    }

    async validateSession(
        token: string,
        browserBinding?: string
    ): Promise<{ valid: boolean; username?: string }> {
        const sessionId = this.extractSessionId(token);
        if (!sessionId || this.sessionsBeingConsumed.has(sessionId)) {
            return { valid: false };
        }

        // The API uses an in-process cache. Claim the session before the first await.
        this.sessionsBeingConsumed.add(sessionId);
        try {
            const session = await this.cacheManager.get<OidcSession>(sessionId);
            if (!session || !matchesOidcBrowserBinding(session.browserBindingHash, browserBinding)) {
                return { valid: false };
            }

            const removed = await this.cacheManager.del(sessionId);
            const unexpired = Date.now() < new Date(session.expiresAt).getTime();
            if (!removed || !unexpired) {
                return { valid: false };
            }

            this.logger.log(`Consumed OIDC session for provider ${session.providerId}`);
            return { valid: true, username: 'root' };
        } finally {
            this.sessionsBeingConsumed.delete(sessionId);
        }
    }

    private createPaddedToken(sessionId: string): string {
        // Create a fake JWT structure to exceed 500 characters
        // Format: header.payload.signature where signature contains our UUID
        const fakeHeader = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6Im9pZGMtc2Vzc2lvbiJ9';
        const fakePayload =
            'eyJzdWIiOiJvaWRjLXNlc3Npb24iLCJpc3MiOiJ1bnJhaWQtYXBpIiwiYXVkIjoibG9jYWxob3N0IiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjk5OTk5OTk5OTksIm5vbmNlIjoicGFkZGluZy1mb3ItbGVuZ3RoIn0';

        // Embed the session ID in the signature part with padding
        const signaturePart = `OIDC-SESSION-${sessionId}-` + 'x'.repeat(400);

        return `${fakeHeader}.${fakePayload}.${signaturePart}`;
    }

    private extractSessionId(token: string): string | null {
        try {
            const parts = token.split('.');
            if (parts.length !== 3) {
                return null;
            }

            const signature = parts[2];
            const match = signature.match(/^OIDC-SESSION-([a-f0-9-]+)-/);
            if (!match) {
                return null;
            }

            return match[1];
        } catch {
            return null;
        }
    }
}
