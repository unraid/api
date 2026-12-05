import { controlPlaneOrigin } from '../tunnel/control-plane.js';

export type ManagedBackupRefusalReason = 'backup_not_entitled' | 'backup_owner_mismatch';

export class ManagedBackupRequestError extends Error {
    constructor(
        readonly status: number | null,
        readonly reason: ManagedBackupRefusalReason | null
    ) {
        super(status === null ? 'Connect request failed' : `Connect request refused (${status})`);
    }
}

/**
 * Calls a managed backup route and keeps the typed refusal the control plane
 * sends when the plan has no backup storage (403) or the server belongs to
 * another account (409). Older control planes answer 500 with no reason.
 */
export async function requestManagedBackup(
    base: string,
    key: string,
    path: string,
    method: 'GET' | 'POST',
    requestBody: object = {}
): Promise<unknown> {
    if (!key) throw new Error('Sign in to Unraid Connect first');
    let response: Response;
    try {
        response = await fetch(new URL(path, controlPlaneOrigin(base)), {
            method,
            headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
            ...(method === 'GET' ? {} : { body: JSON.stringify(requestBody) }),
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
        });
    } catch {
        throw new ManagedBackupRequestError(null, null);
    }
    const body: unknown = await response.json().catch(() => null);
    if (response.status !== 200) {
        throw new ManagedBackupRequestError(response.status, refusalReason(response.status, body));
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('Invalid Connect response');
    }
    return body;
}

function refusalReason(status: number, body: unknown): ManagedBackupRefusalReason | null {
    if (!body || typeof body !== 'object' || !('reason' in body)) return null;
    if (status === 403 && body.reason === 'backup_not_entitled') return 'backup_not_entitled';
    if (status === 409 && body.reason === 'backup_owner_mismatch') return 'backup_owner_mismatch';
    return null;
}
