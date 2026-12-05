import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectConfigPersister } from '../config/config.persistence.js';
import { ManagedBackupRequestError } from './managed-backup.request.js';
import { classifyResticFailure } from './managed-backup.restic.js';
import {
    cronMatches,
    IncorrectRecoveryPhraseError,
    ManagedBackupService,
    ManagedBackupSignedOutError,
    ManagedBackupStorageClearedError,
    recoveryPhraseIsUsable,
} from './managed-backup.service.js';
import { ManagedBackupStore } from './managed-backup.store.js';

const execaMock = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: execaMock }));

const quotaRefusal =
    'Save(<lock/0123456789>) failed: unexpected HTTP response (507): 507 Insufficient Storage';

type ResticOutcome =
    | { type: 'exit'; exitCode: number; stderr: string }
    | { type: 'quota'; ignoreSigterm?: boolean };

interface ScriptedOutcome {
    command: string;
    matches?: (args: string[]) => boolean;
    outcome: ResticOutcome;
    times: number;
}

describe('managed backup service', () => {
    let directory: string;
    let backupDir: string;
    let targetDir: string;
    let legacyFlashDir: string;
    let store: ManagedBackupStore;
    let service: ManagedBackupService;
    let config: ConfigService;
    let requests: Array<{ path: string; method: string; body: unknown }>;
    let resticRepositoryId: string;
    let repositoryExists: boolean;
    let currentRepositoryId: string;
    let machinePasswordWorks: boolean;
    let migrationMarker: string;
    let migrationCompleteMarker: string;
    let unraidVersionPath: string;
    let unraidPluginDir: string;
    let managedBackupRuntimeDir: string;
    let resticKeys: Array<{ id: string; user: string; current: boolean }>;
    let resticKeySequence: number;
    let legacyRetirementFailures: number;
    let recoveryKeyRemovalFailures: number;
    let recoveryPhrases: Map<string, string>;
    let backupGate: Promise<void> | null;
    let script: ScriptedOutcome[];
    let signals: string[];
    let usedBytes: number;
    let quotaBytes: number;
    let credentialGeneration: number | null | undefined;
    let refusal: { status: number; body: object } | null;
    let apikey: string;
    let resticLocks: Array<{
        id: string;
        time: string;
        hostname: string;
        username: string;
        pid: number;
        exclusive: boolean;
        stale: boolean;
    }>;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'managed-backup-service-'));
        backupDir = join(directory, 'backup');
        targetDir = join(backupDir, 'managed-target');
        legacyFlashDir = join(backupDir, 'legacy-flash');
        requests = [];
        resticRepositoryId = 'restic-repository-1';
        repositoryExists = false;
        currentRepositoryId = 'repository-1';
        machinePasswordWorks = false;
        resticKeys = [];
        resticKeySequence = 0;
        legacyRetirementFailures = 0;
        recoveryKeyRemovalFailures = 0;
        recoveryPhrases = new Map();
        backupGate = null;
        script = [];
        signals = [];
        usedBytes = 100;
        quotaBytes = 10_000_000_000;
        credentialGeneration = undefined;
        refusal = null;
        apikey = 'server-key';
        resticLocks = [];
        migrationMarker = join(directory, 'migration-pending');
        migrationCompleteMarker = join(directory, 'migration-complete');
        unraidVersionPath = join(directory, 'unraid-version');
        unraidPluginDir = join(directory, 'plugins');
        managedBackupRuntimeDir = join(directory, 'runtime');
        await mkdir(unraidPluginDir);
        config = new ConfigService({
            CONNECT_MANAGED_BACKUP_TARGET_DIR: targetDir,
            CONNECT_MANAGED_BACKUP_LEGACY_FLASH_DIR: legacyFlashDir,
            CONNECT_MANAGED_BACKUP_SECRET_KEY_PATH: join(directory, 'secret_key_base'),
            CONNECT_CONTROL_PLANE_URL: 'https://connect.example',
            UNRAID_PREVIEW: false,
            CONNECT_RESTIC_PATH: '/usr/local/bin/restic',
            CONNECT_MANAGED_BACKUP_MIGRATION_MARKER: migrationMarker,
            CONNECT_MANAGED_BACKUP_MIGRATION_COMPLETE_MARKER: migrationCompleteMarker,
            CONNECT_LEGACY_FLASH_BACKUP_SERVICE: '/test/rc.flash_backup',
            CONNECT_UNRAID_VERSION_PATH: unraidVersionPath,
            CONNECT_UNRAID_PLUGIN_DIR: unraidPluginDir,
            CONNECT_MANAGED_BACKUP_RUNTIME_DIR: managedBackupRuntimeDir,
            CONNECT_NOTIFY_COMMAND: '/test/notify',
            CONNECT_RESTIC_TERMINATE_GRACE_MS: 20,
        });
        store = new ManagedBackupStore(config);
        const connect = {
            getConfig: () => ({ apikey }),
        } as ConnectConfigPersister;
        service = new ManagedBackupService(config, connect, store);
        const scripted = (path: string, args: string[]) => {
            if (path !== '/usr/local/bin/restic') return null;
            const entry = script.find(
                (candidate) =>
                    candidate.times > 0 &&
                    candidate.command === args[0] &&
                    (candidate.matches?.(args) ?? true)
            );
            if (!entry) return null;
            entry.times -= 1;
            const { outcome } = entry;
            if (outcome.type === 'exit') {
                return Promise.resolve({
                    failed: true,
                    exitCode: outcome.exitCode,
                    stderr: outcome.stderr,
                    stdout: '',
                });
            }
            const stderr = new EventEmitter();
            let finish!: (result: object) => void;
            const result = new Promise<object>((resolve) => {
                finish = resolve;
            });
            setTimeout(() => stderr.emit('data', Buffer.from(`${quotaRefusal}\n`)), 0);
            return Object.assign(result, {
                stderr,
                kill: (signal: string) => {
                    signals.push(signal);
                    if (signal === 'SIGKILL' || !outcome.ignoreSigterm) {
                        finish({ failed: true, isTerminated: true, stderr: quotaRefusal, stdout: '' });
                    }
                    return true;
                },
            });
        };
        const respond = async (
            _path: string,
            args: string[],
            options?: { env?: Record<string, string> }
        ) => {
            if (_path === '/test/rc.flash_backup' && legacyRetirementFailures > 0) {
                legacyRetirementFailures -= 1;
                throw new Error('retirement failed');
            }
            if (args[0] === 'cat' && args[1] === 'config') {
                if (!repositoryExists) throw new Error('repository does not exist');
                const passwordPath = options?.env?.RESTIC_PASSWORD_FILE;
                if (passwordPath?.includes('/recovery-')) {
                    const phrase = await readFile(passwordPath, 'utf8');
                    if (![...recoveryPhrases.values()].includes(phrase)) {
                        throw new Error('wrong password');
                    }
                } else if (!machinePasswordWorks) {
                    throw new Error('wrong password');
                }
                return { stdout: JSON.stringify({ id: resticRepositoryId, version: 2 }) };
            }
            if (args[0] === 'init') {
                if (repositoryExists) throw new Error('repository already initialized');
                repositoryExists = true;
                machinePasswordWorks = true;
                resticKeys = [{ id: 'machine-key', user: 'root', current: true }];
            }
            if (args[0] === 'list' && args[1] === 'locks') {
                return { stdout: resticLocks.map((lock) => lock.id).join('\n') };
            }
            if (args[0] === 'cat' && args[1] === 'lock') {
                const lock = resticLocks.find((candidate) => candidate.id === args[2]);
                if (!lock) throw new Error('lock disappeared');
                return {
                    stdout: JSON.stringify({
                        time: lock.time,
                        hostname: lock.hostname,
                        username: lock.username,
                        pid: lock.pid,
                        exclusive: lock.exclusive,
                    }),
                };
            }
            if (args[0] === 'unlock') {
                resticLocks = args.includes('--remove-all')
                    ? []
                    : resticLocks.filter((lock) => !lock.stale);
            }
            if (args[0] === 'key' && args[1] === 'list') {
                const passwordPath = options?.env?.RESTIC_PASSWORD_FILE;
                if (passwordPath?.includes('/recovery-')) {
                    const phrase = await readFile(passwordPath, 'utf8');
                    const currentId = [...recoveryPhrases.entries()].find(
                        ([, candidate]) => candidate === phrase
                    )?.[0];
                    if (!currentId) throw new Error('wrong password');
                    return {
                        stdout: JSON.stringify(
                            resticKeys.map((key) => ({
                                id: key.id,
                                userName: key.user,
                                hostName: 'unraid',
                                current: key.id === currentId,
                            }))
                        ),
                    };
                }
                return {
                    stdout: JSON.stringify(
                        resticKeys.map((key) => ({
                            id: key.id,
                            userName: key.user,
                            hostName: 'unraid',
                            current: key.current,
                        }))
                    ),
                };
            }
            if (args[0] === 'key' && args[1] === 'add') {
                const userIndex = args.indexOf('--user');
                resticKeySequence += 1;
                const passwordFileIndex = args.indexOf('--new-password-file');
                const newPasswordPath = args[passwordFileIndex + 1];
                const addsMachineKey = newPasswordPath === store.passwordPath;
                const keyId = addsMachineKey
                    ? `machine-key-${resticKeySequence}`
                    : `recovery-key-${resticKeySequence}`;
                resticKeys.push({
                    id: keyId,
                    user: userIndex >= 0 ? args[userIndex + 1] : '',
                    current: false,
                });
                if (addsMachineKey) machinePasswordWorks = true;
                else recoveryPhrases.set(keyId, await readFile(newPasswordPath, 'utf8'));
            }
            if (args[0] === 'key' && args[1] === 'remove') {
                if (recoveryKeyRemovalFailures > 0) {
                    recoveryKeyRemovalFailures -= 1;
                    throw new Error('key removal failed');
                }
                resticKeys = resticKeys.filter((key) => key.id !== args[2]);
                recoveryPhrases.delete(args[2]);
            }
            if (args[0] === 'backup' && backupGate) await backupGate;
            return { stdout: '' };
        };
        execaMock.mockImplementation(
            (path: string, args: string[], options?: { env?: Record<string, string> }) =>
                scripted(path, args) ?? respond(path, args, options)
        );
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
                const url = new URL(input instanceof URL ? input.href : input.toString());
                requests.push({
                    path: url.pathname,
                    method: init?.method ?? 'GET',
                    body: init?.body ? JSON.parse(init.body.toString()) : null,
                });
                if (refusal) return Response.json(refusal.body, { status: refusal.status });
                if (url.pathname === '/backup/v1/provision') {
                    return Response.json({
                        schemaVersion: 1,
                        repositoryId: 'repository-1',
                        repositoryUrl: 'https://connect.example/backup/v1/repository/server-hash/',
                        username: 'transport-user',
                        password: 'transport-secret',
                        generation: 1,
                        quotaBytes: 10_000_000_000,
                    });
                }
                if (url.pathname === '/backup/v1/provision/confirm') {
                    return Response.json({ ok: true });
                }
                if (url.pathname === '/backup/v1/provision/finalize') {
                    return Response.json({ ok: true });
                }
                if (url.pathname === '/backup/v1/usage') {
                    return Response.json({
                        schemaVersion: 1,
                        serverUuid: '705372c2-c8ee-4199-8512-18dfa322617e',
                        dnshash: 'server-hash',
                        tierId: 'connect-included',
                        quotaBytes,
                        usedBytes,
                        remainingBytes: Math.max(0, quotaBytes - usedBytes),
                        objectCount: repositoryExists ? 2 : 0,
                        updatedAt: new Date().toISOString(),
                    });
                }
                if (url.pathname === '/backup/v1/repository-state') {
                    if (currentRepositoryId === '__unavailable__') {
                        return Response.json({}, { status: 404 });
                    }
                    return Response.json({
                        schemaVersion: 1,
                        serverUuid: '705372c2-c8ee-4199-8512-18dfa322617e',
                        current: {
                            repositoryId: currentRepositoryId,
                            generation: 1,
                            state: 'current',
                            archivedAt: null,
                            deleteAfter: null,
                            usedBytes: repositoryExists ? 100 : 0,
                            objectCount: repositoryExists ? 2 : 0,
                        },
                        archived: null,
                        ...(credentialGeneration === undefined ? {} : { credentialGeneration }),
                    });
                }
                return Response.json({}, { status: 404 });
            })
        );
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
        await rm(directory, { recursive: true, force: true });
    });

    it('sets up the legacy Flash job without starting the first backup or persisting the phrase', async () => {
        const phrase = 'abcde-fghij-klmno-pqrst-uvwxy-z2345-6789a';
        const result = await service.setup(phrase);
        expect(result).toMatchObject({ repositoryId: 'repository-1', targetCreated: true });
        expect(requests.map((request) => request.path)).toEqual([
            '/backup/v1/usage',
            '/backup/v1/provision',
            '/backup/v1/provision/confirm',
            '/backup/v1/provision/finalize',
        ]);
        expect(requests[2].body).toEqual({
            repositoryId: 'repository-1',
            username: 'transport-user',
            generation: 1,
        });
        expect(requests[3].body).toEqual(requests[2].body);
        expect(execaMock.mock.calls.some((call) => call[1][0] === 'key')).toBe(true);
        expect(execaMock.mock.calls.some((call) => call[1].includes('backup'))).toBe(false);
        const keyAdd = execaMock.mock.calls.find((call) => call[1][0] === 'key' && call[1][1] === 'add');
        const phrasePath = keyAdd?.[1][keyAdd[1].indexOf('--new-password-file') + 1];
        expect(phrasePath).toMatch(new RegExp(`^${managedBackupRuntimeDir}/recovery-`));

        const contents = await readTree(backupDir);
        expect(contents).not.toContain(phrase);
        expect(contents).not.toContain('transport-secret');
        expect(await store.loadState()).toMatchObject({
            setup_complete: true,
            target_id: '8ca41aac-f15c-4eca-a1bd-5d55bf80322c',
            target_name: 'Unraid Connect Backup Storage',
            repository_id: 'repository-1',
            restic_repository_id: 'restic-repository-1',
            recovery_key_id: 'recovery-key-1',
        });
        expect(await store.loadLegacyFlashState()).toMatchObject({
            schema_version: 1,
            job_id: 'f3a9d870-146c-4f9e-b078-5bb0d9f20d0c',
        });
        expect(contents).not.toContain('recovery_key_fingerprint');
        expect(await store.isCoreReady()).toBe(true);
    });

    it('detects and unlocks an existing repository without replacing its recovery key', async () => {
        const phrase = 'existing recovery phrase';
        repositoryExists = true;
        machinePasswordWorks = false;
        resticKeys = [{ id: 'existing-recovery-key', user: 'recovery', current: true }];
        recoveryPhrases.set('existing-recovery-key', phrase);

        await expect(service.status()).resolves.toMatchObject({
            configured: false,
            repositoryInitialized: true,
        });
        await expect(service.setup(phrase)).resolves.toMatchObject({
            repositoryId: 'repository-1',
        });

        expect(execaMock.mock.calls.some((call) => call[1][0] === 'init')).toBe(false);
        const keyAdds = execaMock.mock.calls.filter(
            (call) => call[1][0] === 'key' && call[1][1] === 'add'
        );
        expect(keyAdds).toHaveLength(1);
        expect(keyAdds[0][1]).toContain(store.passwordPath);
        expect(await store.loadState()).toMatchObject({
            restic_repository_id: resticRepositoryId,
            recovery_key_id: 'existing-recovery-key',
            setup_complete: true,
        });
    });

    it('links preview servers to the preview backup browser', async () => {
        config.set('UNRAID_PREVIEW', true);
        await service.setup('recovery phrase');

        await expect(service.status()).resolves.toMatchObject({
            browseUrl:
                'https://preview.account.unraid.net/servers/705372c2-c8ee-4199-8512-18dfa322617e/backup',
        });
    });

    it('links an existing backup from usage when repository state is unavailable', async () => {
        await service.setup('recovery phrase');
        currentRepositoryId = '__unavailable__';

        await expect(service.status()).resolves.toMatchObject({
            repositoryInitialized: true,
            browseUrl: 'https://account.unraid.net/servers/705372c2-c8ee-4199-8512-18dfa322617e/backup',
        });
    });

    it('reports a reset Connect repository as uninitialized without changing local backup data', async () => {
        await service.setup('recovery phrase');
        const stateBeforeReset = await store.loadState();
        const jobBeforeReset = await store.loadInitialJob();
        currentRepositoryId = 'repository-2';
        repositoryExists = false;

        await expect(service.status()).resolves.toMatchObject({
            configured: false,
            repositoryConfigured: false,
            repositoryInitialized: false,
            job: { id: jobBeforeReset?.id },
        });

        await expect(store.loadState()).resolves.toEqual(stateBeforeReset);
        await expect(store.loadInitialJob()).resolves.toEqual(jobBeforeReset);
    });

    it('rejects an incorrect phrase for an existing repository without initializing it', async () => {
        repositoryExists = true;
        machinePasswordWorks = false;
        resticKeys = [{ id: 'existing-recovery-key', user: 'recovery', current: true }];
        recoveryPhrases.set('existing-recovery-key', 'correct phrase');

        await expect(service.setup('wrong phrase')).rejects.toBeInstanceOf(IncorrectRecoveryPhraseError);
        expect(execaMock.mock.calls.some((call) => call[1][0] === 'init')).toBe(false);
        expect(execaMock.mock.calls.some((call) => call[1][0] === 'key' && call[1][1] === 'add')).toBe(
            false
        );
    });

    it('keeps a completed target when legacy job creation fails and retries only the job', async () => {
        const ensureInitialJob = vi
            .spyOn(store, 'ensureInitialJob')
            .mockRejectedValueOnce(new Error('job store unavailable'));

        await expect(service.setup('recovery phrase')).rejects.toThrow('job store unavailable');
        await expect(store.isCoreReady()).resolves.toBe(true);
        await expect(store.loadInitialJob()).resolves.toBeNull();

        ensureInitialJob.mockRestore();
        requests = [];

        await expect(service.setup()).resolves.toMatchObject({
            repositoryId: 'repository-1',
            targetCreated: false,
        });
        expect(requests.map((request) => request.path)).toEqual(['/backup/v1/usage']);
        await expect(store.loadInitialJob()).resolves.toMatchObject({ source_type: 'flash' });
    });

    it('rejects unusable phrases before contacting Connect or Restic', async () => {
        await expect(service.setup('')).rejects.toThrow();
        expect(requests).toEqual([]);
        expect(execaMock).not.toHaveBeenCalled();
    });

    it('retires the legacy backup only after managed setup succeeds', async () => {
        await writeFile(migrationMarker, '');
        expect((await service.status()).legacyMigrationPending).toBe(true);

        await service.reconcileAfterStartup();
        expect(execaMock).not.toHaveBeenCalledWith('/test/rc.flash_backup', ['retire']);
        expect((await service.status()).legacyMigrationPending).toBe(true);
        await expect(access(migrationCompleteMarker)).rejects.toThrow();

        await service.setup('migration phrase');

        expect(execaMock).toHaveBeenCalledWith('/test/rc.flash_backup', ['retire']);
        await expect(access(migrationMarker)).rejects.toThrow();
        await expect(access(migrationCompleteMarker)).resolves.toBeUndefined();
        expect((await service.status()).legacyMigrationPending).toBe(false);
    });

    it('keeps the migration marker and retries a failed retirement on startup', async () => {
        await writeFile(migrationMarker, '');
        legacyRetirementFailures = 1;

        await service.setup('migration phrase');

        await expect(access(migrationMarker)).resolves.toBeUndefined();
        await expect(access(migrationCompleteMarker)).rejects.toThrow();
        expect((await service.status()).configured).toBe(true);

        await service.reconcileAfterStartup();

        await expect(access(migrationMarker)).rejects.toThrow();
        await expect(access(migrationCompleteMarker)).resolves.toBeUndefined();
    });

    it('verifies a replacement key before removing the previous recovery key', async () => {
        const first = 'apple-bravo-cabin-delta-ember-fable-grove-harbor';
        const replacement = 'iris juniper kestrel lantern maple nimbus';
        await service.setup(first);
        execaMock.mockClear();

        await service.setup(replacement);

        const keyCalls = execaMock.mock.calls.filter((call) => call[1][0] === 'key');
        const addIndex = keyCalls.findIndex((call) => call[1][1] === 'add');
        const removeIndex = keyCalls.findIndex((call) => call[1][1] === 'remove');
        expect(addIndex).toBeGreaterThanOrEqual(0);
        expect(removeIndex).toBeGreaterThan(addIndex);
        expect(resticKeys.map((key) => key.id)).toEqual(['machine-key', 'recovery-key-2']);
        const contents = await readTree(backupDir);
        expect(contents).not.toContain(first);
        expect(contents).not.toContain(replacement);
    });

    it('resumes a verified key rotation after old-key removal is interrupted', async () => {
        const first = 'apple-bravo-cabin-delta-ember-fable-grove-harbor';
        const replacement = 'iris juniper kestrel lantern maple nimbus';
        await service.setup(first);
        recoveryKeyRemovalFailures = 1;

        await expect(service.setup(replacement)).rejects.toThrow('Restic operation failed');
        await expect(store.loadState()).resolves.toMatchObject({
            recovery_key_id: 'recovery-key-1',
            pending_recovery_key: {
                old_key_id: 'recovery-key-1',
                new_key_id: 'recovery-key-2',
                stage: 'verified',
            },
        });

        await service.setup(replacement);

        expect(resticKeys.map((key) => key.id)).toEqual(['machine-key', 'recovery-key-2']);
        const state = await store.loadState();
        expect(state).toMatchObject({ recovery_key_id: 'recovery-key-2' });
        expect(state).not.toHaveProperty('pending_recovery_key');
    });

    it('adds the phrase when the provider id points at a different Restic repository', async () => {
        const phrase = 'short';
        await service.setup(phrase);
        execaMock.mockClear();
        resticRepositoryId = 'restic-repository-2';
        resticKeys = [{ id: 'machine-key-2', user: 'root', current: true }];
        recoveryPhrases.clear();

        await service.setup(phrase);

        expect(
            execaMock.mock.calls.filter((call) => call[1][0] === 'key' && call[1][1] === 'add')
        ).toHaveLength(1);
        expect(await store.loadState()).toMatchObject({
            repository_id: 'repository-1',
            restic_repository_id: 'restic-repository-2',
        });
    });

    it('executes the same job with Core job tags and job-scoped retention', async () => {
        await service.setup('abcde-fghij-klmno-pqrst-uvwxy-z2345-6789a');
        execaMock.mockClear();
        expect(service.startBackup()).toEqual({ started: true });
        await vi.waitFor(async () => {
            expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        });
        const backup = execaMock.mock.calls.find((call) => call[1][0] === 'backup');
        const forget = execaMock.mock.calls.find((call) => call[1][0] === 'forget');
        expect(backup?.[1]).toContain('job:f3a9d870-146c-4f9e-b078-5bb0d9f20d0c');
        expect(backup?.[1]).toContain(
            `backup-name:${Buffer.from('Flash Backup', 'utf8').toString('base64url')}`
        );
        expect(backup?.[1]).toContain('source:flash');
        expect(backup?.[1]).toContain('/boot');
        expect(forget?.[1]).toContain('job:f3a9d870-146c-4f9e-b078-5bb0d9f20d0c');
        expect(forget?.[1]).toContain('--prune');
        const unlock = execaMock.mock.calls.find((call) => call[1][0] === 'unlock');
        expect(unlock?.[1]).not.toContain('--remove-all');
        expect(execaMock.mock.calls.indexOf(unlock!)).toBeLessThan(
            execaMock.mock.calls.indexOf(forget!)
        );
    });

    it('leaves scheduled backups to Core on Unraid 8 but keeps manual backup available', async () => {
        await service.setup('recovery phrase');
        const jobsPath = join(legacyFlashDir, 'jobs.json');
        const jobs = JSON.parse(await readFile(jobsPath, 'utf8'));
        await writeFile(jobsPath, JSON.stringify([{ ...jobs[0], schedule: '* * * * *' }]));
        await writeFile(unraidVersionPath, 'version="8.0.0-beta.1"\n');
        const start = vi.spyOn(service, 'startBackup');
        const recordJobRun = vi.spyOn(store, 'recordJobRun');

        await service.scheduledBackup();

        expect(start).not.toHaveBeenCalled();
        expect(service.startBackup()).toEqual({ started: true });
        await vi.waitFor(() => {
            expect(execaMock.mock.calls.some((call) => call[1][0] === 'forget')).toBe(true);
        });
        await vi.waitFor(() => expect(recordJobRun).toHaveBeenCalledWith('success'));
        await vi.waitFor(async () => expect((await service.status()).running).toBe(false));
        await expect(service.status()).resolves.toMatchObject({
            browseUrl: 'https://account.unraid.net/servers/705372c2-c8ee-4199-8512-18dfa322617e/backup',
            job: { lastRunStatus: 'success' },
        });
    });

    it('leaves scheduled backups to an installed Core plugin on Unraid 7', async () => {
        await service.setup('recovery phrase');
        const jobsPath = join(legacyFlashDir, 'jobs.json');
        const jobs = JSON.parse(await readFile(jobsPath, 'utf8'));
        await writeFile(jobsPath, JSON.stringify([{ ...jobs[0], schedule: '* * * * *' }]));
        await writeFile(unraidVersionPath, 'version="7.4.0"\n');
        await writeFile(join(unraidPluginDir, 'unraid.core.dev.plg'), '');
        const start = vi.spyOn(service, 'startBackup');

        await service.scheduledBackup();

        expect(start).not.toHaveBeenCalled();
        expect(service.startBackup()).toEqual({ started: true });
        await vi.waitFor(() => {
            expect(execaMock.mock.calls.some((call) => call[1][0] === 'forget')).toBe(true);
        });
    });

    it('initializes only the missing flash job when Core already owns the repository', async () => {
        await service.setup('recovery phrase');
        await writeFile(
            join(legacyFlashDir, 'jobs.json'),
            JSON.stringify([{ id: 'u8-job', name: 'Appdata', source_type: 'shares' }])
        );
        await writeFile(unraidVersionPath, 'version="8.0.0"\n');
        requests = [];

        await expect(service.status()).resolves.toMatchObject({
            configured: false,
            repositoryConfigured: true,
            job: null,
        });
        const initialized = await service.setup();
        const jobs = JSON.parse(await readFile(join(legacyFlashDir, 'jobs.json'), 'utf8'));

        expect(initialized).toMatchObject({ targetCreated: false });
        expect(requests.map((request) => request.path)).toEqual([
            '/backup/v1/usage',
            '/backup/v1/repository-state',
            '/backup/v1/usage',
        ]);
        expect(jobs[0]).toEqual({ id: 'u8-job', name: 'Appdata', source_type: 'shares' });
        expect(jobs[1]).toMatchObject({ source_type: 'flash', source_config: { path: '/boot' } });
        await expect(service.status()).resolves.toMatchObject({
            configured: true,
            repositoryConfigured: true,
        });
    });

    it('does not create credentials or overwrite an incompatible managed target id', async () => {
        await mkdir(targetDir, { recursive: true });
        const existing = {
            id: '8ca41aac-f15c-4eca-a1bd-5d55bf80322c',
            name: 'User S3 target',
            type: 's3',
            uri: 's3:s3.example/user-bucket',
        };
        await writeFile(join(targetDir, 'targets.json'), JSON.stringify([existing]));

        await expect(service.setup('recovery phrase')).rejects.toThrow('already in use');

        expect(JSON.parse(await readFile(join(targetDir, 'targets.json'), 'utf8'))).toEqual([existing]);
        await expect(access(store.passwordPath)).rejects.toThrow();
    });

    it('rechecks Core ownership when a queued scheduled backup starts', async () => {
        await service.setup('recovery phrase');
        await writeFile(join(unraidPluginDir, 'unraid.core.plg'), '');
        execaMock.mockClear();

        await (
            service as unknown as {
                runBackup(mode: 'manual' | 'scheduled'): Promise<void>;
            }
        ).runBackup('scheduled');

        expect(execaMock).not.toHaveBeenCalled();
    });

    it('leaves pending setup and job status untouched after Core takes ownership', async () => {
        await service.setup('recovery phrase');
        await store.saveState({
            ...(await store.loadState()),
            setup_complete: false,
            pending_generation: 2,
            pending_repository_id: 'repository-2',
        });
        await store.recordJobRun('running');
        await writeFile(unraidVersionPath, 'version="8.0.0"\n');
        const reconcilePending = vi.spyOn(service as never, 'reconcilePending' as never);
        const recordJobRun = vi.spyOn(store, 'recordJobRun');

        await expect(service.status()).resolves.toMatchObject({
            setupPending: true,
            job: { lastRunStatus: 'running' },
        });
        await service.reconcileAfterStartup();

        expect(reconcilePending).not.toHaveBeenCalled();
        expect(recordJobRun).not.toHaveBeenCalled();
    });

    it('removes stale recovery phrase files from the private runtime directory', async () => {
        await mkdir(managedBackupRuntimeDir, { recursive: true });
        const stalePhrase = join(
            managedBackupRuntimeDir,
            'recovery-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pass'
        );
        const unrelated = join(managedBackupRuntimeDir, 'keep.txt');
        await writeFile(stalePhrase, 'customer phrase');
        await writeFile(unrelated, 'keep');

        await service.reconcileAfterStartup();

        await expect(access(stalePhrase)).rejects.toThrow();
        await expect(access(unrelated)).resolves.toBeUndefined();
    });

    it('lists repository lock metadata and removes only stale locks by default', async () => {
        await service.setup('recovery phrase');
        const staleId = 'a'.repeat(64);
        const liveId = 'b'.repeat(64);
        resticLocks = [
            {
                id: staleId,
                time: '2026-09-01T12:00:00Z',
                hostname: 'DEVGEN',
                username: 'root',
                pid: 101,
                exclusive: false,
                stale: true,
            },
            {
                id: liveId,
                time: '2026-09-01T12:01:00Z',
                hostname: 'restore-client',
                username: 'user',
                pid: 202,
                exclusive: true,
                stale: false,
            },
        ];
        execaMock.mockClear();

        await expect(service.listLocks()).resolves.toMatchObject({
            locks: [
                { id: staleId, hostname: 'DEVGEN', pid: 101, exclusive: false },
                { id: liveId, hostname: 'restore-client', pid: 202, exclusive: true },
            ],
        });
        const result = await service.unlock();

        expect(result).toMatchObject({ removedLocks: 1, remainingLocks: [{ id: liveId }] });
        const unlock = execaMock.mock.calls.find((call) => call[1][0] === 'unlock');
        expect(unlock?.[1]).not.toContain('--remove-all');
    });

    it('requires an explicit force unlock to remove live locks', async () => {
        await service.setup('recovery phrase');
        resticLocks = [
            {
                id: 'c'.repeat(64),
                time: '2026-09-01T12:00:00Z',
                hostname: 'restore-client',
                username: 'user',
                pid: 303,
                exclusive: true,
                stale: false,
            },
        ];
        execaMock.mockClear();

        const result = await service.unlock(true);

        expect(result).toMatchObject({ removedLocks: 1, remainingLocks: [] });
        const unlock = execaMock.mock.calls.find((call) => call[1][0] === 'unlock');
        expect(unlock?.[1]).toContain('--remove-all');
    });

    it('does not unlock while a local backup is running', async () => {
        await service.setup('recovery phrase');
        let releaseBackup!: () => void;
        backupGate = new Promise<void>((resolve) => {
            releaseBackup = resolve;
        });
        service.startBackup();
        await vi.waitFor(() => {
            expect(execaMock.mock.calls.some((call) => call[1][0] === 'backup')).toBe(true);
        });

        await expect(service.unlock()).rejects.toThrow();

        releaseBackup();
        await vi.waitFor(async () => {
            expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        });
    });

    it('keeps status responsive while Restic is running', async () => {
        await service.setup('abcde-fghij-klmno-pqrst-uvwxy-z2345-6789a');
        let releaseBackup!: () => void;
        backupGate = new Promise<void>((resolve) => {
            releaseBackup = resolve;
        });

        expect(service.startBackup()).toEqual({ started: true });
        await vi.waitFor(() => {
            expect(execaMock.mock.calls.some((call) => call[1][0] === 'backup')).toBe(true);
        });

        const response = await Promise.race([
            service.status().then((status) => ({ state: 'resolved', status })),
            new Promise<{ state: 'blocked'; status: null }>((resolve) =>
                setTimeout(() => resolve({ state: 'blocked', status: null }), 100)
            ),
        ]);
        expect(response.state).toBe('resolved');
        expect(response.status).toMatchObject({ configured: true, running: true });

        releaseBackup();
        await vi.waitFor(async () => {
            expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        });
    });

    const runBackup = (mode: 'manual' | 'scheduled' = 'manual') =>
        (service as unknown as { runBackup(mode: 'manual' | 'scheduled'): Promise<void> })
            .runBackup(mode)
            .then(
                () => 'success' as const,
                () => 'failed' as const
            );
    const resticCommands = () =>
        execaMock.mock.calls
            .filter((call) => call[0] === '/usr/local/bin/restic')
            .map((call) => call[1] as string[]);
    const notifications = () => execaMock.mock.calls.filter((call) => call[0] === '/test/notify');
    const lastRun = async () => (await store.loadRunState()).last_run;
    const prunesWithoutRepack = (args: string[]) =>
        args[0] === 'prune' && args[args.indexOf('--max-repack-size') + 1] === '0';

    it('stops a backup the gateway refuses for quota, frees space, and retries once', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [{ command: 'backup', outcome: { type: 'quota' }, times: 1 }];

        await expect(runBackup()).resolves.toBe('success');

        expect(signals).toEqual(['SIGTERM']);
        const commands = resticCommands();
        expect(commands.map((args) => args[0])).toEqual([
            'backup',
            'unlock',
            'forget',
            'prune',
            'backup',
            'unlock',
            'forget',
            'prune',
        ]);
        expect(commands[2]).toContain('job:f3a9d870-146c-4f9e-b078-5bb0d9f20d0c');
        expect(commands[2]).toContain('--keep-last=7');
        expect(commands[2]).not.toContain('--prune');
        expect(prunesWithoutRepack(commands[3])).toBe(true);
        expect(prunesWithoutRepack(commands[7])).toBe(true);
        expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        expect(await lastRun()).toMatchObject({
            status: 'success',
            freed_space: true,
            error: null,
            phases: expect.arrayContaining([
                { phase: 'backup', status: 'failed', kind: 'quota', exit_code: null },
                { phase: 'recovery_prune', status: 'success', kind: null, exit_code: null },
                { phase: 'backup_retry', status: 'success', kind: null, exit_code: null },
            ]),
        });
        expect(notifications()).toHaveLength(0);
    });

    it('reports that the server cannot free space when the gateway also refuses the cleanup', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [
            { command: 'backup', outcome: { type: 'quota' }, times: 5 },
            { command: 'forget', outcome: { type: 'quota' }, times: 5 },
        ];

        await expect(runBackup()).resolves.toBe('failed');

        const commands = resticCommands().map((args) => args[0]);
        expect(commands).toEqual(['backup', 'unlock', 'forget']);
        expect(signals).toEqual(['SIGTERM', 'SIGTERM']);
        expect((await store.loadInitialJob())?.last_run_status).toBe('failed');
        expect(await lastRun()).toMatchObject({
            status: 'failed',
            error: { phase: 'backup', kind: 'quota', detail: 'cannot_free_space' },
        });
        await expect(service.status()).resolves.toMatchObject({
            lastRun: { error: { kind: 'quota', detail: 'cannot_free_space' } },
        });
        expect(notifications()).toHaveLength(1);
        expect(notifications()[0][1].join(' ')).toContain('cannot free space itself');
    });

    it('notifies once for a repeated failure and again after a successful backup', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        const refuseEverything = () => [
            { command: 'backup', outcome: { type: 'quota' as const }, times: 1 },
            { command: 'forget', outcome: { type: 'quota' as const }, times: 1 },
        ];

        script = refuseEverything();
        await runBackup('scheduled');
        script = refuseEverything();
        await runBackup('scheduled');
        expect(notifications()).toHaveLength(1);

        await expect(runBackup('scheduled')).resolves.toBe('success');
        script = refuseEverything();
        await runBackup('scheduled');
        expect(notifications()).toHaveLength(2);
    });

    it('kills Restic only when it ignores SIGTERM, then removes the lock it left', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [
            { command: 'backup', outcome: { type: 'quota', ignoreSigterm: true }, times: 1 },
            { command: 'forget', outcome: { type: 'quota' }, times: 1 },
        ];

        await expect(runBackup()).resolves.toBe('failed');

        expect(signals).toEqual(['SIGTERM', 'SIGKILL', 'SIGTERM']);
        expect(resticCommands().map((args) => args[0])).toEqual([
            'backup',
            'unlock',
            'unlock',
            'forget',
        ]);
    });

    it('frees space before the backup when storage is near its limit', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        usedBytes = 9_500_000_000;

        await expect(runBackup()).resolves.toBe('success');

        const commands = resticCommands();
        expect(commands.map((args) => args[0])).toEqual([
            'unlock',
            'forget',
            'prune',
            'backup',
            'unlock',
            'forget',
            'prune',
        ]);
        expect(commands.filter((args) => args[0] === 'prune').every(prunesWithoutRepack)).toBe(true);
        expect(commands.some((args) => args.includes('--prune'))).toBe(false);
        await expect(service.status()).resolves.toMatchObject({
            storage: { level: 'warning', percent: 95 },
        });
    });

    it('does not retry a second time when freeing space first was not enough', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        usedBytes = quotaBytes;
        script = [{ command: 'backup', outcome: { type: 'quota' }, times: 5 }];

        await expect(runBackup()).resolves.toBe('failed');

        expect(resticCommands().filter((args) => args[0] === 'backup')).toHaveLength(1);
        expect(await lastRun()).toMatchObject({
            error: { kind: 'quota', detail: 'still_full' },
        });
        await expect(service.status()).resolves.toMatchObject({
            storage: { level: 'full', percent: 100 },
        });
    });

    it('keeps a good backup successful when the following prune fails', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [
            {
                command: 'forget',
                outcome: { type: 'exit', exitCode: 1, stderr: 'Fatal: unable to repack' },
                times: 1,
            },
        ];

        await expect(runBackup()).resolves.toBe('success');

        expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        expect(await lastRun()).toMatchObject({
            status: 'success',
            error: null,
            maintenance_error: { phase: 'forget_prune', kind: 'unknown', exit_code: 1 },
        });
        expect(notifications()).toHaveLength(0);
    });

    it('prunes without repacking when the default prune is refused for quota', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [{ command: 'forget', outcome: { type: 'quota' }, times: 1 }];

        await expect(runBackup()).resolves.toBe('success');

        const commands = resticCommands();
        expect(prunesWithoutRepack(commands[commands.length - 1])).toBe(true);
        expect(await lastRun()).toMatchObject({ status: 'success', maintenance_error: null });
    });

    it('removes a stale lock and retries a backup that Restic could not lock', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [
            {
                command: 'backup',
                outcome: {
                    type: 'exit',
                    exitCode: 11,
                    stderr: 'unable to create lock in backend: repository is already locked',
                },
                times: 1,
            },
        ];

        await expect(runBackup()).resolves.toBe('success');

        const commands = resticCommands();
        expect(commands.slice(0, 3).map((args) => args[0])).toEqual(['backup', 'unlock', 'backup']);
        expect(commands[1]).not.toContain('--remove-all');
        expect(await lastRun()).toMatchObject({
            phases: expect.arrayContaining([
                { phase: 'backup', status: 'failed', kind: 'locked', exit_code: 11 },
            ]),
        });
    });

    it('reports a lock that is still held after one retry', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [
            {
                command: 'backup',
                outcome: { type: 'exit', exitCode: 11, stderr: 'repository is already locked' },
                times: 5,
            },
        ];

        await expect(runBackup()).resolves.toBe('failed');

        expect(resticCommands().filter((args) => args[0] === 'backup')).toHaveLength(2);
        expect(await lastRun()).toMatchObject({
            error: { kind: 'locked', detail: 'stale_lock', exit_code: 11 },
        });
        expect(notifications()).toHaveLength(0);
    });

    it('reports a rejected credential without trying to free space', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        script = [
            {
                command: 'backup',
                outcome: {
                    type: 'exit',
                    exitCode: 1,
                    stderr: 'Fatal: unexpected HTTP response (401): 401 Unauthorized',
                },
                times: 5,
            },
        ];

        await expect(runBackup()).resolves.toBe('failed');
        await expect(runBackup()).resolves.toBe('failed');

        expect(resticCommands().map((args) => args[0])).toEqual(['backup', 'backup']);
        expect(await lastRun()).toMatchObject({
            error: { phase: 'backup', kind: 'auth', exit_code: 1 },
        });
        expect(notifications()).toHaveLength(1);
    });

    it('asks to reconnect when the gateway holds no credential, and reconnects without a phrase', async () => {
        await service.setup('recovery phrase');
        credentialGeneration = null;
        execaMock.mockClear();

        await expect(service.status()).resolves.toMatchObject({
            state: 'reconnect_required',
            configured: true,
        });
        await expect(runBackup('scheduled')).resolves.toBe('failed');
        expect(resticCommands()).toHaveLength(0);
        expect(await lastRun()).toMatchObject({
            error: { phase: 'preflight', kind: 'auth', detail: 'reconnect_required' },
        });

        requests = [];
        await expect(service.reconnect()).resolves.toMatchObject({ repositoryId: 'repository-1' });
        expect(requests.map((request) => request.path)).toEqual([
            '/backup/v1/provision',
            '/backup/v1/provision/confirm',
            '/backup/v1/provision/finalize',
        ]);
        expect(resticCommands().some((args) => args[0] === 'key')).toBe(false);
        expect(await store.isCoreReady()).toBe(true);
        credentialGeneration = 1;
        await expect(service.status()).resolves.toMatchObject({
            state: 'configured',
            lastRun: null,
        });
    });

    it('reports cleared storage and leaves Restic alone when the gateway has another repository', async () => {
        await service.setup('recovery phrase');
        currentRepositoryId = 'repository-2';
        credentialGeneration = null;
        execaMock.mockClear();

        await expect(service.status()).resolves.toMatchObject({
            state: 'storage_cleared',
            configured: false,
        });
        await expect(runBackup('scheduled')).resolves.toBe('failed');

        expect(resticCommands()).toHaveLength(0);
        expect(await lastRun()).toMatchObject({ error: { kind: 'storage_cleared' } });
        expect(notifications()).toHaveLength(1);
    });

    it('refuses to reconnect to a repository that is not the one this server set up', async () => {
        await service.setup('recovery phrase');
        resticRepositoryId = 'restic-repository-2';

        await expect(service.reconnect()).rejects.toBeInstanceOf(ManagedBackupStorageClearedError);

        expect(await store.loadStaging()).toBeNull();
        expect(await store.isCoreReady()).toBe(true);
    });

    it('keeps a set-up server configured and backing up when the status read fails', async () => {
        await service.setup('recovery phrase');
        currentRepositoryId = '__unavailable__';
        execaMock.mockClear();

        await expect(service.status()).resolves.toMatchObject({ state: 'configured', configured: true });
        await expect(runBackup('scheduled')).resolves.toBe('success');
        expect(resticCommands().some((args) => args[0] === 'backup')).toBe(true);
    });

    it('reports a plan without backup storage and does not start Restic', async () => {
        await service.setup('recovery phrase');
        quotaBytes = 0;
        execaMock.mockClear();

        await expect(service.status()).resolves.toMatchObject({ state: 'not_included', storage: null });
        await expect(runBackup('scheduled')).resolves.toBe('failed');

        expect(resticCommands()).toHaveLength(0);
        expect(await lastRun()).toMatchObject({ error: { kind: 'plan_inactive' } });
    });

    it('keeps the typed plan and owner refusals from provisioning', async () => {
        refusal = {
            status: 403,
            body: { error: 'backup plan is inactive', reason: 'backup_not_entitled' },
        };
        await expect(service.setup('recovery phrase')).rejects.toMatchObject({
            status: 403,
            reason: 'backup_not_entitled',
        });

        refusal = {
            status: 409,
            body: {
                error: 'backup storage belongs to another account',
                reason: 'backup_owner_mismatch',
            },
        };
        const error = await service.setup('recovery phrase').catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ManagedBackupRequestError);
        expect(error).toMatchObject({ status: 409, reason: 'backup_owner_mismatch' });
        await expect(service.status()).resolves.toMatchObject({
            state: 'unavailable',
            usage: { state: 'unavailable', reason: 'owner_mismatch' },
        });
        expect(execaMock.mock.calls.some((call) => call[0] === '/usr/local/bin/restic')).toBe(false);
    });

    it('does not start Restic for a server that another account owns', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();
        refusal = {
            status: 409,
            body: {
                error: 'backup storage belongs to another account',
                reason: 'backup_owner_mismatch',
            },
        };

        await expect(service.status()).resolves.toMatchObject({ state: 'configured' });
        await expect(runBackup('scheduled')).resolves.toBe('failed');

        expect(resticCommands()).toHaveLength(0);
        expect(await lastRun()).toMatchObject({ error: { kind: 'owner_mismatch' } });
    });

    it('skips a scheduled backup while signed out without failing or notifying', async () => {
        await service.setup('recovery phrase');
        await runBackup();
        const before = await readTree(targetDir);
        apikey = '';
        requests = [];
        execaMock.mockClear();

        await expect(runBackup('scheduled')).resolves.toBe('success');

        expect(execaMock).not.toHaveBeenCalled();
        expect(requests).toEqual([]);
        expect(await lastRun()).toMatchObject({
            status: 'skipped',
            skip_reason: 'signed_out',
            error: null,
        });
        expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        expect(await readTree(targetDir)).toBe(before);
        await expect(service.status()).resolves.toMatchObject({
            state: 'signed_out',
            signedIn: false,
            repositoryConfigured: true,
            lastRun: { status: 'skipped', skip_reason: 'signed_out' },
        });
    });

    it('resumes scheduled backups after sign-in', async () => {
        await service.setup('recovery phrase');
        apikey = '';
        await runBackup('scheduled');
        apikey = 'server-key';
        execaMock.mockClear();

        await expect(runBackup('scheduled')).resolves.toBe('success');

        expect(resticCommands().filter((args) => args[0] === 'backup')).toHaveLength(1);
        expect(await lastRun()).toMatchObject({ status: 'success' });
    });

    it('refuses manual actions while signed out', async () => {
        await service.setup('recovery phrase');
        apikey = '';
        execaMock.mockClear();

        expect(() => service.startBackup()).toThrow(ManagedBackupSignedOutError);
        expect(() => service.startFreeSpace()).toThrow(ManagedBackupSignedOutError);
        await expect(service.reconnect()).rejects.toBeInstanceOf(ManagedBackupSignedOutError);
        expect(service.startBackup('scheduled')).toEqual({ started: true });
        await vi.waitFor(async () => expect((await lastRun())?.status).toBe('skipped'));
        expect(execaMock).not.toHaveBeenCalled();
    });

    it('lets a backup that is already running finish after sign-out', async () => {
        await service.setup('recovery phrase');
        let releaseBackup!: () => void;
        backupGate = new Promise<void>((resolve) => {
            releaseBackup = resolve;
        });
        service.startBackup();
        await vi.waitFor(() => {
            expect(execaMock.mock.calls.some((call) => call[1][0] === 'backup')).toBe(true);
        });

        apikey = '';
        releaseBackup();

        await vi.waitFor(async () => {
            expect((await store.loadInitialJob())?.last_run_status).toBe('success');
        });
        expect(signals).toEqual([]);
    });

    it('never copies its own credentials or their key, whatever the job excludes', async () => {
        await service.setup('recovery phrase');
        const jobsPath = join(legacyFlashDir, 'jobs.json');
        const jobs = JSON.parse(await readFile(jobsPath, 'utf8'));
        await writeFile(
            jobsPath,
            JSON.stringify([
                {
                    ...jobs[0],
                    source_config: { path: '/boot', exclude_presets: [] },
                    exclude_patterns: [],
                },
            ])
        );
        execaMock.mockClear();

        await expect(runBackup()).resolves.toBe('success');

        const backup = resticCommands().find((args) => args[0] === 'backup')!;
        const excluded = backup.filter((_, index) => backup[index - 1] === '--exclude');
        expect(excluded).toEqual([
            join(targetDir, '.credentials'),
            join(directory, 'secret_key_base'),
            'config/unraid/secret_key_base',
            'config/unraid/storage/.credentials/**',
            'config/unraid/backup/.credentials/**',
        ]);
    });

    it('sets a restored server up again from the recovery phrase alone', async () => {
        const phrase = 'recovery phrase';
        await service.setup(phrase);
        const recoveryKeyId = (await store.loadState()).recovery_key_id;
        await rm(join(targetDir, '.credentials'), { recursive: true });
        await rm(join(directory, 'secret_key_base'));
        machinePasswordWorks = false;
        store = new ManagedBackupStore(config);
        service = new ManagedBackupService(
            config,
            { getConfig: () => ({ apikey }) } as ConnectConfigPersister,
            store
        );
        execaMock.mockClear();

        await expect(service.status()).resolves.toMatchObject({
            state: 'backup_found',
            configured: false,
            repositoryInitialized: true,
        });
        await expect(service.setup('not the phrase')).rejects.toBeInstanceOf(
            IncorrectRecoveryPhraseError
        );
        await expect(service.setup(phrase)).resolves.toMatchObject({ repositoryId: 'repository-1' });

        const commands = resticCommands();
        expect(commands.some((args) => args[0] === 'init')).toBe(false);
        const keyAdds = execaMock.mock.calls.filter(
            (call) => call[1][0] === 'key' && call[1][1] === 'add'
        );
        expect(keyAdds).toHaveLength(1);
        expect(keyAdds[0][1]).toContain(store.passwordPath);
        expect(keyAdds[0][2].env.RESTIC_PASSWORD_FILE).toMatch(/\/recovery-[0-9a-f-]+\.pass$/);
        expect(await store.loadState()).toMatchObject({
            recovery_key_id: recoveryKeyId,
            setup_complete: true,
        });
        expect(await store.isCoreReady()).toBe(true);
        await expect(runBackup()).resolves.toBe('success');
    });

    it('frees space on request without running a backup', async () => {
        await service.setup('recovery phrase');
        execaMock.mockClear();

        expect(service.startFreeSpace()).toEqual({ started: true });
        await vi.waitFor(async () => expect((await lastRun())?.mode).toBe('free_space'));

        const commands = resticCommands();
        expect(commands.map((args) => args[0])).toEqual(['unlock', 'forget', 'prune']);
        expect(prunesWithoutRepack(commands[2])).toBe(true);
        expect((await store.loadInitialJob())?.last_run_status).toBeNull();
    });
});

describe('classifyResticFailure', () => {
    it('names the cause from the exit code and the gateway response', () => {
        expect(classifyResticFailure(1, quotaRefusal)).toBe('quota');
        expect(classifyResticFailure(11, quotaRefusal)).toBe('quota');
        expect(classifyResticFailure(1, 'unexpected HTTP response (401): 401 Unauthorized')).toBe(
            'auth'
        );
        expect(classifyResticFailure(1, 'unexpected HTTP response (403): 403 Forbidden')).toBe(
            'plan_inactive'
        );
        expect(classifyResticFailure(11, '')).toBe('locked');
        expect(classifyResticFailure(1, 'dial tcp: lookup connect.example: no such host')).toBe(
            'network'
        );
        expect(classifyResticFailure(1, 'Fatal: something else')).toBe('unknown');
        expect(classifyResticFailure(null, '')).toBe('unknown');
    });

    it('reads the JSON errors Restic 0.18 prints for commands run with --json', () => {
        const locked = JSON.stringify({
            message_type: 'exit_error',
            code: 11,
            message:
                'unable to create lock in backend: repository is already locked by PID 21349 on Tower by root (UID 0, GID 0)',
        });
        const full = JSON.stringify({
            message_type: 'exit_error',
            code: 1,
            message: `Fatal: unable to save snapshot: ${quotaRefusal}`,
        });
        expect(classifyResticFailure(11, locked)).toBe('locked');
        expect(classifyResticFailure(null, locked)).toBe('locked');
        expect(classifyResticFailure(1, full)).toBe('quota');
    });
});

describe('recoveryPhraseIsUsable', () => {
    it('accepts generated, short, and repeated custom phrases', () => {
        expect(recoveryPhraseIsUsable('abcde-fghij-klmno-pqrst-uvwxy-z2345-6789a')).toBe(true);
        expect(recoveryPhraseIsUsable('short')).toBe(true);
        expect(recoveryPhraseIsUsable('Ab1!'.repeat(8))).toBe(true);
    });

    it('rejects empty, control-character, and silently trimmed phrases', () => {
        expect(recoveryPhraseIsUsable('')).toBe(false);
        expect(recoveryPhraseIsUsable('phrase\n')).toBe(false);
        expect(recoveryPhraseIsUsable(` ${'apple-bravo-cabin-delta-ember-fable'}`)).toBe(false);
    });
});

describe('cronMatches', () => {
    it('supports normal five-field schedules and cron day semantics', () => {
        const mondayAtThree = new Date(2026, 7, 31, 3, 0);
        expect(cronMatches('0 3 * * *', mondayAtThree)).toBe(true);
        expect(cronMatches('*/15 2-4 * * 1-5', mondayAtThree)).toBe(true);
        expect(cronMatches('1 3 * * *', mondayAtThree)).toBe(false);
        expect(cronMatches('0 3 1 * 2', mondayAtThree)).toBe(false);
        expect(cronMatches('invalid', mondayAtThree)).toBe(false);
    });
});

async function readTree(path: string): Promise<string> {
    let combined = '';
    for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        combined += entry.isDirectory() ? await readTree(child) : await readFile(child, 'utf8');
    }
    return combined;
}
