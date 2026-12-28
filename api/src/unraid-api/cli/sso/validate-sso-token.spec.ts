import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { validateSsoToken } from '@app/unraid-api/cli/sso/validate-sso-token.js';

const { directory, sessionFile, socketPath } = await vi.hoisted(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'sso-'));
    return {
        directory,
        sessionFile: join(directory, 'session'),
        socketPath: join(directory, 'api.sock'),
    };
});

vi.mock('@app/environment.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@app/environment.js')>()),
    PATHS_LOCAL_SESSION_FILE: sessionFile,
}));

describe('validateSsoToken', () => {
    const session = 'test-local-session';
    const browserBinding = 'a'.repeat(64);
    const requests: unknown[] = [];
    const server = createServer(async (request, response) => {
        request.setEncoding('utf8');
        let body = '';
        for await (const chunk of request) {
            body += chunk;
        }
        const { operationName, variables } = JSON.parse(body);
        requests.push({
            method: request.method,
            path: request.url,
            origin: request.headers.origin,
            session: request.headers['x-local-session'],
            browserCookie: request.headers.cookie,
            operationName,
            variables,
        });
        if (variables.token === 'redirect') {
            response.writeHead(302, { Location: '/other' }).end();
            return;
        }
        response.setHeader('Content-Type', 'application/json');
        if (variables.token === 'graphql-error') {
            response.end(
                JSON.stringify({
                    data: { validateOidcSession: { valid: true, username: 'root' } },
                    errors: [{ message: 'private response detail' }],
                })
            );
            return;
        }
        if (variables.token === 'malformed-response') {
            response.end('private response detail');
            return;
        }
        const valid = variables.token === 'accepted';
        response.end(JSON.stringify({ data: { validateOidcSession: { valid, username: 'root' } } }));
    });

    beforeAll(async () => {
        await writeFile(sessionFile, session, { mode: 0o600 });
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    });

    afterEach(() => {
        requests.length = 0;
        vi.unstubAllEnvs();
    });

    afterAll(async () => {
        await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve()))
        );
        await rm(directory, { recursive: true });
    });

    it('uses the existing GraphQL validator and local session on the API socket', async () => {
        vi.stubEnv('PORT', socketPath);
        await expect(validateSsoToken('accepted', browserBinding)).resolves.toEqual({
            error: null,
            valid: true,
            username: 'root',
        });
        expect(requests).toEqual([
            {
                method: 'POST',
                path: '/graphql',
                origin: 'http://localhost',
                session,
                browserCookie: `unraid_oidc_browser=${browserBinding}`,
                operationName: 'ValidateOidcSession',
                variables: { token: 'accepted' },
            },
        ]);
        await expect(readFile(sessionFile, 'utf8')).resolves.toBe(session);
    });

    it.each(['rejected', 'redirect'])('rejects %s without retrying the request', async (token) => {
        vi.stubEnv('PORT', socketPath);
        await expect(validateSsoToken(token)).resolves.toMatchObject({ valid: false });
        expect(requests).toHaveLength(1);
    });

    it.each([
        ['graphql-error', 'OIDC validator returned a GraphQL error'],
        ['malformed-response', 'Failed to validate OIDC session'],
    ])('rejects %s without returning response details', async (token, error) => {
        vi.stubEnv('PORT', socketPath);
        await expect(validateSsoToken(token)).resolves.toEqual({ valid: false, error });
    });
});
