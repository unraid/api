import { createHash, timingSafeEqual } from 'node:crypto';

export const OIDC_BROWSER_COOKIE = 'unraid_oidc_browser';
export const OIDC_BROWSER_COOKIE_MAX_AGE = 12 * 60;

export function isOidcBrowserBinding(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function hashOidcBrowserBinding(binding: string): string {
    return createHash('sha256').update(binding).digest('hex');
}

export function matchesOidcBrowserBinding(expectedHash: string | undefined, binding: unknown): boolean {
    return (
        isOidcBrowserBinding(expectedHash) &&
        isOidcBrowserBinding(binding) &&
        timingSafeEqual(
            Buffer.from(expectedHash, 'hex'),
            Buffer.from(hashOidcBrowserBinding(binding), 'hex')
        )
    );
}
