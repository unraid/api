import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { GraphQLModule, Mutation, Resolver } from '@nestjs/graphql';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { pruneSchema } from '@graphql-tools/utils';
import { AuthAction, Resource, Role } from '@unraid/shared/graphql.model.js';
import { PrefixedID } from '@unraid/shared/prefixed-id-scalar.js';
import { API_KEY_SERVICE_TOKEN } from '@unraid/shared/tokens.js';
import { describe, expect, it, vi } from 'vitest';

import { ApiKeyService } from '@app/unraid-api/auth/api-key.service.js';
import { AuthModule } from '@app/unraid-api/auth/auth.module.js';
import { AuthService } from '@app/unraid-api/auth/auth.service.js';
import { Authenticated } from '@app/unraid-api/auth/authenticated.decorator.js';
import { AuthorizationGuard } from '@app/unraid-api/auth/authorization.guard.js';
import { ApiKey } from '@app/unraid-api/graph/resolvers/api-key/api-key.model.js';
import { ApiKeyModule } from '@app/unraid-api/graph/resolvers/api-key/api-key.module.js';
import { ApiKeyMutations } from '@app/unraid-api/graph/resolvers/mutation/mutation.model.js';
import { GlobalDepsModule } from '@app/unraid-api/plugin/global-deps.module.js';
import { getRequest } from '@app/utils.js';

vi.mock('@app/upnp/helpers.js', () => ({ upnpClient: {} }));

describe('API key provider wiring', () => {
    it('shares one API key service between authentication, GraphQL, and plugins', async () => {
        const module = await Test.createTestingModule({
            imports: [
                ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
                AuthModule,
                ApiKeyModule,
                GlobalDepsModule,
            ],
        }).compile();

        try {
            const apiKeys = module.select(AuthModule).get(ApiKeyService, { strict: true });
            const authentication = module.select(AuthModule).get(AuthService, { strict: true });

            expect(module.get(ApiKeyService, { each: true })).toEqual([apiKeys]);
            expect(module.get(AuthService, { each: true })).toEqual([authentication]);
            expect(module.get(API_KEY_SERVICE_TOKEN)).toBe(apiKeys);
        } finally {
            await module.close();
        }
    });
});

@Injectable()
class TestApiKeyAuthentication implements CanActivate {
    constructor(private readonly auth: AuthService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = getRequest(context);
        request.user = await this.auth.validateApiKeyCasbin(String(request.headers['x-api-key']));
        return true;
    }
}

@Resolver()
class ApiKeyMutationRoot {
    @Authenticated()
    @Mutation(() => ApiKeyMutations, { name: 'apiKey' })
    apiKey(): ApiKeyMutations {
        return new ApiKeyMutations();
    }
}

it('passes the authenticated principal through the key creation field and enforces its create grant', async () => {
    const viewer: ApiKey = {
        id: 'synthetic-viewer',
        key: 'synthetic-viewer-key',
        name: 'Viewer',
        roles: [Role.VIEWER],
        permissions: [],
        createdAt: new Date().toISOString(),
    };
    const creator: ApiKey = {
        ...viewer,
        id: 'synthetic-creator',
        key: 'synthetic-creator-key',
        permissions: [{ resource: Resource.API_KEY, actions: [AuthAction.CREATE_ANY] }],
    };
    const created: ApiKey = {
        ...viewer,
        id: 'synthetic-created',
        key: 'synthetic-created-key',
        name: 'Notification reader',
        roles: [],
        permissions: [{ resource: Resource.NOTIFICATIONS, actions: [AuthAction.READ_ANY] }],
    };
    const keys = [viewer, creator];
    const create = vi.fn(async () => {
        keys.push(created);
        return created;
    });
    const module = await Test.createTestingModule({
        imports: [
            AuthModule,
            ApiKeyModule,
            GraphQLModule.forRoot<ApolloDriverConfig>({
                driver: ApolloDriver,
                autoSchemaFile: true,
                buildSchemaOptions: { skipCheck: true },
                transformSchema: (schema) => pruneSchema(schema),
                fieldResolverEnhancers: ['guards'],
                context: ({ req }) => ({ req }),
            }),
        ],
        providers: [
            PrefixedID,
            ApiKeyMutationRoot,
            { provide: APP_GUARD, useClass: TestApiKeyAuthentication },
            { provide: APP_GUARD, useClass: AuthorizationGuard },
        ],
    })
        .overrideProvider(ApiKeyService)
        .useValue({
            create,
            findCurrentByKey: async (secret: string) => keys.find(({ key }) => key === secret),
            findCurrentById: async (id: string) => keys.find((key) => key.id === id),
        })
        .compile();
    const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    try {
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
        const createKey = (key: string) =>
            app.inject({
                method: 'POST',
                url: '/graphql',
                headers: { 'x-api-key': key },
                payload: {
                    query: `mutation {
                        apiKey {
                            create(input: {
                                name: "Notification reader",
                                permissions: [{ resource: NOTIFICATIONS, actions: [READ_ANY] }]
                            }) { name }
                        }
                    }`,
                },
            });

        expect((await createKey(viewer.key)).json()).toMatchObject({
            errors: [{ path: ['apiKey', 'create'], extensions: { code: 'FORBIDDEN' } }],
        });
        expect(create).not.toHaveBeenCalled();

        expect((await createKey(creator.key)).json()).toEqual({
            data: { apiKey: { create: { name: created.name } } },
        });
        expect(create).toHaveBeenCalledWith(
            expect.objectContaining({
                roles: [],
                permissions: created.permissions,
                allowExisting: false,
            })
        );
    } finally {
        await app.close();
    }
});
