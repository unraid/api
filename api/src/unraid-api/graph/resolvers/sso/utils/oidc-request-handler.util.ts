import { Logger } from '@nestjs/common';

import type { FastifyRequest } from '@app/unraid-api/types/fastify.js';
import { OidcService } from '@app/unraid-api/graph/resolvers/sso/core/oidc.service.js';
import { OIDC_BROWSER_COOKIE } from '@app/unraid-api/graph/resolvers/sso/session/oidc-browser-binding.js';
import { OidcStateExtractor } from '@app/unraid-api/graph/resolvers/sso/session/oidc-state-extractor.util.js';
import {
    extractRequestInfo,
    RequestInfo,
} from '@app/unraid-api/graph/resolvers/sso/utils/oidc-request-origin.util.js';

export interface OidcFlowResult {
    providerId: string;
    requestInfo: RequestInfo;
}

export interface OidcCallbackResult extends OidcFlowResult {
    paddedToken: string;
}

/**
 * Utility class to handle common OIDC request processing logic
 * between authorize and callback endpoints
 */
export class OidcRequestHandler {
    private static readonly MAX_PROVIDER_ID_LENGTH = 128;
    private static readonly MAX_STATE_LENGTH = 256;
    private static readonly MAX_REDIRECT_URI_LENGTH = 2048;

    /**
     * Extract request information from Fastify request headers
     */
    static extractRequestInfo(req: FastifyRequest): RequestInfo {
        return extractRequestInfo(req);
    }

    /**
     * Handle OIDC authorization flow
     */
    static async handleAuthorize(
        providerId: string,
        state: string,
        redirectUri: string,
        req: FastifyRequest,
        oidcService: OidcService,
        logger: Logger,
        browserBinding: string
    ): Promise<string> {
        const requestInfo = this.extractRequestInfo(req);

        logger.debug(`Authorization request - Provider: ${providerId}`);
        logger.debug(`Authorization request - Full URL: ${requestInfo.fullUrl}`);
        logger.debug(`Authorization request - Redirect URI: ${redirectUri}`);

        // Get authorization URL using the validated redirect URI and request headers
        const authUrl = await oidcService.getAuthorizationUrl({
            providerId,
            state,
            browserBinding,
            requestOrigin: redirectUri,
            requestOriginInfo: {
                protocol: requestInfo.protocol,
                host: requestInfo.host,
            },
        });

        logger.log(`Redirecting to OIDC provider: ${authUrl}`);
        return authUrl;
    }

    /**
     * Handle OIDC callback flow
     */
    static async handleCallback(
        code: string,
        state: string,
        req: FastifyRequest,
        oidcService: OidcService,
        logger: Logger
    ): Promise<OidcCallbackResult> {
        // Extract provider ID from state for routing
        const { providerId } = OidcStateExtractor.extractProviderFromState(
            state,
            oidcService.getStateService()
        );

        const requestInfo = this.extractRequestInfo(req);

        logger.debug(`Callback request - Provider: ${providerId}`);
        logger.debug(`Callback request - Full URL: ${requestInfo.fullUrl}`);
        logger.debug(`Redirect URI will be retrieved from encrypted state`);

        // Handle the callback using stored redirect URI from state and request headers
        const paddedToken = await oidcService.handleCallback({
            providerId,
            code,
            state,
            browserBinding: req.cookies?.[OIDC_BROWSER_COOKIE],
            requestOrigin: requestInfo.baseUrl,
            fullCallbackUrl: requestInfo.fullUrl,
            requestHeaders: req.headers as Record<string, string | string[] | undefined>,
        });

        return {
            providerId,
            requestInfo,
            paddedToken,
        };
    }

    /**
     * Validate required parameters for authorization flow
     */
    static validateAuthorizeParams(
        providerId: string | string[] | undefined,
        state: string | string[] | undefined,
        redirectUri: string | string[] | undefined
    ): { providerId: string; state: string; redirectUri: string } {
        if (typeof providerId !== 'string' || !providerId) {
            throw new Error('Provider ID is required');
        }
        if (typeof state !== 'string' || !state) {
            throw new Error('State parameter is required');
        }
        if (typeof redirectUri !== 'string' || !redirectUri) {
            throw new Error('Redirect URI is required');
        }
        if (
            providerId.length > OidcRequestHandler.MAX_PROVIDER_ID_LENGTH ||
            state.length > OidcRequestHandler.MAX_STATE_LENGTH ||
            redirectUri.length > OidcRequestHandler.MAX_REDIRECT_URI_LENGTH
        ) {
            throw new Error('Invalid OIDC authorization parameters');
        }

        return { providerId, state, redirectUri };
    }

    /**
     * Validate required parameters for callback flow
     */
    static validateCallbackParams(
        code: string | string[] | undefined,
        state: string | string[] | undefined
    ): { code: string; state: string } {
        if (typeof code !== 'string' || !code || typeof state !== 'string' || !state) {
            throw new Error('Missing required parameters');
        }

        return { code, state };
    }
}
