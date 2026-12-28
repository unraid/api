import type { TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';

import type { Cache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OidcSession } from '@app/unraid-api/graph/resolvers/sso/session/oidc-session.service.js';
import { OidcSessionService } from '@app/unraid-api/graph/resolvers/sso/session/oidc-session.service.js';

const browserBinding = 'a'.repeat(64);

describe('OidcSessionService', () => {
    let module: TestingModule;
    let service: OidcSessionService;
    let cache: Cache;

    beforeEach(async () => {
        module = await Test.createTestingModule({
            imports: [CacheModule.register()],
            providers: [OidcSessionService],
        }).compile();
        service = module.get(OidcSessionService);
        cache = module.get(CACHE_MANAGER);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await module.close();
    });

    it('consumes an issued session once', async () => {
        const token = await service.createSession('test-provider', 'test-user', browserBinding);

        await expect(service.validateSession(token, browserBinding)).resolves.toEqual({
            valid: true,
            username: 'root',
        });
        await expect(service.validateSession(token, browserBinding)).resolves.toEqual({ valid: false });
    });

    it('requires a matching browser binding before consuming a login session', async () => {
        const token = await service.createSession('test-provider', 'test-user', browserBinding);

        await expect(service.validateSession(token)).resolves.toEqual({ valid: false });
        await expect(service.validateSession(token, 'b'.repeat(64))).resolves.toEqual({ valid: false });
        await expect(service.validateSession(token, browserBinding)).resolves.toEqual({
            valid: true,
            username: 'root',
        });
    });

    it('accepts only one validation when requests overlap', async () => {
        const token = await service.createSession('test-provider', 'test-user', browserBinding);
        const results = await Promise.all([
            service.validateSession(token, browserBinding),
            service.validateSession(token, browserBinding),
        ]);

        expect(results.filter(({ valid }) => valid)).toHaveLength(1);
        await expect(service.validateSession(token, browserBinding)).resolves.toEqual({ valid: false });
    });

    it('fails closed and releases the claim if cache deletion fails', async () => {
        const token = await service.createSession('test-provider', 'test-user', browserBinding);
        vi.spyOn(cache, 'del').mockRejectedValueOnce(new Error('Cache unavailable'));

        await expect(service.validateSession(token, browserBinding)).rejects.toThrow();
        await expect(service.validateSession(token, browserBinding)).resolves.toMatchObject({
            valid: true,
        });
        await expect(service.validateSession(token, browserBinding)).resolves.toEqual({ valid: false });
    });

    it('rejects invalid tokens', async () => {
        await expect(service.validateSession('invalid-token', browserBinding)).resolves.toEqual({
            valid: false,
        });
    });

    it('rejects an expired session that is still in the cache', async () => {
        const storeSession = vi.spyOn(cache, 'set');
        const token = await service.createSession('test-provider', 'test-user', browserBinding);
        const [sessionId] = storeSession.mock.calls[0];
        const session = await cache.get<OidcSession>(sessionId);
        expect(session).toBeDefined();
        await cache.set(sessionId, { ...session, expiresAt: new Date(0) }, 60_000);

        await expect(service.validateSession(token, browserBinding)).resolves.toEqual({ valid: false });
        await expect(cache.get(sessionId)).resolves.toBeUndefined();
    });
});
