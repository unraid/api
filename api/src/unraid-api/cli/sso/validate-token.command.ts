import { CommandRunner, SubCommand } from 'nest-commander';

import { LogService } from '@app/unraid-api/cli/log.service.js';
import { validateSsoToken } from '@app/unraid-api/cli/sso/validate-sso-token.js';

@SubCommand({
    name: 'validate-token',
    aliases: ['validate', 'v'],
    description: 'Returns JSON: { error: string | null, valid: boolean }',
    arguments: '<token>',
})
export class ValidateTokenCommand extends CommandRunner {
    constructor(private readonly logger: LogService) {
        super();
    }

    async run(passedParams: string[]): Promise<void> {
        const result =
            passedParams.length === 1
                ? await validateSsoToken(passedParams[0])
                : { error: 'Please pass token argument only', valid: false };
        this.logger.always(JSON.stringify(result));
        process.exit(result.valid ? 0 : 1);
    }
}
