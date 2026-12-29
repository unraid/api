import { Module } from '@nestjs/common';

import { AuthModule } from '@app/unraid-api/auth/auth.module.js';
import { ApiKeyFormResolver } from '@app/unraid-api/graph/resolvers/api-key/api-key-form.resolver.js';
import { ApiKeyFormService } from '@app/unraid-api/graph/resolvers/api-key/api-key-form.service.js';
import { ApiKeyPermissionsResolver } from '@app/unraid-api/graph/resolvers/api-key/api-key-permissions.resolver.js';
import { ApiKeyMutationsResolver } from '@app/unraid-api/graph/resolvers/api-key/api-key.mutation.js';
import { ApiKeyResolver } from '@app/unraid-api/graph/resolvers/api-key/api-key.resolver.js';

@Module({
    imports: [AuthModule],
    providers: [
        ApiKeyResolver,
        ApiKeyMutationsResolver,
        ApiKeyPermissionsResolver,
        ApiKeyFormService,
        ApiKeyFormResolver,
    ],
    exports: [AuthModule, ApiKeyResolver, ApiKeyFormService],
})
export class ApiKeyModule {}
