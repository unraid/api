import { ConfigService } from '@nestjs/config';
import { readFile } from 'node:fs/promises';

import { SocketConfigService } from '@unraid/shared/services/socket-config.service.js';
import { print } from 'graphql/language/printer.js';
import { Agent, fetch } from 'undici';

import type { ValidateOidcSessionQuery } from '@app/unraid-api/cli/generated/graphql.js';
import { PATHS_LOCAL_SESSION_FILE } from '@app/environment.js';
import { VALIDATE_OIDC_SESSION_QUERY } from '@app/unraid-api/cli/queries/validate-oidc-session.query.js';
import {
    isOidcBrowserBinding,
    OIDC_BROWSER_COOKIE,
} from '@app/unraid-api/graph/resolvers/sso/session/oidc-browser-binding.js';

type ValidationResult = { error: null; valid: true; username: string } | { error: string; valid: false };

export async function validateSsoToken(
    token: string,
    browserBinding?: string
): Promise<ValidationResult> {
    if (!token.trim()) {
        return { error: 'Invalid token provided', valid: false };
    }

    const socketConfig = new SocketConfigService(new ConfigService());
    const socketPath = socketConfig.isRunningOnSocket() ? socketConfig.getSocketPath() : undefined;
    const dispatcher = socketPath ? new Agent({ connect: { socketPath } }) : undefined;
    try {
        const localSession = await readFile(PATHS_LOCAL_SESSION_FILE, 'utf8').catch(() => null);
        if (!localSession) {
            return {
                error: 'Failed to validate OIDC session: No valid local session found',
                valid: false,
            };
        }

        const response = await fetch(
            socketPath ? 'http://localhost/graphql' : socketConfig.getApiAddress('http'),
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: 'http://localhost',
                    ...(isOidcBrowserBinding(browserBinding) && {
                        Cookie: `${OIDC_BROWSER_COOKIE}=${browserBinding}`,
                    }),
                    'x-local-session': localSession,
                },
                body: JSON.stringify({
                    operationName: 'ValidateOidcSession',
                    query: print(VALIDATE_OIDC_SESSION_QUERY),
                    variables: { token },
                }),
                dispatcher,
                redirect: 'error',
                signal: AbortSignal.timeout(10_000),
            }
        );
        if (!response.ok) {
            await response.body?.cancel();
            return { error: `Failed to validate OIDC session: HTTP ${response.status}`, valid: false };
        }

        const { data, errors } = (await response.json()) as {
            data?: ValidateOidcSessionQuery;
            errors?: unknown[];
        };
        if (errors?.length) {
            return { error: 'OIDC validator returned a GraphQL error', valid: false };
        }
        if (data?.validateOidcSession?.valid === true) {
            return { error: null, valid: true, username: data.validateOidcSession.username || 'root' };
        }
        return { error: 'Invalid OIDC session token', valid: false };
    } catch {
        // The WebGUI writes CLI output to its logs.
        return { error: 'Failed to validate OIDC session', valid: false };
    } finally {
        await dispatcher?.destroy();
    }
}
