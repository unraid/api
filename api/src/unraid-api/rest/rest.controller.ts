import {
    Controller,
    Get,
    Logger,
    Param,
    Query,
    Req,
    Res,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { randomBytes } from 'node:crypto';

import { AuthAction, Resource } from '@unraid/shared/graphql.model.js';
import { UsePermissions } from '@unraid/shared/use-permissions.directive.js';
import { serialize } from 'cookie';
import escapeHtml from 'escape-html';

import type { CustomizationType } from '@app/unraid-api/rest/rest.service.js';
import type { FastifyReply, FastifyRequest } from '@app/unraid-api/types/fastify.js';
import { FastifyThrottlerGuard } from '@app/unraid-api/auth/fastify-throttler.guard.js';
import { Public } from '@app/unraid-api/auth/public.decorator.js';
import { OidcConfigPersistence } from '@app/unraid-api/graph/resolvers/sso/core/oidc-config.service.js';
import { OidcService } from '@app/unraid-api/graph/resolvers/sso/core/oidc.service.js';
import {
    OIDC_BROWSER_COOKIE,
    OIDC_BROWSER_COOKIE_MAX_AGE,
} from '@app/unraid-api/graph/resolvers/sso/session/oidc-browser-binding.js';
import { OidcRequestHandler } from '@app/unraid-api/graph/resolvers/sso/utils/oidc-request-handler.util.js';
import { RestService } from '@app/unraid-api/rest/rest.service.js';
import { validateRedirectUri } from '@app/unraid-api/utils/redirect-uri-validator.js';

@Controller()
export class RestController {
    protected logger = new Logger(RestController.name);
    protected oidcLogger = new Logger('OidcRestController');

    constructor(
        private readonly restService: RestService,
        private readonly oidcService: OidcService,
        private readonly oidcConfig: OidcConfigPersistence
    ) {}

    @Get('/')
    @Public()
    async getRoot() {
        return 'OK';
    }

    @Get('/graphql/api/customizations/:type')
    @UsePermissions({
        action: AuthAction.READ_ANY,
        resource: Resource.CUSTOMIZATIONS,
    })
    async getCustomizations(@Param('type') type: string, @Res() res: FastifyReply) {
        const validTypes: CustomizationType[] = ['banner', 'case'];
        if (!validTypes.includes(type as CustomizationType)) {
            throw new Error('Invalid Customization Type');
        }

        try {
            const customization = await this.restService.getCustomizationStream(
                type as CustomizationType
            );
            return res.status(200).type(customization.contentType).send(customization.stream);
        } catch (error: unknown) {
            this.logger.error(error);
            return res.status(500).send(`Error: Failed to get customizations`);
        }
    }

    @Get(
        process.env.NODE_ENV === 'development'
            ? ['/graphql/api/auth/oidc/authorize/:providerId', '/api/auth/oidc/authorize/:providerId']
            : ['/graphql/api/auth/oidc/authorize/:providerId']
    )
    @Public()
    @UseGuards(FastifyThrottlerGuard)
    @Throttle({ default: { limit: 10, ttl: 60_000 } })
    async oidcAuthorize(
        @Param('providerId') providerId: string,
        @Query('state') state: string | string[] | undefined,
        @Query('redirect_uri') redirectUri: string | string[] | undefined,
        @Req() req: FastifyRequest,
        @Res() res: FastifyReply,
        @Query('origin_redirect') originRedirect?: string | string[]
    ) {
        try {
            const params = OidcRequestHandler.validateAuthorizeParams(providerId, state, redirectUri);

            // Security validation: validate redirect_uri with support for allowed origins
            const requestInfo = OidcRequestHandler.extractRequestInfo(req);

            // Get allowed origins from OIDC config
            const config = await this.oidcConfig.getConfig();
            const allowedOrigins = config?.defaultAllowedOrigins;

            // Validate the redirect URI using the centralized validator
            const validation = validateRedirectUri(
                params.redirectUri,
                requestInfo.protocol,
                requestInfo.host,
                this.oidcLogger,
                allowedOrigins
            );

            if (!validation.isValid) {
                this.oidcLogger.warn(`Invalid redirect_uri: ${validation.reason}`);
                return res
                    .status(400)
                    .send(
                        `Invalid redirect_uri: ${escapeHtml(params.redirectUri)}. ${escapeHtml(validation.reason || 'Unknown validation error')}. Please add this callback URI to Settings → Management Access → Allowed Redirect URIs`
                    );
            }

            const callbackUrl = new URL(params.redirectUri);
            const requestUrl = new URL(requestInfo.baseUrl);
            res.header('Cache-Control', 'no-store');

            // Visit the callback host once. A reverse proxy can still report its upstream host.
            if (callbackUrl.hostname !== requestUrl.hostname && originRedirect !== '1') {
                const authorizeUrl = new URL(
                    `/graphql/api/auth/oidc/authorize/${encodeURIComponent(params.providerId)}`,
                    callbackUrl.origin
                );
                authorizeUrl.searchParams.set('state', params.state);
                authorizeUrl.searchParams.set('redirect_uri', params.redirectUri);
                authorizeUrl.searchParams.set('origin_redirect', '1');
                return res.status(302).header('Location', authorizeUrl.href).send();
            }

            const browserBinding = randomBytes(32).toString('hex');
            const authUrl = await OidcRequestHandler.handleAuthorize(
                params.providerId,
                params.state,
                params.redirectUri,
                req,
                this.oidcService,
                this.oidcLogger,
                browserBinding
            );

            res.header(
                'Set-Cookie',
                serialize(OIDC_BROWSER_COOKIE, browserBinding, {
                    httpOnly: true,
                    sameSite: 'lax',
                    secure: callbackUrl.protocol === 'https:',
                    path: '/',
                    maxAge: OIDC_BROWSER_COOKIE_MAX_AGE,
                })
            );

            // Manually set redirect headers for better proxy compatibility
            res.status(302);
            res.header('Location', authUrl);
            return res.send();
        } catch (error: unknown) {
            this.oidcLogger.error(`OIDC authorize error for provider ${providerId}:`, error);

            // Log more details about the error
            if (error instanceof Error) {
                this.oidcLogger.error(`Error message: ${error.message}`);
                if (error.stack) {
                    this.oidcLogger.debug(`Stack trace: ${error.stack}`);
                }
            }

            return res.status(400).send('Invalid provider or configuration');
        }
    }

    @Get(
        process.env.NODE_ENV === 'development'
            ? ['/graphql/api/auth/oidc/callback', '/api/auth/oidc/callback']
            : ['/graphql/api/auth/oidc/callback']
    )
    @Public()
    @UseGuards(FastifyThrottlerGuard)
    @Throttle({ default: { limit: 10, ttl: 60_000 } })
    async oidcCallback(
        @Query('code') code: string | string[] | undefined,
        @Query('state') state: string | string[] | undefined,
        @Req() req: FastifyRequest,
        @Res() res: FastifyReply
    ) {
        try {
            // Validate required parameters
            const params = OidcRequestHandler.validateCallbackParams(code, state);

            // Handle callback flow
            const result = await OidcRequestHandler.handleCallback(
                params.code,
                params.state,
                req,
                this.oidcService,
                this.oidcLogger
            );

            // Redirect to login page with the token in hash to keep it out of server logs
            const loginUrl = `/login#token=${encodeURIComponent(result.paddedToken)}`;

            // Manually set redirect headers for better proxy compatibility
            res.header('Cache-Control', 'no-store');
            res.header('Pragma', 'no-cache');
            res.header('Expires', '0');
            res.status(302);
            res.header('Location', loginUrl);
            return res.send();
        } catch (error: unknown) {
            this.oidcLogger.error(`OIDC callback error: ${error}`);

            // Use a generic error message to avoid leaking sensitive information
            const errorMessage = 'Authentication failed';

            // Log detailed error for debugging but don't expose to user
            if (error instanceof UnauthorizedException) {
                this.oidcLogger.debug(`UnauthorizedException occurred during OIDC callback`);
            } else if (error instanceof Error) {
                this.oidcLogger.debug(`Error during OIDC callback: ${error.message}`);
            }

            const loginUrl = `/login#error=${encodeURIComponent(errorMessage)}`;

            res.status(302);
            res.header('Location', loginUrl);
            return res.send();
        }
    }
}
