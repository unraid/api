import '@app/dotenv.js';

import { LOG_LEVEL, SUPPRESS_LOGS } from '@app/environment.js';

const getUnraidApiLocation = async () => {
    const { execa } = await import('execa');
    try {
        const shellToUse = await execa('which unraid-api');
        return shellToUse.stdout.trim();
    } catch (err) {
        return '/usr/bin/unraid-api';
    }
};

const shouldLog = LOG_LEVEL === 'TRACE' && !SUPPRESS_LOGS;
try {
    const [command, subcommand, token, ...remaining] = process.argv.slice(2);
    // The WebGUI calls this during login. Avoid initializing CLI plugins on that path.
    if (
        command === 'sso' &&
        subcommand === 'validate-token' &&
        token &&
        (token === '--stdin' || !token.startsWith('-')) &&
        remaining.length === 0
    ) {
        const { validateSsoToken } = await import('@app/unraid-api/cli/sso/validate-sso-token.js');
        let browserBinding: string | undefined;
        let sessionToken = token;
        if (token === '--stdin') {
            const { text } = await import('node:stream/consumers');
            [sessionToken, browserBinding] = (await text(process.stdin)).split('\n');
        }
        const result = await validateSsoToken(sessionToken, browserBinding);
        console.log(JSON.stringify(result));
        process.exitCode = result.valid ? 0 : 1;
    } else {
        await runCli();
    }
} catch (error) {
    if (shouldLog) {
        console.error('ERROR:', error);
    }
    process.exit(1);
}

async function runCli(): Promise<void> {
    await import('json-bigint-patch');
    const { CommandFactory } = await import('nest-commander');
    const { CliModule } = await import('@app/unraid-api/cli/cli.module.js');
    const { LogService } = await import('@app/unraid-api/cli/log.service.js');
    await CommandFactory.run(CliModule, {
        cliName: 'unraid-api',
        logger: shouldLog ? new LogService() : false,
        completion: {
            fig: false,
            cmd: 'completion-script',
            nativeShell: { executablePath: await getUnraidApiLocation() },
        },
    });
    process.exit(0);
}
