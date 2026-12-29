import { Args, ResolveField, Resolver } from '@nestjs/graphql';

import { AuthAction, Resource, Role } from '@unraid/shared/graphql.model.js';
import { UsePermissions } from '@unraid/shared/use-permissions.directive.js';

import { ApiKeyService } from '@app/unraid-api/auth/api-key.service.js';
import { AuthService } from '@app/unraid-api/auth/auth.service.js';
import { GraphqlUser } from '@app/unraid-api/auth/user.decorator.js';
import {
    AddRoleForApiKeyInput,
    ApiKey,
    CreateApiKeyInput,
    DeleteApiKeyInput,
    RemoveRoleFromApiKeyInput,
    UpdateApiKeyInput,
} from '@app/unraid-api/graph/resolvers/api-key/api-key.model.js';
import { ApiKeyMutations } from '@app/unraid-api/graph/resolvers/mutation/mutation.model.js';
import { UserAccount } from '@app/unraid-api/graph/user/user.model.js';

@Resolver(() => ApiKeyMutations)
export class ApiKeyMutationsResolver {
    constructor(
        private authService: AuthService,
        private apiKeyService: ApiKeyService
    ) {}

    @UsePermissions({
        action: AuthAction.CREATE_ANY,
        resource: Resource.API_KEY,
    })
    @ResolveField(() => ApiKey, { description: 'Create an API key' })
    async create(
        @Args('input') input: CreateApiKeyInput,
        @GraphqlUser() user: UserAccount
    ): Promise<ApiKey> {
        const creationPolicy = await this.authService.authorizeApiKeyCreation(user, input);
        const apiKey = await this.apiKeyService.create({
            name: input.name,
            description: input.description ?? undefined,
            roles: input.roles ?? [],
            permissions: input.permissions ?? [],
            overwrite: input.overwrite ?? false,
            ...creationPolicy,
        });
        await this.authService.refreshCommittedApiKeyAuthorization(apiKey.id);
        return apiKey;
    }

    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.API_KEY,
    })
    @ResolveField(() => Boolean, { description: 'Add a role to an API key' })
    async addRole(
        @Args('input') input: AddRoleForApiKeyInput,
        @GraphqlUser() user: UserAccount
    ): Promise<boolean> {
        this.authService.requireApiKeyAdministrator(user);
        return this.authService.addRoleToApiKey(input.apiKeyId, Role[input.role]);
    }

    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.API_KEY,
    })
    @ResolveField(() => Boolean, { description: 'Remove a role from an API key' })
    async removeRole(
        @Args('input') input: RemoveRoleFromApiKeyInput,
        @GraphqlUser() user: UserAccount
    ): Promise<boolean> {
        this.authService.requireApiKeyAdministrator(user);
        return this.authService.removeRoleFromApiKey(input.apiKeyId, Role[input.role]);
    }

    @UsePermissions({
        action: AuthAction.DELETE_ANY,
        resource: Resource.API_KEY,
    })
    @ResolveField(() => Boolean, { description: 'Delete one or more API keys' })
    async delete(
        @Args('input') input: DeleteApiKeyInput,
        @GraphqlUser() user: UserAccount
    ): Promise<boolean> {
        this.authService.requireApiKeyAdministrator(user);
        await this.apiKeyService.deleteApiKeys(input.ids);
        await Promise.all(
            input.ids.map((id) => this.authService.refreshCommittedApiKeyAuthorization(id))
        );
        return true;
    }

    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.API_KEY,
    })
    @ResolveField(() => ApiKey, { description: 'Update an API key' })
    async update(
        @Args('input') input: UpdateApiKeyInput,
        @GraphqlUser() user: UserAccount
    ): Promise<ApiKey> {
        this.authService.requireApiKeyAdministrator(user);
        const apiKey = await this.apiKeyService.update(input);
        await this.authService.refreshCommittedApiKeyAuthorization(apiKey.id);
        return apiKey;
    }
}
