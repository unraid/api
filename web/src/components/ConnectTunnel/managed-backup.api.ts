import { request } from '~/composables/services/request';

export interface ManagedBackupJob {
  id: string;
  name: string;
  enabled: boolean;
  schedule: string | null;
  lastRunAt: string | null;
  lastRunStatus: 'success' | 'failed' | 'running' | null;
}

export interface ManagedBackupUsage {
  schemaVersion: 1;
  tierId: string | null;
  quotaBytes: number;
  usedBytes: number;
  remainingBytes: number;
  objectCount: number;
  updatedAt: string;
}

export type ManagedBackupState =
  | 'signed_out'
  | 'unavailable'
  | 'not_included'
  | 'available'
  | 'backup_found'
  | 'configured'
  | 'reconnect_required'
  | 'storage_cleared';

export type ManagedBackupErrorKind =
  | 'quota'
  | 'auth'
  | 'plan_inactive'
  | 'owner_mismatch'
  | 'storage_cleared'
  | 'locked'
  | 'network'
  | 'unknown';

export interface ManagedBackupRunError {
  phase: string;
  kind: ManagedBackupErrorKind;
  detail: 'cannot_free_space' | 'still_full' | 'reconnect_required' | 'stale_lock' | null;
  exit_code: number | null;
}

export interface ManagedBackupRun {
  mode: 'manual' | 'scheduled' | 'free_space';
  started_at: string;
  finished_at: string;
  status: 'success' | 'failed' | 'skipped';
  skip_reason?: 'signed_out';
  freed_space: boolean;
  error: ManagedBackupRunError | null;
  maintenance_error: ManagedBackupRunError | null;
}

export interface ManagedBackupStatus {
  schemaVersion: 1;
  signedIn: boolean;
  state?: ManagedBackupState;
  storage?: { level: 'ok' | 'warning' | 'full'; percent: number } | null;
  lastRun?: ManagedBackupRun | null;
  configured: boolean;
  repositoryConfigured: boolean;
  repositoryInitialized: boolean;
  setupPending: boolean;
  legacyMigrationPending: boolean;
  running: boolean;
  browseUrl: string | null;
  job: ManagedBackupJob | null;
  usage:
    | { state: 'current'; value: ManagedBackupUsage }
    | { state: 'unavailable'; reason?: 'not_entitled' | 'owner_mismatch' | null };
}

export interface ManagedBackupLock {
  id: string;
  createdAt: string | null;
  hostname: string | null;
  username: string | null;
  pid: number | null;
  exclusive: boolean;
}

const endpoint = '/graphql/api/connect/managed-backup';

export const getManagedBackupStatus = () =>
  request.url(`${endpoint}/status`).get().json<ManagedBackupStatus>();

export const setupManagedBackup = (recoveryPhrase?: string) =>
  request
    .url(`${endpoint}/setup`)
    .json(recoveryPhrase === undefined ? {} : { recoveryPhrase })
    .post()
    .res();

export const runManagedBackup = () => request.url(`${endpoint}/run`).post().json<{ started: boolean }>();

export const reconnectManagedBackup = () => request.url(`${endpoint}/reconnect`).post().res();

export const freeManagedBackupSpace = () =>
  request.url(`${endpoint}/free-space`).post().json<{ started: boolean }>();

export const getManagedBackupLocks = () =>
  request.url(`${endpoint}/locks`).get().json<{ schemaVersion: 1; locks: ManagedBackupLock[] }>();

export const unlockManagedBackup = (removeAll = false) =>
  request
    .url(`${endpoint}/unlock`)
    .json({ removeAll })
    .post()
    .json<{ schemaVersion: 1; removedLocks: number; remainingLocks: ManagedBackupLock[] }>();
