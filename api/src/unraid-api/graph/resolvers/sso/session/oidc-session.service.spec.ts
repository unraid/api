import type { TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';

import type { Cache } from 'cache-manager';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OidcSession } from '@app/unraid-api/graph/resolvers/sso/session/oidc-session.service.js';
import { OidcSessionService } from '@app/unraid-api/graph/resolvers/sso/session/oidc-session.service.js';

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
        const token = await service.createSession('test-provider', 'test-user');

        await expect(service.validateSession(token)).resolves.toEqual({ valid: true, username: 'root' });
        await expect(service.validateSession(token)).resolves.toEqual({ valid: false });
    });

    it('accepts only one validation when requests overlap', async () => {
        const token = await service.createSession('test-provider', 'test-user');
        const results = await Promise.all([
            service.validateSession(token),
            service.validateSession(token),
        ]);

        expect(results.filter(({ valid }) => valid)).toHaveLength(1);
        await expect(service.validateSession(token)).resolves.toEqual({ valid: false });
    });

    it('fails closed and releases the claim if cache deletion fails', async () => {
        const token = await service.createSession('test-provider', 'test-user');
        vi.spyOn(cache, 'del').mockRejectedValueOnce(new Error('Cache unavailable'));

        await expect(service.validateSession(token)).rejects.toThrow();
        await expect(service.validateSession(token)).resolves.toMatchObject({ valid: true });
        await expect(service.validateSession(token)).resolves.toEqual({ valid: false });
    });

    it('rejects invalid tokens', async () => {
        await expect(service.validateSession('invalid-token')).resolves.toEqual({ valid: false });
    });

    it('rejects an expired session that is still in the cache', async () => {
        const storeSession = vi.spyOn(cache, 'set');
        const token = await service.createSession('test-provider', 'test-user');
        const [sessionId] = storeSession.mock.calls[0];
        const session = await cache.get<OidcSession>(sessionId);
        expect(session).toBeDefined();
        await cache.set(sessionId, { ...session, expiresAt: new Date(0) }, 60_000);

        await expect(service.validateSession(token)).resolves.toEqual({ valid: false });
        await expect(cache.get(sessionId)).resolves.toBeUndefined();
    });
});
