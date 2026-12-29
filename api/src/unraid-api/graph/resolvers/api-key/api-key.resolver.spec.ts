import { ForbiddenException } from '@nestjs/common';

import { Role } from '@unraid/shared/graphql.model.js';
import { newEnforcer } from 'casbin';
import { AuthZService } from 'nest-authz';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiKeyService } from '@app/unraid-api/auth/api-key.service.js';
import { AuthService } from '@app/unraid-api/auth/auth.service.js';
import { CookieService } from '@app/unraid-api/auth/cookie.service.js';
import { LocalSessionService } from '@app/unraid-api/auth/local-session.service.js';
import { ApiKey } from '@app/unraid-api/graph/resolvers/api-key/api-key.model.js';
import { ApiKeyResolver } from '@app/unraid-api/graph/resolvers/api-key/api-key.resolver.js';
import { UserAccount } from '@app/unraid-api/graph/user/user.model.js';

describe('ApiKeyResolver', () => {
    let resolver: ApiKeyResolver;
    let authService: AuthService;
    let apiKeyService: ApiKeyService;
    let authzService: AuthZService;
    let cookieService: CookieService;

    const mockApiKey: ApiKey = {
        id: 'test-api-id',
        key: 'test-secret-key',
        name: 'Test API Key',
        description: 'Test API Key Description',
        roles: [Role.GUEST],
        createdAt: new Date().toISOString(),
        permissions: [],
    };
    const admin: UserAccount = { id: 'admin-user', name: 'Admin', description: '', roles: [Role.ADMIN] };

    beforeEach(async () => {
        vi.resetAllMocks();

        const enforcer = await newEnforcer();

        apiKeyService = new ApiKeyService();
        authzService = new AuthZService(enforcer);
        cookieService = new CookieService();
        const localSessionService = new LocalSessionService();
        authService = new AuthService(cookieService, apiKeyService, localSessionService, authzService);
        resolver = new ApiKeyResolver(apiKeyService, authService);
    });

    describe('apiKeys', () => {
        it('should return all API keys', async () => {
            const mockApiKeys = [mockApiKey];
            vi.spyOn(apiKeyService, 'findAll').mockResolvedValue(mockApiKeys);

            const result = await resolver.apiKeys(admin);

            expect(result).toEqual(mockApiKeys);
            expect(apiKeyService.findAll).toHaveBeenCalled();
        });
    });

    describe('apiKey', () => {
        it('should return API key by id', async () => {
            vi.spyOn(apiKeyService, 'findCurrentById').mockResolvedValue(mockApiKey);

            const result = await resolver.apiKey(mockApiKey.id, admin);

            expect(result).toEqual(mockApiKey);
            expect(apiKeyService.findCurrentById).toHaveBeenCalledWith(mockApiKey.id);
        });

        it('should return null if API key not found', async () => {
            vi.spyOn(apiKeyService, 'findCurrentById').mockResolvedValue(null);

            const result = await resolver.apiKey('non-existent-id', admin);

            expect(result).toBeNull();
            expect(apiKeyService.findCurrentById).toHaveBeenCalled();
        });
    });

    it('rejects reads of existing key records for non-administrators before accessing storage', async () => {
        const user: UserAccount = {
            id: 'viewer',
            name: 'Viewer',
            description: '',
            roles: [Role.VIEWER],
        };
        const findAll = vi.spyOn(apiKeyService, 'findAll');
        const findById = vi.spyOn(apiKeyService, 'findCurrentById');

        await expect(resolver.apiKeys(user)).rejects.toThrow(ForbiddenException);
        await expect(resolver.apiKey(mockApiKey.id, user)).rejects.toThrow(ForbiddenException);

        expect(findAll).not.toHaveBeenCalled();
        expect(findById).not.toHaveBeenCalled();
    });
});
