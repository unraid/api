import { execa } from 'execa';

export type ManagedBackupErrorKind =
    | 'quota'
    | 'auth'
    | 'plan_inactive'
    | 'owner_mismatch'
    | 'storage_cleared'
    | 'locked'
    | 'network'
    | 'unknown';

export const RESTIC_LOCKED_EXIT_CODE = 11;
export const RESTIC_TERMINATE_GRACE_MS = 10_000;

const stderrLimit = 4000;
const quotaPattern = /unexpected HTTP response \(507\)|507 Insufficient Storage/i;
const unauthorizedPattern = /unexpected HTTP response \(401\)|401 Unauthorized/i;
const forbiddenPattern = /unexpected HTTP response \(403\)|403 Forbidden/i;
const lockedPattern = /repository is already locked|unable to create lock in backend/i;
const networkPattern =
    /dial tcp|no such host|connection refused|connection reset|i\/o timeout|TLS handshake|network is unreachable|context deadline exceeded|server misbehaving|unexpected EOF/i;

export class ResticError extends Error {
    constructor(
        readonly kind: ManagedBackupErrorKind,
        readonly exitCode: number | null,
        readonly stderr: string,
        readonly forced = false
    ) {
        super('Restic operation failed');
    }
}

export function classifyResticFailure(exitCode: number | null, stderr: string): ManagedBackupErrorKind {
    if (quotaPattern.test(stderr)) return 'quota';
    if (unauthorizedPattern.test(stderr)) return 'auth';
    if (forbiddenPattern.test(stderr)) return 'plan_inactive';
    if (exitCode === RESTIC_LOCKED_EXIT_CODE || lockedPattern.test(stderr)) return 'locked';
    if (networkPattern.test(stderr)) return 'network';
    return 'unknown';
}

/**
 * Runs Restic and keeps its exit code and stderr. Restic 0.17 retries a write
 * the gateway refused with 507 for about fifteen minutes, so the first 507 on
 * stderr ends the run with SIGTERM, which lets Restic remove its own lock.
 * SIGKILL is sent only when Restic ignores SIGTERM for the whole grace period;
 * the caller must then unlock the repository.
 */
export async function runRestic(
    path: string,
    args: string[],
    env: Record<string, string>,
    graceMs = RESTIC_TERMINATE_GRACE_MS
): Promise<string> {
    let observed = '';
    let terminated = false;
    let forced = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const failure = (exitCode: unknown, stderr: unknown) => {
        const text = typeof stderr === 'string' && stderr ? stderr : observed;
        const code = typeof exitCode === 'number' ? exitCode : null;
        return new ResticError(
            classifyResticFailure(code, text),
            code,
            text.slice(-stderrLimit),
            forced
        );
    };
    try {
        const subprocess = execa(path, args, { env, reject: false, forceKillAfterDelay: false });
        subprocess.stderr?.on('data', (chunk: Buffer | string) => {
            observed = (observed + chunk.toString()).slice(-stderrLimit);
            if (terminated || !quotaPattern.test(observed)) return;
            terminated = true;
            subprocess.kill('SIGTERM');
            escalation = setTimeout(() => {
                forced = true;
                subprocess.kill('SIGKILL');
            }, graceMs);
        });
        const result = await subprocess;
        if (result.failed) throw failure(result.exitCode, result.stderr);
        return typeof result.stdout === 'string' ? result.stdout : '';
    } catch (error) {
        if (error instanceof ResticError) throw error;
        const details = typeof error === 'object' && error !== null ? error : {};
        throw failure(
            'exitCode' in details ? details.exitCode : null,
            'stderr' in details ? details.stderr : null
        );
    } finally {
        if (escalation) clearTimeout(escalation);
    }
}
