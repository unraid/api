import type { ApolloDriverConfig } from '@nestjs/apollo';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ApolloDriver } from '@nestjs/apollo';
import { APP_GUARD } from '@nestjs/core';
import { GraphQLModule } from '@nestjs/graphql';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import type { FastifyRequest } from 'fastify';
import { Role } from '@unraid/shared/graphql.model.js';
import { PrefixedID } from '@unraid/shared/prefixed-id-scalar.js';
import { AUTHZ_ENFORCER, AuthZModule } from 'nest-authz';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AuthorizationGuard } from '@app/unraid-api/auth/authorization.guard.js';
import { CasbinService } from '@app/unraid-api/auth/casbin/casbin.service.js';
import { BASE_POLICY, CASBIN_MODEL } from '@app/unraid-api/auth/casbin/index.js';
import { RCloneApiService } from '@app/unraid-api/graph/resolvers/rclone/rclone-api.service.js';
import { RCloneFormService } from '@app/unraid-api/graph/resolvers/rclone/rclone-form.service.js';
import {
    RCloneBackupSettingsResolver,
    RCloneRemoteResolver,
} from '@app/unraid-api/graph/resolvers/rclone/rclone.resolver.js';
import { RCloneService } from '@app/unraid-api/graph/resolvers/rclone/rclone.service.js';
import { getRequest } from '@app/utils.js';

type GraphQLResult = {
    data?: Record<string, unknown> | null;
    errors?: { extensions: { code: string } }[];
};

describe('rclone sensitive GraphQL fields', () => {
    let app: NestFastifyApplication;

    beforeAll(async () => {
        const enforcer = await new CasbinService().initializeEnforcer(CASBIN_MODEL, BASE_POLICY);
        const module = await Test.createTestingModule({
            imports: [
                AuthZModule.register({
                    enablePossession: false,
                    enforcerProvider: { provide: AUTHZ_ENFORCER, useValue: enforcer },
                    userFromContext: (context) => getRequest(context)?.user?.id ?? '',
                }),
                GraphQLModule.forRoot<ApolloDriverConfig>({
                    driver: ApolloDriver,
                    autoSchemaFile: true,
                    fieldResolverEnhancers: ['guards'],
                    context: (req: FastifyRequest) => {
                        const id = req.headers['x-api-key'];
                        return { req: { user: typeof id === 'string' ? { id } : undefined } };
                    },
                }),
            ],
            providers: [
                { provide: APP_GUARD, useClass: AuthorizationGuard },
                PrefixedID,
                RCloneBackupSettingsResolver,
                RCloneRemoteResolver,
                { provide: RCloneApiService, useValue: {} },
                {
                    provide: RCloneFormService,
                    useValue: { getFormSchemas: async () => ({}) },
                },
                {
                    provide: RCloneService,
                    useValue: {
                        getRemoteDetails: async () => [
                            {
                                name: 'remote-one',
                                type: 's3',
                                parameters: { accessKey: 'synthetic-parameter-value' },
                                config: { type: 's3', secret: 'synthetic-config-value' },
                            },
                        ],
                    },
                },
            ],
        }).compile();

        app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
    });

    afterAll(async () => {
        await app?.close();
    });

    async function execute(query: string, key: string): Promise<GraphQLResult> {
        const response = await app.inject({
            method: 'POST',
            url: '/graphql',
            headers: { 'x-api-key': key },
            payload: { query },
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<GraphQLResult>();
    }

    it('denies VIEWER access to remote values while preserving safe metadata', async () => {
        const result = await execute(
            'query { rclone { remotes { name type parameters config } } }',
            Role.VIEWER
        );

        expect(result.errors).toHaveLength(2);
        expect(result.errors?.every((error) => error.extensions.code === 'FORBIDDEN')).toBe(true);
        expect(result.data?.rclone).toMatchObject({
            remotes: [{ name: 'remote-one', type: 's3', parameters: null, config: null }],
        });
        expect(JSON.stringify(result)).not.toContain('synthetic-parameter-value');
        expect(JSON.stringify(result)).not.toContain('synthetic-config-value');
    });

    it('allows ADMIN access to remote values', async () => {
        const result = await execute(
            'query { rclone { remotes { name type parameters config } } }',
            Role.ADMIN
        );

        expect(result.errors).toBeUndefined();
        expect(result.data).toEqual({
            rclone: {
                remotes: [
                    {
                        name: 'remote-one',
                        type: 's3',
                        parameters: { accessKey: 'synthetic-parameter-value' },
                        config: { type: 's3', secret: 'synthetic-config-value' },
                    },
                ],
            },
        });
    });
});
