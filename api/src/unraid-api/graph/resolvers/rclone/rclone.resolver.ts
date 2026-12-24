import { Logger } from '@nestjs/common';
import { Args, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';

import { AuthAction, Resource } from '@unraid/shared/graphql.model.js';
import { UsePermissions } from '@unraid/shared/use-permissions.directive.js';
import { GraphQLJSON } from 'graphql-scalars';

import { RCloneApiService } from '@app/unraid-api/graph/resolvers/rclone/rclone-api.service.js';
import { RCloneFormService } from '@app/unraid-api/graph/resolvers/rclone/rclone-form.service.js';
import {
    RCloneBackupConfigForm,
    RCloneBackupSettings,
    RCloneConfigFormInput,
    RCloneRemote,
    RCloneRemoteConfig,
} from '@app/unraid-api/graph/resolvers/rclone/rclone.model.js';
import { RCloneService } from '@app/unraid-api/graph/resolvers/rclone/rclone.service.js';
import { DataSlice } from '@app/unraid-api/types/json-forms.js';

@Resolver(() => RCloneBackupSettings)
export class RCloneBackupSettingsResolver {
    private readonly logger = new Logger(RCloneBackupSettingsResolver.name);

    constructor(
        private readonly rcloneService: RCloneService,
        private readonly rcloneApiService: RCloneApiService,
        private readonly rcloneFormService: RCloneFormService
    ) {}

    @Query(() => RCloneBackupSettings)
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.FLASH,
    })
    async rclone(): Promise<RCloneBackupSettings> {
        return {} as RCloneBackupSettings;
    }

    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.FLASH,
    })
    @ResolveField(() => RCloneBackupConfigForm)
    async configForm(
        @Parent() _parent: RCloneBackupSettings,
        @Args('formOptions', { type: () => RCloneConfigFormInput, nullable: true })
        formOptions?: RCloneConfigFormInput
    ): Promise<RCloneBackupConfigForm> {
        const form = await this.rcloneFormService.getFormSchemas(formOptions ?? {});
        return {
            id: 'rcloneBackupConfigForm',
            dataSchema: form.dataSchema as { properties: DataSlice; type: 'object' },
            uiSchema: form.uiSchema,
        };
    }

    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.FLASH,
    })
    @ResolveField(() => [RCloneRemote])
    async remotes(@Parent() _parent: RCloneBackupSettings): Promise<RCloneRemote[]> {
        try {
            return await this.rcloneService.getRemoteDetails();
        } catch (error) {
            this.logger.error(`Error listing remotes: ${error}`);
            return [];
        }
    }
}

@Resolver(() => RCloneRemote)
export class RCloneRemoteResolver {
    @ResolveField(() => GraphQLJSON, { nullable: true })
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.FLASH,
    })
    parameters(@Parent() remote: RCloneRemote): Record<string, unknown> | undefined {
        return remote.parameters;
    }

    @ResolveField(() => GraphQLJSON, {
        nullable: true,
        description: 'Complete remote configuration',
    })
    @UsePermissions({
        action: AuthAction.UPDATE_ANY,
        resource: Resource.FLASH,
    })
    config(@Parent() remote: RCloneRemote): RCloneRemoteConfig | undefined {
        return remote.config;
    }
}
