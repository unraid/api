import { CacheModule } from '@nestjs/cache-manager';
import { Test, TestingModule } from '@nestjs/testing';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OidcStateService } from '@app/unraid-api/graph/resolvers/sso/session/oidc-state.service.js';

const browserBinding = 'a'.repeat(64);

describe('OidcStateService', () => {
    let service: OidcStateService;
    let module: TestingModule;

    beforeEach(async () => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        // Set a deterministic system time for consistent testing
        vi.setSystemTime(new Date('2024-01-01T00:00:00Z'));

        module = await Test.createTestingModule({
            imports: [CacheModule.register()],
            providers: [OidcStateService],
        }).compile();

        service = module.get<OidcStateService>(OidcStateService);
    });

    afterEach(async () => {
        vi.useRealTimers();
        // Close the testing module to prevent handle leaks
        if (module) {
            await module.close();
        }
    });

    describe('generateSecureState', () => {
        it('should generate a state with provider prefix and signed token', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';
            const redirectUri = 'https://example.com/callback';

            const state = await service.generateSecureState(
                providerId,
                clientState,
                browserBinding,
                redirectUri
            );

            expect(state).toBeTruthy();
            expect(typeof state).toBe('string');
            expect(state.startsWith(`${providerId}:`)).toBe(true);

            // Extract signed portion and verify format (nonce.timestamp.signature)
            const signed = state.substring(providerId.length + 1);
            expect(signed.split('.').length).toBe(3);
        });

        it('should generate unique states for each call', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';
            const redirectUri = 'https://example.com/callback';

            const state1 = await service.generateSecureState(
                providerId,
                clientState,
                browserBinding,
                redirectUri
            );
            const state2 = await service.generateSecureState(
                providerId,
                clientState,
                browserBinding,
                redirectUri
            );

            expect(state1).not.toBe(state2);
        });

        it('limits pending states for a provider and redirect URI, then releases a completed state', async () => {
            const providerId = 'test-provider';
            const redirectUri = 'https://example.com/callback';
            const states = await Promise.all(
                Array.from({ length: 32 }, (_, index) =>
                    service.generateSecureState(
                        providerId,
                        `client-state-${index}`,
                        browserBinding,
                        redirectUri
                    )
                )
            );

            await expect(
                service.generateSecureState(providerId, 'overflow', browserBinding, redirectUri)
            ).rejects.toThrow('Too many pending OIDC authorization requests');

            expect(
                (await service.validateSecureState(states[0], providerId, browserBinding)).isValid
            ).toBe(true);
            await expect(
                service.generateSecureState(providerId, 'replacement', browserBinding, redirectUri)
            ).resolves.toMatch(/^test-provider:/);
        });

        it('reclaims expired pending state capacity', async () => {
            const providerId = 'test-provider';
            const redirectUri = 'https://example.com/callback';
            for (let index = 0; index < 32; index++) {
                await service.generateSecureState(
                    providerId,
                    `client-state-${index}`,
                    browserBinding,
                    redirectUri
                );
            }

            vi.advanceTimersByTime(10 * 60 * 1000 + 1);

            await expect(
                service.generateSecureState(providerId, 'new-client-state', browserBinding, redirectUri)
            ).resolves.toMatch(/^test-provider:/);
        });

        it('should work without redirectUri parameter (backwards compatibility)', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);

            expect(state).toBeTruthy();
            expect(state.startsWith(`${providerId}:`)).toBe(true);
        });

        it('should store state data in cache and retrieve it', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';
            const redirectUri = 'https://example.com/callback';

            const state = await service.generateSecureState(
                providerId,
                clientState,
                browserBinding,
                redirectUri
            );
            const validation = await service.validateSecureState(state, providerId, browserBinding);

            expect(validation.isValid).toBe(true);
            expect(validation.clientState).toBe(clientState);
            expect(validation.redirectUri).toBe(redirectUri);
        });

        it('should store and return the PKCE verifier with the state', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';
            const redirectUri = 'https://example.com/callback';
            const codeVerifier = 'pkce-code-verifier';

            const state = await service.generateSecureState(
                providerId,
                clientState,
                browserBinding,
                redirectUri,
                codeVerifier
            );
            const validation = await service.validateSecureState(state, providerId, browserBinding);

            expect(validation.isValid).toBe(true);
            expect(validation.codeVerifier).toBe(codeVerifier);
        });
    });

    describe('validateSecureState', () => {
        it('requires a matching browser binding before consuming authorization state', async () => {
            const providerId = 'test-provider';
            const state = await service.generateSecureState(providerId, 'client-state', browserBinding);

            await expect(service.validateSecureState(state, providerId)).resolves.toMatchObject({
                isValid: false,
            });
            await expect(
                service.validateSecureState(state, providerId, 'b'.repeat(64))
            ).resolves.toMatchObject({ isValid: false });
            await expect(
                service.validateSecureState(state, providerId, browserBinding)
            ).resolves.toMatchObject({ isValid: true });
        });

        it('should validate a valid state token', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);
            const result = await service.validateSecureState(state, providerId, browserBinding);

            expect(result.isValid).toBe(true);
            expect(result.clientState).toBe(clientState);
            expect(result.error).toBeUndefined();
        });

        it('should validate a state token with redirectUri', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';
            const redirectUri = 'https://example.com/callback';

            const state = await service.generateSecureState(
                providerId,
                clientState,
                browserBinding,
                redirectUri
            );
            const result = await service.validateSecureState(state, providerId, browserBinding);

            expect(result.isValid).toBe(true);
            expect(result.clientState).toBe(clientState);
            expect(result.redirectUri).toBe(redirectUri);
            expect(result.error).toBeUndefined();
        });

        it('should reject state with wrong provider ID', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);
            const result = await service.validateSecureState(
                state,
                'different-provider',
                browserBinding
            );

            expect(result.isValid).toBe(false);
            expect(result.error).toContain('Provider ID mismatch');
        });

        it('should reject expired state tokens', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);

            // Advance time by 11 minutes (past the 10-minute TTL)
            vi.advanceTimersByTime(11 * 60 * 1000);

            const result = await service.validateSecureState(state, providerId, browserBinding);

            expect(result.isValid).toBe(false);
            expect(result.error).toContain('expired');
        });

        it('should reject reused state tokens', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);

            // First validation should succeed
            const result1 = await service.validateSecureState(state, providerId, browserBinding);
            expect(result1.isValid).toBe(true);

            // Second validation should fail (replay attack prevention)
            const result2 = await service.validateSecureState(state, providerId, browserBinding);
            expect(result2.isValid).toBe(false);
            expect(result2.error).toContain('not found or already used');
        });

        it('should reject invalid state tokens', async () => {
            const providerId = 'test-provider';
            const invalidState = `${providerId}:invalid-format`;

            const result = await service.validateSecureState(invalidState, providerId, browserBinding);

            expect(result.isValid).toBe(false);
            expect(result.error).toBeTruthy();
        });

        it('should reject tampered state tokens', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);
            // Tamper with the signature
            const tamperedState = state.substring(0, state.length - 5) + 'xxxxx';

            const result = await service.validateSecureState(tamperedState, providerId, browserBinding);

            expect(result.isValid).toBe(false);
            expect(result.error).toContain('signature');
        });
    });

    describe('extractProviderFromState', () => {
        it('should extract provider ID from state', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);
            const extracted = service.extractProviderFromState(state);

            expect(extracted).toBe(providerId);
        });

        it('should return null for invalid state format', () => {
            const invalidState = 'invalid-state-without-colon';
            const extracted = service.extractProviderFromState(invalidState);

            expect(extracted).toBeNull();
        });
    });

    describe('extractProviderFromLegacyState', () => {
        it('should handle legacy state format', () => {
            const legacyState = 'provider-id:client-state-value';
            const result = service.extractProviderFromLegacyState(legacyState);

            expect(result.providerId).toBe('provider-id');
            expect(result.originalState).toBe('client-state-value');
        });

        it('should handle new signed state format', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);
            const result = service.extractProviderFromLegacyState(state);

            // New format should not be recognized as legacy
            expect(result.providerId).toBe('');
            expect(result.originalState).toBe(state);
        });
    });

    describe('cache TTL', () => {
        it('should remove state from cache after successful validation', async () => {
            const providerId = 'test-provider';
            const clientState = 'client-state-123';

            const state = await service.generateSecureState(providerId, clientState, browserBinding);

            // First validation should succeed
            const result1 = await service.validateSecureState(state, providerId, browserBinding);
            expect(result1.isValid).toBe(true);

            // Second validation should fail (state was removed after first use)
            const result2 = await service.validateSecureState(state, providerId, browserBinding);
            expect(result2.isValid).toBe(false);
            expect(result2.error).toContain('not found or already used');
        });
    });
});
