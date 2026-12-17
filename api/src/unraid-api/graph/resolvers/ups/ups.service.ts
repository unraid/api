import { Injectable, Logger } from '@nestjs/common';
import type { Stats } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, rm, stat } from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

import { sleep } from '@app/core/utils/misc/sleep.js';
import { UPSCableType, UPSConfigInput } from '@app/unraid-api/graph/resolvers/ups/ups.inputs.js';

const UPSSchema = z.object({
    MODEL: z.string().trim().optional(),
    STATUS: z.string().trim().min(1),
    BCHARGE: z.string().optional(),
    TIMELEFT: z.string().optional(),
    LINEV: z.string().optional(),
    OUTPUTV: z.string().optional(),
    LOADPCT: z.string().optional(),
    NOMPOWER: z.string().optional(),
});

export type UPSData = z.infer<typeof UPSSchema>;

const UPSConfigSchema = z.object({
    SERVICE: z.string().optional(),
    UPSCABLE: z.string().optional(),
    CUSTOMUPSCABLE: z.string().optional(),
    UPSTYPE: z.string().optional(),
    DEVICE: z.string().optional(),
    OVERRIDE_UPS_CAPACITY: z.number().optional(),
    BATTERYLEVEL: z.number().optional(),
    MINUTES: z.number().optional(),
    TIMEOUT: z.number().optional(),
    KILLUPS: z.string().optional(),
    NISIP: z.string().optional(),
    NETSERVER: z.string().optional(),
    UPSNAME: z.string().optional(),
    MODELNAME: z.string().optional(),
});

export type UPSConfig = z.infer<typeof UPSConfigSchema>;

const APCUPSD_HEADER = '## apcupsd.conf v1.1 ##';
const DAEMON_DIRECTIVE = /^[ \t]*([A-Z_]+)(?:[ \t]+(.*))?$/i;
const DAEMON_COMMENT = /[ \t]*#.*$/;
const SAVED_SETTING = /^[ \t]*([A-Z_]+)=(.*)$/;
const NUMBER_SETTINGS = ['OVERRIDE_UPS_CAPACITY', 'BATTERYLEVEL', 'MINUTES', 'TIMEOUT'];
const WEBGUI_ONLY_SETTINGS = ['SERVICE', 'KILLUPS', 'CUSTOMUPSCABLE', 'OVERRIDE_UPS_CAPACITY'];
const UPS_STARTUP_STATUS_TIMEOUT_MS = 3000;
const UPS_STATUS_RETRY_INTERVAL_MS = 250;

type ConfigFileUpdate = { path: string; previous: string | null; contents: string };

export function getCustomUpsCable(config: UPSConfig): string | undefined {
    if (config.UPSCABLE === UPSCableType.CUSTOM) {
        return config.CUSTOMUPSCABLE;
    }
    const cable = config.UPSCABLE;
    return cable && !Object.values(UPSCableType).some((value) => value === cable) ? cable : undefined;
}

@Injectable()
export class UPSService {
    private readonly logger = new Logger(UPSService.name);
    private readonly configPath = '/etc/apcupsd/apcupsd.conf';
    private readonly settingsPath = '/boot/config/plugins/dynamix.apcupsd/dynamix.apcupsd.cfg';
    private rc6Path = '/etc/rc.d/rc.6'; // Made non-readonly for testing
    private configurationQueue: Promise<void> = Promise.resolve();

    async getUPSData(timeout = 10000): Promise<UPSData | null> {
        try {
            const { exitCode, stdout } = await execa('/sbin/apcaccess', [], {
                reject: false,
                timeout,
            });
            if (exitCode !== 0) return null;
            const result = UPSSchema.safeParse(this.parseUPSData(stdout));
            return result.success ? result.data : null;
        } catch (error) {
            this.logger.debug('UPS telemetry is unavailable', error);
            return null;
        }
    }

    configureUPS(config: UPSConfigInput): Promise<UPSData | null> {
        return this.queueConfiguration(async () => {
            const started = await this.applyConfiguration(config);
            return started ? this.waitForUPSStatus() : null;
        });
    }

    private async waitForUPSStatus(): Promise<UPSData | null> {
        const deadline = performance.now() + UPS_STARTUP_STATUS_TIMEOUT_MS;
        let remaining = UPS_STARTUP_STATUS_TIMEOUT_MS;
        while (remaining > 0) {
            const data = await this.getUPSData(Math.ceil(remaining));
            if (data) return data;

            const delay = Math.min(UPS_STATUS_RETRY_INTERVAL_MS, deadline - performance.now());
            if (delay <= 0) break;
            await sleep(delay);
            remaining = deadline - performance.now();
        }
        return null;
    }

    private queueConfiguration<T>(callback: () => Promise<T>): Promise<T> {
        const operation = this.configurationQueue.then(callback);
        this.configurationQueue = operation.then(
            () => undefined,
            () => undefined
        );
        return operation;
    }

    private async applyConfiguration(config: UPSConfigInput): Promise<boolean> {
        try {
            const [nativeContents, savedContents, rc6Contents] = await Promise.all([
                this.readFileIfExists(this.configPath),
                this.readFileIfExists(this.settingsPath),
                this.readFileIfExists(this.rc6Path),
            ]);
            const currentConfig = this.parseConfiguration(nativeContents, savedContents);
            const mergedConfig = this.mergeConfigurations(config, currentConfig);
            this.validateConfiguration(mergedConfig);

            const {
                service,
                upsCable,
                customUpsCable,
                upsType,
                device,
                batteryLevel,
                minutes,
                timeout,
                killUps,
                overrideUpsCapacity,
            } = mergedConfig;
            const nativeSettings = {
                UPSCABLE: upsCable === UPSCableType.CUSTOM ? customUpsCable : upsCable,
                UPSTYPE: upsType,
                DEVICE: device,
                BATTERYLEVEL: batteryLevel,
                MINUTES: minutes,
                TIMEOUT: timeout,
            };
            const savedSettings = {
                ...nativeSettings,
                UPSCABLE: upsCable,
                CUSTOMUPSCABLE: upsCable === UPSCableType.CUSTOM ? customUpsCable : '',
                OVERRIDE_UPS_CAPACITY: overrideUpsCapacity ?? '',
                SERVICE: service,
                KILLUPS: killUps,
            };
            const nativeConfig = this.updateNativeConfig(nativeContents, nativeSettings);
            const savedConfig = this.updateConfigLines(
                savedContents ?? '',
                SAVED_SETTING,
                new Map(
                    Object.entries(savedSettings).map(([key, value]) => [
                        key,
                        `${key}="${this.escapeSavedValue(value ?? '')}"`,
                    ])
                )
            );
            const updates: ConfigFileUpdate[] = [
                { path: this.configPath, previous: nativeContents, contents: nativeConfig },
                { path: this.settingsPath, previous: savedContents, contents: savedConfig },
            ];
            if (rc6Contents !== null) {
                const killPowerEnabled = service === 'enable' && killUps === 'yes';
                updates.push({
                    path: this.rc6Path,
                    previous: rc6Contents,
                    contents: this.updateShutdownScript(rc6Contents, killPowerEnabled),
                });
            }

            if (savedContents === null) {
                try {
                    await mkdir(dirname(this.settingsPath));
                } catch (error) {
                    if (!this.hasErrorCode(error, 'EEXIST')) throw error;
                }
            }

            const wasRunning = await this.isUPSServiceRunning();
            const shouldStart = service === 'enable';
            await this.writeConfiguration(updates, wasRunning, shouldStart);
            return shouldStart;
        } catch (error) {
            this.logger.error('Error configuring UPS:', error);
            throw new Error(
                `Failed to configure UPS: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }

    private mergeConfigurations(config: UPSConfigInput, currentConfig: UPSConfig) {
        const currentCustomCable = getCustomUpsCable(currentConfig);
        return {
            service: config.service ?? currentConfig.SERVICE ?? 'disable',
            upsCable:
                config.upsCable ??
                (currentCustomCable !== undefined ? UPSCableType.CUSTOM : currentConfig.UPSCABLE) ??
                UPSCableType.USB,
            customUpsCable: config.customUpsCable ?? currentCustomCable,
            upsType: config.upsType ?? currentConfig.UPSTYPE ?? 'usb',
            device: config.device ?? currentConfig.DEVICE ?? '',
            overrideUpsCapacity: config.overrideUpsCapacity ?? currentConfig.OVERRIDE_UPS_CAPACITY,
            batteryLevel: config.batteryLevel ?? currentConfig.BATTERYLEVEL ?? 10,
            minutes: config.minutes ?? currentConfig.MINUTES ?? 5,
            timeout: config.timeout ?? currentConfig.TIMEOUT ?? 0,
            killUps: config.killUps ?? currentConfig.KILLUPS ?? 'no',
        };
    }

    private validateConfiguration(config: ReturnType<typeof this.mergeConfigurations>): void {
        if (!config.upsType) {
            throw new Error('upsType is required');
        }
        if (!config.device && config.upsType !== 'usb') {
            throw new Error('device is required for non-USB UPS types');
        }
        if (config.upsCable === UPSCableType.CUSTOM && !config.customUpsCable) {
            throw new Error('Custom cable configuration is required');
        }
    }

    private async isUPSServiceRunning(): Promise<boolean> {
        const { exitCode } = await execa('/usr/bin/pgrep', ['-x', 'apcupsd'], {
            reject: false,
            timeout: 10000,
        });
        if (exitCode === 0) return true;
        if (exitCode === 1) return false;
        throw new Error('Could not determine whether apcupsd is running');
    }

    private async stopUPSService(): Promise<void> {
        await execa('/etc/rc.d/rc.apcupsd', ['stop'], { timeout: 10000, reject: false });
        if (await this.isUPSServiceRunning()) {
            throw new Error('Could not confirm that the UPS service stopped');
        }
    }

    private async startUPSService(): Promise<void> {
        await execa('/etc/rc.d/rc.apcupsd', ['start'], { timeout: 10000 });
        if (!(await this.isUPSServiceRunning())) {
            throw new Error('apcupsd did not start');
        }
    }

    private async writeConfiguration(
        updates: ConfigFileUpdate[],
        wasRunning: boolean,
        shouldStart: boolean
    ): Promise<void> {
        const applied: ConfigFileUpdate[] = [];
        let startAttempted = false;
        let stopConfirmed = !wasRunning;
        try {
            if (wasRunning) {
                await this.stopUPSService();
                stopConfirmed = true;
            }
            const nativeConfig = updates[0];
            if (nativeConfig.previous !== null && nativeConfig.previous !== nativeConfig.contents) {
                await this.writeFileAtomically(`${nativeConfig.path}.backup`, nativeConfig.previous);
            }
            for (const update of updates) {
                if (update.previous === update.contents) continue;
                await this.writeFileAtomically(update.path, update.contents);
                applied.push(update);
            }
            if (shouldStart) {
                startAttempted = true;
                stopConfirmed = false;
                await this.startUPSService();
            }
        } catch (error) {
            let recoveryComplete = true;
            if (startAttempted) {
                try {
                    await this.stopUPSService();
                    stopConfirmed = true;
                } catch (stopError) {
                    recoveryComplete = false;
                    this.logger.error('Could not stop apcupsd after the failed start', stopError);
                }
            }
            for (const { path, previous } of applied.reverse()) {
                try {
                    if (previous === null) {
                        await rm(path);
                    } else {
                        await this.writeFileAtomically(path, previous);
                    }
                } catch (restoreError) {
                    recoveryComplete = false;
                    this.logger.error(`Failed to restore UPS file ${path}`, restoreError);
                }
            }
            if (recoveryComplete && wasRunning) {
                try {
                    if (stopConfirmed || !(await this.isUPSServiceRunning())) {
                        await this.startUPSService();
                    }
                } catch (startError) {
                    recoveryComplete = false;
                    this.logger.error(
                        'Failed to restart apcupsd after restoring configuration',
                        startError
                    );
                }
            }
            if (!recoveryComplete) {
                throw new Error('Recovery incomplete: could not restore the previous UPS state', {
                    cause: error,
                });
            }
            throw error;
        }
    }

    private async writeFileAtomically(path: string, contents: string): Promise<void> {
        let target = path;
        let metadata: Stats | undefined;
        try {
            target = await realpath(path);
            metadata = await stat(target);
        } catch (error) {
            if (!this.hasErrorCode(error, 'ENOENT')) throw error;
        }

        const temporaryPath = `${target}.${randomUUID()}.tmp`;
        const handle = await open(temporaryPath, 'wx', metadata?.mode ?? 0o600);
        try {
            try {
                await handle.writeFile(contents, 'utf-8');
                const written = await handle.stat();
                if (written.size !== Buffer.byteLength(contents, 'utf-8')) {
                    throw new Error(`Incomplete write to ${path}`);
                }
                if (metadata && (written.uid !== metadata.uid || written.gid !== metadata.gid)) {
                    await handle.chown(metadata.uid, metadata.gid);
                }
                if (metadata && written.mode !== metadata.mode) {
                    await handle.chmod(metadata.mode);
                }
                await handle.sync();
            } finally {
                await handle.close();
            }
            await rename(temporaryPath, target);
        } catch (error) {
            await rm(temporaryPath, { force: true }).catch((cleanupError) => {
                this.logger.warn('Could not remove temporary UPS config file', cleanupError);
            });
            throw error;
        }
    }

    private updateShutdownScript(content: string, enabled: boolean): string {
        const poweroff = '/sbin/poweroff';
        const killPower = '/etc/apcupsd/apccontrol killpower; /sbin/poweroff';
        if (!enabled) return content.replace(killPower, poweroff);
        if (content.includes(killPower)) return content;
        return content.replace(poweroff, killPower);
    }

    private hasErrorCode(error: unknown, code: string): boolean {
        return error instanceof Error && 'code' in error && error.code === code;
    }

    private async readFileIfExists(path: string): Promise<string | null> {
        try {
            return await readFile(path, 'utf-8');
        } catch (error) {
            if (this.hasErrorCode(error, 'ENOENT')) {
                return null;
            }
            throw error;
        }
    }

    private parseUPSData(data: string): Record<string, string> {
        const readings: Record<string, string> = {};
        for (const line of data.split('\n')) {
            const match = /^([A-Z]+)[ \t]*:[ \t]*(.+)$/.exec(line);
            if (match) readings[match[1]] = match[2].trim();
        }
        return readings;
    }

    getCurrentConfig(): Promise<UPSConfig> {
        return this.queueConfiguration(async () => {
            const [nativeContents, savedContents] = await Promise.all([
                this.readFileIfExists(this.configPath),
                this.readFileIfExists(this.settingsPath),
            ]);
            return this.parseConfiguration(nativeContents, savedContents);
        });
    }

    private parseConfiguration(nativeContents: string | null, savedContents: string | null): UPSConfig {
        const values: Record<string, number | string> = {};
        for (const [text, pattern] of [
            [nativeContents ?? '', DAEMON_DIRECTIVE],
            [savedContents ?? '', SAVED_SETTING],
        ] as const) {
            for (const line of text.split(/\r?\n/)) {
                const match = pattern.exec(line);
                if (!match) continue;
                const [, name, raw = ''] = match;
                const native = pattern === DAEMON_DIRECTIVE;
                const key = native ? name.toUpperCase() : name;
                const value = (native ? raw.replace(DAEMON_COMMENT, '') : raw).trim();
                const unquoted =
                    value.startsWith('"') && value.endsWith('"')
                        ? value.slice(1, -1).replace(/\\(["$\\])/g, '$1')
                        : value;
                if (NUMBER_SETTINGS.includes(key)) {
                    if (unquoted === '') {
                        delete values[key];
                    } else {
                        const number = (native ? /^[+-]?\d+/ : /^-?\d+$/).exec(unquoted)?.[0];
                        if (number !== undefined) values[key] = Number(number);
                    }
                } else {
                    values[key] = unquoted;
                }
            }
        }
        return UPSConfigSchema.parse(values);
    }

    private escapeSavedValue(value: string | number): string {
        const text = String(value);
        // WebGUI parses the file as INI and sources it as shell during boot.
        if (text.includes('\0') || /[\r\n`]/.test(text)) {
            throw new Error('UPS settings contain unsupported characters');
        }
        return text.replace(/["$\\]/g, '\\$&');
    }

    private updateNativeConfig(
        existing: string | null,
        values: Record<string, string | number | undefined>
    ): string {
        const contents = (existing ?? '').replace(
            /^# APC UPS Configuration File\r?\n# Generated by Unraid API\r?\n(?:\r?\n)?/,
            ''
        );
        const withHeader = contents.startsWith('## apcupsd.conf ')
            ? contents
            : `${APCUPSD_HEADER}\n${contents}`;
        const directives = new Map<string, string | null>(
            WEBGUI_ONLY_SETTINGS.map((key) => [key, null])
        );
        for (const [key, value] of Object.entries(values)) {
            if (value !== undefined) directives.set(key, `${key} ${value}`);
        }
        return this.updateConfigLines(withHeader, DAEMON_DIRECTIVE, directives);
    }

    private updateConfigLines(
        contents: string,
        pattern: RegExp,
        updates: Map<string, string | null>
    ): string {
        const lines: string[] = [];
        const replaced = new Set<string>();
        const native = pattern === DAEMON_DIRECTIVE;
        for (const line of contents.replace(/\r?\n$/, '').split(/\r?\n/)) {
            const match = pattern.exec(line);
            const name = match?.[1];
            const key = native ? name?.toUpperCase() : name;
            if (!key || !updates.has(key)) {
                if (line || contents) lines.push(line);
                continue;
            }
            const value = updates.get(key);
            const comment = native ? DAEMON_COMMENT.exec(match?.[2] ?? '')?.[0].trimStart() : undefined;
            if (value && !replaced.has(key)) {
                lines.push(comment ? `${value.trimEnd()} ${comment}` : value);
            } else if (comment) {
                lines.push(comment);
            }
            replaced.add(key);
        }
        for (const [key, value] of updates) {
            if (value && !replaced.has(key)) lines.push(value);
        }
        return lines.join('\n') + '\n';
    }
}
