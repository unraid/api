import { Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import crypto from 'crypto';

import {
    hashOidcBrowserBinding,
    isOidcBrowserBinding,
    matchesOidcBrowserBinding,
} from '@app/unraid-api/graph/resolvers/sso/session/oidc-browser-binding.js';

interface StateData {
    nonce: string;
    clientState: string;
    timestamp: number;
    providerId: string;
    redirectUri?: string;
    codeVerifier?: string;
    browserBindingHash: string;
}

interface ActiveState {
    expiresAt: number;
    providerId: string;
    scopeKey: string;
}

@Injectable()
export class OidcStateService {
    private static instanceCount = 0;
    private readonly instanceId: number;
    private readonly logger = new Logger(OidcStateService.name);
    private readonly hmacSecret: string;
    private readonly STATE_TTL_MS = 600000; // 10 minutes in milliseconds (cache-manager v7+ expects milliseconds, not seconds)
    private readonly STATE_CACHE_PREFIX = 'oidc_state:';
    private readonly MAX_ACTIVE_STATES = 256;
    private readonly MAX_ACTIVE_STATES_PER_PROVIDER = 64;
    private readonly MAX_ACTIVE_STATES_PER_SCOPE = 32;
    private readonly MAX_CLIENT_STATE_LENGTH = 256;
    private readonly MAX_REDIRECT_URI_LENGTH = 2048;
    private readonly activeStates = new Map<string, ActiveState>();
    private readonly activeStatesByProvider = new Map<string, number>();
    private readonly activeStatesByScope = new Map<string, number>();

    constructor(@Inject(CACHE_MANAGER) private cacheManager: Cache) {
        // Track instance creation
        this.instanceId = ++OidcStateService.instanceCount;

        // Always generate a new secret on API restart for security
        // This ensures state tokens cannot be reused across restarts
        this.hmacSecret = crypto.randomBytes(32).toString('hex');
        this.logger.warn(`OidcStateService instance #${this.instanceId} created with new HMAC secret`);
        this.logger.debug(`HMAC secret first 8 chars: ${this.hmacSecret.substring(0, 8)}`);
    }

    async generateSecureState(
        providerId: string,
        clientState: string,
        browserBinding: string,
        redirectUri?: string,
        codeVerifier?: string
    ): Promise<string> {
        if (
            !isOidcBrowserBinding(browserBinding) ||
            typeof providerId !== 'string' ||
            !providerId ||
            providerId.length > 128 ||
            typeof clientState !== 'string' ||
            !clientState ||
            clientState.length > this.MAX_CLIENT_STATE_LENGTH ||
            (redirectUri !== undefined &&
                (typeof redirectUri !== 'string' ||
                    redirectUri.length > this.MAX_REDIRECT_URI_LENGTH)) ||
            (codeVerifier !== undefined && typeof codeVerifier !== 'string')
        ) {
            throw new Error('Invalid OIDC authorization parameters');
        }

        this.pruneExpiredStates();

        const nonce = crypto.randomBytes(16).toString('hex');
        const timestamp = Date.now();

        const providerStateCount = this.activeStatesByProvider.get(providerId) ?? 0;
        const scopeKey = this.getStateScopeKey(providerId, redirectUri);
        const scopeStateCount = this.activeStatesByScope.get(scopeKey) ?? 0;
        if (
            this.activeStates.size >= this.MAX_ACTIVE_STATES ||
            providerStateCount >= this.MAX_ACTIVE_STATES_PER_PROVIDER ||
            scopeStateCount >= this.MAX_ACTIVE_STATES_PER_SCOPE
        ) {
            throw new Error('Too many pending OIDC authorization requests');
        }

        this.activeStates.set(nonce, {
            expiresAt: timestamp + this.STATE_TTL_MS,
            providerId,
            scopeKey,
        });
        this.activeStatesByProvider.set(providerId, providerStateCount + 1);
        this.activeStatesByScope.set(scopeKey, scopeStateCount + 1);

        // Store state data in cache
        const stateData: StateData = {
            nonce,
            clientState,
            timestamp,
            providerId,
            redirectUri,
            codeVerifier,
            browserBindingHash: hashOidcBrowserBinding(browserBinding),
        };

        // Store in cache with TTL (in milliseconds for cache-manager v7)
        const cacheKey = `${this.STATE_CACHE_PREFIX}${nonce}`;
        this.logger.debug(`Storing state with key: ${cacheKey}, TTL: ${this.STATE_TTL_MS}ms`);
        try {
            await this.cacheManager.set(cacheKey, stateData, this.STATE_TTL_MS);

            // Verify it was stored
            const verifyStored = await this.cacheManager.get(cacheKey);
            if (!verifyStored) {
                throw new Error('Unable to persist OIDC authorization state');
            }

            this.logger.debug(`State successfully stored and verified for key: ${cacheKey}`);
        } catch (error) {
            this.releaseState(nonce);
            throw error;
        }

        // Create signed state: nonce.timestamp.signature
        const dataToSign = `${nonce}.${timestamp}`;
        const signature = crypto.createHmac('sha256', this.hmacSecret).update(dataToSign).digest('hex');

        const signedState = `${dataToSign}.${signature}`;

        this.logger.debug(`Generated secure state for provider ${providerId} with nonce ${nonce}`);
        this.logger.debug(
            `Instance #${this.instanceId}, HMAC secret first 8 chars: ${this.hmacSecret.substring(0, 8)}`
        );
        this.logger.debug(`Stored redirectUri: ${redirectUri}`);
        // Return state with provider ID prefix (unencrypted) for routing
        return `${providerId}:${signedState}`;
    }

    async validateSecureState(
        state: string,
        expectedProviderId: string,
        browserBinding?: string
    ): Promise<{
        isValid: boolean;
        clientState?: string;
        redirectUri?: string;
        codeVerifier?: string;
        error?: string;
    }> {
        let parsedNonce: string | undefined;

        try {
            if (
                typeof state !== 'string' ||
                !state ||
                state.length > 4096 ||
                typeof expectedProviderId !== 'string' ||
                !expectedProviderId
            ) {
                return {
                    isValid: false,
                    error: 'Invalid state format',
                };
            }

            // Extract provider ID and signed state
            const parts = state.split(':');
            if (parts.length < 2) {
                return {
                    isValid: false,
                    error: 'Invalid state format',
                };
            }

            const providerId = parts[0];
            const signedState = parts.slice(1).join(':');

            // Validate provider ID matches
            if (providerId !== expectedProviderId) {
                this.logger.warn(
                    `State validation failed: provider mismatch. Expected ${expectedProviderId}, got ${providerId}`
                );
                return {
                    isValid: false,
                    error: 'Provider ID mismatch in state',
                };
            }

            // Parse and verify signature
            const stateParts = signedState.split('.');
            if (stateParts.length !== 3) {
                return {
                    isValid: false,
                    error: 'Invalid state format',
                };
            }

            const [nonce, timestampStr, signature] = stateParts;
            parsedNonce = nonce;
            const timestamp = parseInt(timestampStr, 10);

            if (!Number.isSafeInteger(timestamp)) {
                return {
                    isValid: false,
                    error: 'Invalid state format',
                };
            }

            // Verify signature
            const dataToSign = `${nonce}.${timestampStr}`;
            const expectedSignature = crypto
                .createHmac('sha256', this.hmacSecret)
                .update(dataToSign)
                .digest('hex');

            if (signature !== expectedSignature) {
                this.logger.warn(`State validation failed: invalid signature`);
                return {
                    isValid: false,
                    error: 'Invalid state signature',
                };
            }

            // Check timestamp expiration
            const now = Date.now();
            const age = now - timestamp;
            if (age < 0 || age > this.STATE_TTL_MS) {
                this.releaseState(nonce);
                this.logger.warn(`State validation failed: token expired (age: ${age}ms)`);
                return {
                    isValid: false,
                    error: 'State token has expired',
                };
            }

            // Check if state exists in cache (prevents replay attacks)
            const cacheKey = `${this.STATE_CACHE_PREFIX}${nonce}`;
            this.logger.debug(`Looking for nonce ${nonce} in cache with key: ${cacheKey}`);
            this.logger.debug(
                `Instance #${this.instanceId}, HMAC secret first 8 chars: ${this.hmacSecret.substring(0, 8)}`
            );
            this.logger.debug(`Cache manager type: ${this.cacheManager.constructor.name}`);

            const cachedState = await this.cacheManager.get<StateData>(cacheKey);

            if (!cachedState) {
                this.releaseState(nonce);
                this.logger.warn(
                    `State validation failed: nonce ${nonce} not found in cache (possible replay attack)`
                );
                this.logger.warn(`Cache key checked: ${cacheKey}`);

                return {
                    isValid: false,
                    error: 'State token not found or already used',
                };
            }

            // Verify the cached provider ID matches
            if (cachedState.providerId !== expectedProviderId) {
                this.releaseState(nonce);
                this.logger.warn(`State validation failed: cached provider mismatch`);
                return {
                    isValid: false,
                    error: 'Invalid state token',
                };
            }

            if (!matchesOidcBrowserBinding(cachedState.browserBindingHash, browserBinding)) {
                return { isValid: false, error: 'Invalid OIDC browser binding' };
            }

            // Remove from cache to prevent reuse.
            if (!(await this.cacheManager.del(cacheKey))) {
                return { isValid: false, error: 'State token not found or already used' };
            }
            this.releaseState(nonce);

            this.logger.debug(`State validation successful for provider ${expectedProviderId}`);
            return {
                isValid: true,
                clientState: cachedState.clientState,
                redirectUri: cachedState.redirectUri,
                codeVerifier: cachedState.codeVerifier,
            };
        } catch (error) {
            if (parsedNonce) {
                this.releaseState(parsedNonce);
            }
            this.logger.error(
                `State validation error: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
            return {
                isValid: false,
                error: 'Invalid state token',
            };
        }
    }

    private pruneExpiredStates(now = Date.now()): void {
        for (const [nonce, state] of this.activeStates) {
            if (state.expiresAt <= now) {
                this.releaseState(nonce);
            }
        }
    }

    private getStateScopeKey(providerId: string, redirectUri?: string): string {
        return JSON.stringify([providerId, redirectUri ?? '']);
    }

    private releaseState(nonce: string): void {
        const state = this.activeStates.get(nonce);
        if (!state) {
            return;
        }

        this.activeStates.delete(nonce);
        const providerStateCount = this.activeStatesByProvider.get(state.providerId) ?? 0;
        if (providerStateCount <= 1) {
            this.activeStatesByProvider.delete(state.providerId);
        } else {
            this.activeStatesByProvider.set(state.providerId, providerStateCount - 1);
        }

        const scopeStateCount = this.activeStatesByScope.get(state.scopeKey) ?? 0;
        if (scopeStateCount <= 1) {
            this.activeStatesByScope.delete(state.scopeKey);
        } else {
            this.activeStatesByScope.set(state.scopeKey, scopeStateCount - 1);
        }
    }

    extractProviderFromLegacyState(state: string): { providerId: string; originalState: string } {
        // Backward compatibility: handle old format states
        const parts = state.split(':');
        if (parts.length >= 2 && !state.includes('.')) {
            // Old format: providerId:clientState
            return {
                providerId: parts[0],
                originalState: parts.slice(1).join(':'),
            };
        }

        // New format (JWT) or unknown format
        return {
            providerId: '',
            originalState: state,
        };
    }

    extractProviderFromState(state: string): string | null {
        // Extract provider ID from state prefix (no decryption needed)
        const parts = state.split(':');
        if (parts.length >= 2) {
            return parts[0];
        }
        return null;
    }

    // Cleanup is now handled by cache TTL
}
