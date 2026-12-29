import { ForbiddenException } from '@nestjs/common';

import { AuthAction, Resource, Role } from '@unraid/shared/graphql.model.js';
import { AuthZService } from 'nest-authz';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiKeyService } from '@app/unraid-api/auth/api-key.service.js';
import { AuthService } from '@app/unraid-api/auth/auth.service.js';
import { CasbinService } from '@app/unraid-api/auth/casbin/casbin.service.js';
import { BASE_POLICY, CASBIN_MODEL } from '@app/unraid-api/auth/casbin/index.js';
import { CookieService } from '@app/unraid-api/auth/cookie.service.js';
import { LocalSessionService } from '@app/unraid-api/auth/local-session.service.js';
import { ApiKey, CreateApiKeyInput } from '@app/unraid-api/graph/resolvers/api-key/api-key.model.js';
import { ApiKeyMutationsResolver } from '@app/unraid-api/graph/resolvers/api-key/api-key.mutation.js';
import { UserAccount } from '@app/unraid-api/graph/user/user.model.js';

describe('ApiKeyMutationsResolver', () => {
    let resolver: ApiKeyMutationsResolver;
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
    const delegatedUser: UserAccount = {
        id: 'delegated-user',
        name: 'Delegated user',
        description: '',
        roles: [Role.VIEWER],
    };

    beforeEach(async () => {
        vi.resetAllMocks();

        const enforcer = await new CasbinService().initializeEnforcer(CASBIN_MODEL, BASE_POLICY);

        apiKeyService = new ApiKeyService();
        authzService = new AuthZService(enforcer);
        cookieService = new CookieService();
        const localSessionService = new LocalSessionService();
        authService = new AuthService(cookieService, apiKeyService, localSessionService, authzService);
        resolver = new ApiKeyMutationsResolver(authService, apiKeyService);
    });

    describe('create', () => {
        it('should create new API key and sync roles', async () => {
            const input: CreateApiKeyInput = {
                name: 'New API Key',
                description: 'New API Key Description',
                roles: [Role.GUEST],
                permissions: [],
            };

            vi.spyOn(apiKeyService, 'create').mockResolvedValue(mockApiKey);
            vi.spyOn(authService, 'syncApiKeyRoles').mockResolvedValue();

            const result = await resolver.create(input, admin);

            expect(result).toEqual(mockApiKey);
            expect(apiKeyService.create).toHaveBeenCalledWith({
                name: input.name,
                description: input.description,
                overwrite: false,
                roles: input.roles,
                permissions: [],
                allowExisting: true,
            });
            expect(authService.syncApiKeyRoles).toHaveBeenCalledWith(mockApiKey.id, mockApiKey.roles);
        });

        it('should throw if API key creation fails', async () => {
            const input: CreateApiKeyInput = {
                name: 'Failing API Key',
                description: 'Should fail',
                roles: [Role.GUEST],
                permissions: [],
            };
            vi.spyOn(apiKeyService, 'create').mockRejectedValue(new Error('Create failed'));
            await expect(resolver.create(input, admin)).rejects.toThrow('Create failed');
        });

        it('should throw if role synchronization fails', async () => {
            const input: CreateApiKeyInput = {
                name: 'Sync Fail API Key',
                description: 'Should fail sync',
                roles: [Role.GUEST],
                permissions: [],
            };
            vi.spyOn(apiKeyService, 'create').mockResolvedValue(mockApiKey);
            vi.spyOn(authService, 'syncApiKeyRoles').mockRejectedValue(new Error('Sync failed'));
            await expect(resolver.create(input, admin)).rejects.toThrow('Sync failed');
        });

        it('should throw if input validation fails (empty name)', async () => {
            const input: CreateApiKeyInput = {
                name: '',
                description: 'No name',
                roles: [Role.GUEST],
                permissions: [],
            };
            await expect(resolver.create(input, admin)).rejects.toThrow();
        });

        it.each([
            { scenario: 'permissions only', roles: undefined },
            { scenario: 'an existing role and explicit permission', roles: [Role.VIEWER] },
        ])('allows a delegated creator to issue a new key with $scenario', async ({ roles }) => {
            const permissions = [{ resource: Resource.NOTIFICATIONS, actions: [AuthAction.READ_ANY] }];
            const input = { name: 'Scoped key', roles, permissions };
            await authzService.addRoleForUser(delegatedUser.id, Role.VIEWER);
            await authzService.addPermissionForUser(
                delegatedUser.id,
                Resource.API_KEY,
                AuthAction.CREATE_ANY
            );
            const create = vi.spyOn(apiKeyService, 'create').mockResolvedValue(mockApiKey);
            const sync = vi
                .spyOn(authService, 'syncApiKeyRoles')
                .mockRejectedValue(new Error('Sync failed'));

            await expect(resolver.create(input, delegatedUser)).resolves.toEqual(mockApiKey);

            expect(create).toHaveBeenCalledWith({
                ...input,
                roles: roles ?? [],
                overwrite: false,
                allowExisting: false,
            });
            expect(sync).not.toHaveBeenCalled();
        });

        it.each<{ restriction: string; options: Partial<CreateApiKeyInput> }>([
            { restriction: 'another role', options: { roles: [Role.CONNECT] } },
            {
                restriction: 'a permission the caller lacks',
                options: {
                    permissions: [
                        {
                            resource: Resource.NOTIFICATIONS,
                            actions: [AuthAction.READ_ANY, AuthAction.UPDATE_ANY],
                        },
                    ],
                },
            },
            {
                restriction: 'key-management authority',
                options: {
                    permissions: [{ resource: Resource.API_KEY, actions: [AuthAction.CREATE_ANY] }],
                },
            },
            { restriction: 'replacement of an existing key', options: { overwrite: true } },
        ])(
            'rejects delegated creation with $restriction before persisting a key',
            async ({ options }) => {
                await authzService.addRoleForUser(delegatedUser.id, Role.VIEWER);
                await authzService.addPermissionForUser(
                    delegatedUser.id,
                    Resource.API_KEY,
                    AuthAction.CREATE_ANY
                );
                const create = vi.spyOn(apiKeyService, 'create');

                await expect(
                    resolver.create(
                        { name: 'Scoped key', roles: [Role.VIEWER], ...options },
                        delegatedUser
                    )
                ).rejects.toThrow(ForbiddenException);

                expect(create).not.toHaveBeenCalled();
            }
        );
    });

    describe('delete', () => {
        it('should delete API keys', async () => {
            const input = { ids: [mockApiKey.id] };
            vi.spyOn(apiKeyService, 'deleteApiKeys').mockResolvedValue();

            const result = await resolver.delete(input, admin);

            expect(result).toBe(true);
            expect(apiKeyService.deleteApiKeys).toHaveBeenCalledWith(input.ids);
        });
    });

    describe('addRole', () => {
        it('should add a role to an API key', async () => {
            const input = { apiKeyId: mockApiKey.id, role: Role.ADMIN };
            vi.spyOn(authService, 'addRoleToApiKey').mockResolvedValue(true);

            const result = await resolver.addRole(input, admin);

            expect(result).toBe(true);
            expect(authService.addRoleToApiKey).toHaveBeenCalledWith(input.apiKeyId, input.role);
        });

        it('should throw if addRoleToApiKey throws', async () => {
            const input = { apiKeyId: 'bad-id', role: Role.ADMIN };
            vi.spyOn(authService, 'addRoleToApiKey').mockRejectedValue(new Error('API key not found'));

            await expect(resolver.addRole(input, admin)).rejects.toThrow('API key not found');
        });
    });

    describe('removeRole', () => {
        it('should remove a role from an API key', async () => {
            const input = { apiKeyId: mockApiKey.id, role: Role.GUEST };
            vi.spyOn(authService, 'removeRoleFromApiKey').mockResolvedValue(true);

            const result = await resolver.removeRole(input, admin);

            expect(result).toBe(true);
            expect(authService.removeRoleFromApiKey).toHaveBeenCalledWith(input.apiKeyId, input.role);
        });

        it('should throw if removeRoleFromApiKey throws', async () => {
            const input = { apiKeyId: 'bad-id', role: Role.GUEST };
            vi.spyOn(authService, 'removeRoleFromApiKey').mockRejectedValue(
                new Error('API key not found')
            );

            await expect(resolver.removeRole(input, admin)).rejects.toThrow('API key not found');
        });
    });

    it('updates an existing key for an administrator', async () => {
        const input = { id: mockApiKey.id, roles: [Role.VIEWER] };
        const updatedKey = { ...mockApiKey, roles: input.roles };
        const update = vi.spyOn(apiKeyService, 'update').mockResolvedValue(updatedKey);

        await expect(resolver.update(input, admin)).resolves.toEqual(updatedKey);

        expect(update).toHaveBeenCalledWith(input);
    });

    it('rejects non-administrative changes to existing keys before calling any mutation service', async () => {
        const update = vi.spyOn(apiKeyService, 'update');
        const remove = vi.spyOn(apiKeyService, 'deleteApiKeys');
        const addRole = vi.spyOn(authService, 'addRoleToApiKey');
        const removeRole = vi.spyOn(authService, 'removeRoleFromApiKey');
        const roleChange = { apiKeyId: mockApiKey.id, role: Role.GUEST };

        await expect(
            resolver.update({ id: mockApiKey.id, roles: [Role.VIEWER] }, delegatedUser)
        ).rejects.toThrow(ForbiddenException);
        await expect(resolver.delete({ ids: [mockApiKey.id] }, delegatedUser)).rejects.toThrow(
            ForbiddenException
        );
        await expect(resolver.addRole(roleChange, delegatedUser)).rejects.toThrow(ForbiddenException);
        await expect(resolver.removeRole(roleChange, delegatedUser)).rejects.toThrow(ForbiddenException);

        for (const mutation of [update, remove, addRole, removeRole]) {
            expect(mutation).not.toHaveBeenCalled();
        }
    });
});
