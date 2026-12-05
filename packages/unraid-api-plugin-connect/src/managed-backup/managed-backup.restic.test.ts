import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ResticError, runRestic } from './managed-backup.restic.js';

const refusal =
    'Save(<lock/0123456789>) failed: unexpected HTTP response (507): 507 Insufficient Storage';

describe('runRestic', () => {
    let directory: string;
    let log: string;

    const program = async (body: string) => {
        const path = join(directory, 'restic');
        await writeFile(path, `#!/bin/sh\n${body}\n`);
        await chmod(path, 0o755);
        return path;
    };
    const failure = (run: Promise<string>) =>
        run.then(
            () => {
                throw new Error('Restic was expected to fail');
            },
            (error: unknown) => {
                if (!(error instanceof ResticError)) throw error;
                return error;
            }
        );

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'managed-backup-restic-'));
        log = join(directory, 'signals.log');
    });

    afterEach(async () => {
        await rm(directory, { recursive: true, force: true });
    });

    it('returns stdout from a successful command', async () => {
        const path = await program('echo "$1 $RESTIC_REST_USERNAME"');
        await expect(runRestic(path, ['snapshots'], { RESTIC_REST_USERNAME: 'user' })).resolves.toBe(
            'snapshots user'
        );
    });

    it('keeps the exit code and stderr of a failed command', async () => {
        const path = await program('echo "repository is already locked" >&2; exit 11');
        const error = await failure(runRestic(path, ['backup'], {}));
        expect(error).toMatchObject({ kind: 'locked', exitCode: 11, forced: false });
        expect(error.stderr).toContain('already locked');
    });

    it('ends a command that keeps retrying a quota refusal with SIGTERM', async () => {
        const path = await program(
            `sleep 30 &\npid=$!\ntrap 'kill $pid; echo TERM >> "${log}"; exit 130' TERM\necho "${refusal}" >&2\nwait`
        );
        const started = Date.now();
        const error = await failure(runRestic(path, ['backup'], {}, 5_000));
        expect(Date.now() - started).toBeLessThan(4_000);
        expect(error).toMatchObject({ kind: 'quota', forced: false });
        expect(await readFile(log, 'utf8')).toBe('TERM\n');
    });

    it('kills a command that ignores SIGTERM only after the grace period', async () => {
        const path = await program(`trap '' TERM\necho "${refusal}" >&2\nexec sleep 30`);
        const started = Date.now();
        const error = await failure(runRestic(path, ['backup'], {}, 300));
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        expect(error).toMatchObject({ kind: 'quota', forced: true });
    });

    it('reports a missing binary as an unknown failure', async () => {
        const error = await failure(runRestic(join(directory, 'missing'), ['backup'], {}));
        expect(error).toMatchObject({ kind: 'unknown', exitCode: null });
    });
});
