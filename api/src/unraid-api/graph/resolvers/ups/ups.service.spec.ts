import { Test, TestingModule } from '@nestjs/testing';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import type { Mock } from 'vitest';
import { PubSub } from 'graphql-subscriptions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    UPSCableType,
    UPSConfigInput,
    UPSKillPower,
    UPSServiceState,
    UPSType,
} from '@app/unraid-api/graph/resolvers/ups/ups.inputs.js';
import { UPSResolver } from '@app/unraid-api/graph/resolvers/ups/ups.resolver.js';
import { UPSService } from '@app/unraid-api/graph/resolvers/ups/ups.service.js';

// Mock dependencies
vi.mock('execa');

const mockExeca = vi.mocked((await import('execa')).execa);

describe('UPSService', () => {
    let service: UPSService;
    let tempDir: string;
    let configPath: string;
    let backupPath: string;
    let settingsPath: string;
    let running: boolean;
    let startSucceeds: boolean;
    let readTelemetry: Mock<() => string>;

    const mockCurrentConfig = {
        SERVICE: 'disable',
        UPSCABLE: 'usb',
        UPSTYPE: 'usb',
        DEVICE: '/dev/ttyUSB0',
        BATTERYLEVEL: 20,
        MINUTES: 15,
        TIMEOUT: 30,
        KILLUPS: 'no',
        NISIP: '0.0.0.0',
        NETSERVER: 'off',
        UPSNAME: 'MyUPS',
        MODELNAME: 'APC UPS',
        SCRIPTDIR: '/etc/apcupsd',
        EVENTSFILE: '/var/log/apcupsd.events',
    };

    // Helper to create config file content
    const createConfigContent = (config: Record<string, string | number>): string => {
        const lines = ['# APC UPS Configuration File'];
        for (const [key, value] of Object.entries(config)) {
            if (value !== undefined) {
                lines.push(
                    `${key} ${typeof value === 'string' && value.includes(' ') ? `"${value}"` : value}`
                );
            }
        }
        return lines.join('\n') + '\n';
    };

    beforeEach(async () => {
        vi.clearAllMocks();

        // Create temporary directory for test files
        tempDir = await mkdtemp(join(tmpdir(), 'ups-test-'));
        configPath = join(tempDir, 'apcupsd.conf');
        backupPath = `${configPath}.backup`;
        settingsPath = join(tempDir, 'dynamix.apcupsd.cfg');
        running = false;
        startSucceeds = true;
        readTelemetry = vi.fn(() => 'MODEL : Real UPS\nSTATUS : ONLINE\n');

        const module: TestingModule = await Test.createTestingModule({
            providers: [UPSService],
        }).compile();

        service = module.get<UPSService>(UPSService);

        Object.defineProperty(service, 'configPath', { value: configPath });
        Object.defineProperty(service, 'settingsPath', { value: settingsPath });
        service['rc6Path'] = join(tempDir, 'rc.6');

        vi.spyOn(service['logger'], 'debug').mockImplementation(() => {});
        vi.spyOn(service['logger'], 'error').mockImplementation(() => {});

        mockExeca.mockImplementation((file, args) => {
            if (file === '/etc/rc.d/rc.apcupsd') {
                running = Array.isArray(args) && args[0] === 'start' && startSucceeds;
            }
            const exitCode = file === '/usr/bin/pgrep' && !running ? 1 : 0;
            const stdout = file === '/sbin/apcaccess' ? readTelemetry() : '';
            return Promise.resolve({ stdout, stderr: '', exitCode }) as ReturnType<typeof mockExeca>;
        });

        // Create initial config file
        await writeFile(configPath, createConfigContent(mockCurrentConfig));
    });

    afterEach(async () => {
        // Clean up temp directory
        await rm(tempDir, { recursive: true, force: true });
    });

    describe('configureUPS', () => {
        it('publishes an update when the UPS status becomes available after restart', async () => {
            running = true;
            await writeFile(settingsPath, 'SERVICE="enable"\n');
            readTelemetry.mockReturnValueOnce('MODEL : Real UPS\n');
            const pubSub = new PubSub();
            const publish = vi.spyOn(pubSub, 'publish');
            const resolver = new UPSResolver(service, pubSub);

            await expect(resolver.configureUps({ batteryLevel: 25 })).resolves.toBe(true);

            expect(publish).toHaveBeenCalledExactlyOnceWith('upsUpdates', {
                upsUpdates: expect.objectContaining({ model: 'Real UPS', status: 'ONLINE' }),
            });
        });

        it('keeps the save when the UPS status stays unavailable through the retry window', async () => {
            const firstRead = Promise.withResolvers<void>();
            readTelemetry.mockImplementation(() => {
                firstRead.resolve();
                return 'MODEL : Real UPS\n';
            });
            const pubSub = new PubSub();
            const publish = vi.spyOn(pubSub, 'publish');
            const resolver = new UPSResolver(service, pubSub);

            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
            try {
                const save = resolver.configureUps({ service: UPSServiceState.ENABLE });
                await Promise.race([firstRead.promise, save]);
                await vi.advanceTimersByTimeAsync(3000);

                await expect(save).resolves.toBe(true);
                expect(await readFile(settingsPath, 'utf-8')).toContain('SERVICE="enable"');
                expect(readTelemetry.mock.calls.length).toBeGreaterThan(1);
                expect(publish).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });

        it('should merge partial config with existing values', async () => {
            const partialConfig: UPSConfigInput = {
                batteryLevel: 25,
                minutes: 10,
            };

            await service.configureUPS(partialConfig);
            expect(readTelemetry).not.toHaveBeenCalled();

            // Read the written config file
            const writtenConfig = await readFile(configPath, 'utf-8');

            // Should preserve existing values for fields not provided
            expect(writtenConfig).not.toMatch(/^SERVICE|^KILLUPS/m);
            expect(await readFile(settingsPath, 'utf-8')).toContain('SERVICE="disable"');
            expect(writtenConfig).toContain('UPSTYPE usb'); // preserved from existing
            expect(writtenConfig).toContain('BATTERYLEVEL 25'); // updated value
            expect(writtenConfig).toContain('MINUTES 10'); // updated value
            expect(writtenConfig).toContain('UPSNAME MyUPS'); // preserved
            expect(writtenConfig).toContain('DEVICE /dev/ttyUSB0'); // preserved
        });

        it('should use default values when neither input nor existing config provide values', async () => {
            // Write empty config file
            await writeFile(configPath, '# Empty config\n');

            const partialConfig: UPSConfigInput = {
                service: UPSServiceState.ENABLE,
            };

            await service.configureUPS(partialConfig);

            const writtenConfig = await readFile(configPath, 'utf-8');

            expect(writtenConfig).not.toMatch(/^SERVICE|^KILLUPS/m);
            expect(await readFile(settingsPath, 'utf-8')).toContain('SERVICE="enable"');
            expect(writtenConfig).toContain('UPSTYPE usb'); // default value
            expect(writtenConfig).toContain('BATTERYLEVEL 10'); // default value
            expect(writtenConfig).toContain('MINUTES 5'); // default value
        });

        it('should handle custom cable configuration', async () => {
            const config: UPSConfigInput = {
                upsCable: UPSCableType.CUSTOM,
                customUpsCable: 'custom-config-string',
            };

            await service.configureUPS(config);

            const writtenConfig = await readFile(configPath, 'utf-8');
            expect(writtenConfig).toContain('UPSCABLE custom-config-string');
            expect(await service.getCurrentConfig()).toMatchObject({
                UPSCABLE: 'custom',
                CUSTOMUPSCABLE: 'custom-config-string',
            });
            await service.configureUPS({ minutes: 30 });
            expect(await readFile(configPath, 'utf-8')).toContain('UPSCABLE custom-config-string');
        });

        it('should validate required fields after merging', async () => {
            // Write config without device field
            await writeFile(
                configPath,
                createConfigContent({
                    SERVICE: 'disable',
                    UPSTYPE: 'usb',
                })
            );

            const config: UPSConfigInput = {
                upsType: UPSType.NET, // requires device
                // device not provided and not in existing config
            };

            await expect(service.configureUPS(config)).rejects.toThrow(
                'device is required for non-USB UPS types'
            );
        });

        it('should handle killpower configuration for enable + yes', async () => {
            // Create a mock rc.6 file for this test
            const mockRc6Path = join(tempDir, 'mock-rc.6');
            await writeFile(mockRc6Path, '/sbin/poweroff', 'utf-8');
            service['rc6Path'] = mockRc6Path;

            const config: UPSConfigInput = {
                service: UPSServiceState.ENABLE,
                killUps: UPSKillPower.YES,
            };

            await service.configureUPS(config);

            // Should have modified the rc.6 file
            const rc6Content = await readFile(mockRc6Path, 'utf-8');
            expect(rc6Content).toContain('/etc/apcupsd/apccontrol killpower; /sbin/poweroff');

            expect(mockExeca).toHaveBeenCalledWith('/etc/rc.d/rc.apcupsd', ['start'], {
                timeout: 10000,
            });
        });

        it('should handle killpower configuration for disable case', async () => {
            // Create a mock rc.6 file with killpower already enabled
            const mockRc6Path = join(tempDir, 'mock-rc.6-2');
            await writeFile(mockRc6Path, '/etc/apcupsd/apccontrol killpower; /sbin/poweroff', 'utf-8');
            service['rc6Path'] = mockRc6Path;

            const config: UPSConfigInput = {
                service: UPSServiceState.DISABLE,
                killUps: UPSKillPower.YES,
            };

            await service.configureUPS(config);

            expect(await readFile(mockRc6Path, 'utf-8')).toBe('/sbin/poweroff');
            expect(await readFile(settingsPath, 'utf-8')).toContain('KILLUPS="yes"');
        });

        it('should start service when enabled', async () => {
            const config: UPSConfigInput = {
                service: UPSServiceState.ENABLE,
            };

            await service.configureUPS(config);

            expect(mockExeca).toHaveBeenCalledWith('/etc/rc.d/rc.apcupsd', ['start'], {
                timeout: 10000,
            });
        });

        it('should not start service when disabled', async () => {
            const config: UPSConfigInput = {
                service: UPSServiceState.DISABLE,
            };

            await service.configureUPS(config);

            // Should not call start
            expect(mockExeca).not.toHaveBeenCalledWith(
                '/etc/rc.d/rc.apcupsd',
                ['start'],
                expect.any(Object)
            );
        });

        it('should preserve existing config values not provided in input', async () => {
            const config: UPSConfigInput = {
                batteryLevel: 50, // only update battery level
            };

            await service.configureUPS(config);

            const configContent = await readFile(configPath, 'utf-8');

            // Should preserve existing values in the generated format
            expect(configContent).toContain('UPSNAME MyUPS');
            expect(configContent).toContain('UPSCABLE usb');
            expect(configContent).toContain('UPSTYPE usb');
            expect(configContent).toContain('DEVICE /dev/ttyUSB0');
            expect(configContent).toContain('MINUTES 15'); // from existing config
            expect(configContent).toContain('TIMEOUT 30'); // from existing config
            expect(configContent).toContain('NETSERVER off');
            expect(configContent).toContain('NISIP 0.0.0.0');
            expect(configContent).toContain('MODELNAME "APC UPS"'); // Values with spaces get quoted

            // Should update provided value
            expect(configContent).toContain('BATTERYLEVEL 50');

            expect(configContent).toContain('SCRIPTDIR /etc/apcupsd');
            expect(configContent).toContain('EVENTSFILE /var/log/apcupsd.events');
            expect(configContent).toMatch(/^## apcupsd.conf v1.1 ##\n/);
            expect(configContent).not.toMatch(/^(?:SERVICE|KILLUPS) /m);
            expect(await service.getCurrentConfig()).toMatchObject({
                SERVICE: 'disable',
                KILLUPS: 'no',
            });
        });

        it('should create backup before writing new config', async () => {
            const originalContent = await readFile(configPath, 'utf-8');

            const config: UPSConfigInput = {
                batteryLevel: 30,
            };

            await service.configureUPS(config);

            // Should create backup with original content
            const backupContent = await readFile(backupPath, 'utf-8');
            expect(backupContent).toBe(originalContent);

            // Should write new config
            const newContent = await readFile(configPath, 'utf-8');
            expect(newContent).toContain('BATTERYLEVEL 30');
            expect(newContent).not.toBe(originalContent);
        });

        it('round-trips network settings through the WebGUI config and keeps native directives', async () => {
            await writeFile(settingsPath, 'SERVICE="disable"\nKILLUPS="no"\nPLUGIN_SETTING="keep"\n');
            const input = {
                service: UPSServiceState.ENABLE,
                upsType: UPSType.NET,
                upsCable: UPSCableType.ETHER,
                device: '127.0.0.1:4551',
                batteryLevel: 0,
                minutes: 0,
                timeout: 0,
                overrideUpsCapacity: 750,
            };

            await service.configureUPS(input);
            await service.configureUPS({ minutes: 12 });

            const native = await readFile(configPath, 'utf-8');
            expect(native).toContain('DEVICE 127.0.0.1:4551');
            expect(native).toContain('MINUTES 12');
            expect(native).not.toMatch(/^(?:SERVICE|KILLUPS|CUSTOMUPSCABLE|OVERRIDE_UPS_CAPACITY) /m);
            expect(await readFile(settingsPath, 'utf-8')).toContain('PLUGIN_SETTING="keep"');
            expect(await service.getCurrentConfig()).toMatchObject({
                SERVICE: 'enable',
                DEVICE: input.device,
                OVERRIDE_UPS_CAPACITY: 750,
                BATTERYLEVEL: 0,
                MINUTES: 12,
            });
            expect(mockExeca).toHaveBeenCalledWith('/etc/rc.d/rc.apcupsd', ['stop'], expect.anything());
            expect(running).toBe(true);
        });

        it('restores native settings if writing the WebGUI settings fails', async () => {
            const originalContent = await readFile(configPath, 'utf-8');
            running = true;
            const writeFileAtomically = service['writeFileAtomically'].bind(service);
            service['writeFileAtomically'] = async (path, contents) => {
                if (path === settingsPath) throw new Error('Write failed');
                await writeFileAtomically(path, contents);
            };

            await expect(service.configureUPS({ batteryLevel: 30 })).rejects.toThrow(/Write failed/);

            expect(await readFile(configPath, 'utf-8')).toBe(originalContent);
            expect(
                mockExeca.mock.calls.map(([command, args]) =>
                    command === '/usr/bin/pgrep' ? 'probe' : Array.isArray(args) ? args[0] : command
                )
            ).toEqual(['probe', 'stop', 'probe', 'start', 'probe']);
            expect(running).toBe(true);
        });

        it('reports startup failure when the legacy script exits successfully without a daemon', async () => {
            const originalContent = await readFile(configPath, 'utf-8');
            startSucceeds = false;
            await expect(service.configureUPS({ service: UPSServiceState.ENABLE })).rejects.toThrow(
                /apcupsd did not start/
            );
            expect(await readFile(configPath, 'utf-8')).toBe(originalContent);
            await expect(readFile(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
        });

        it('keeps native thresholds and comments while removing duplicate directives', async () => {
            await writeFile(
                configPath,
                '## apcupsd.conf v1.1 ##\nTIMEOUT 5\ntimeout 20 # last timeout\nMinuTes 15 # reserve\nDEVICE /dev/ttyUSB0 # local port\n'
            );
            await writeFile(settingsPath, 'SERVICE="disable"\n');

            expect(await service.getCurrentConfig()).toMatchObject({
                MINUTES: 15,
                TIMEOUT: 20,
                DEVICE: '/dev/ttyUSB0',
            });
            await service.configureUPS({ batteryLevel: 50, timeout: 30 });

            const contents = await readFile(configPath, 'utf-8');
            expect(contents.match(/^timeout .+$/gim)).toEqual(['TIMEOUT 30']);
            expect(contents).toContain('# last timeout');
            expect(contents).toContain('MINUTES 15 # reserve');
            expect(contents).toContain('DEVICE /dev/ttyUSB0 # local port');
            expect(await readFile(settingsPath, 'utf-8')).toContain('MINUTES="15"');
            expect(await readFile(settingsPath, 'utf-8')).toContain('DEVICE="/dev/ttyUSB0"');
        });

        it('restarts an originally running daemon if stop verification fails after stopping it', async () => {
            running = true;
            const original = await readFile(configPath, 'utf-8');
            const probe = service['isUPSServiceRunning'].bind(service);
            let probes = 0;
            service['isUPSServiceRunning'] = async () => {
                if (++probes === 2) throw new Error('Stop verification timed out');
                return probe();
            };

            await expect(service.configureUPS({ batteryLevel: 30 })).rejects.toThrow(
                /Stop verification/
            );
            expect(await readFile(configPath, 'utf-8')).toBe(original);
            expect(running).toBe(true);
        });

        it.each([false, true])(
            'restores the prior daemon state after a failed start probe (running=%s)',
            async (wasRunning) => {
                running = wasRunning;
                const original = await readFile(configPath, 'utf-8');
                const probe = service['isUPSServiceRunning'].bind(service);
                let probes = 0;
                service['isUPSServiceRunning'] = async () => {
                    if (++probes === (wasRunning ? 3 : 2))
                        throw new Error('Start verification timed out');
                    return probe();
                };

                await expect(service.configureUPS({ service: UPSServiceState.ENABLE })).rejects.toThrow(
                    /Start verification/
                );
                expect(
                    mockExeca.mock.calls
                        .filter(([command]) => command === '/etc/rc.d/rc.apcupsd')
                        .map(([, args]) => args)
                ).toEqual(
                    wasRunning ? [['stop'], ['start'], ['stop'], ['start']] : [['start'], ['stop']]
                );
                expect(await readFile(configPath, 'utf-8')).toBe(original);
                await expect(readFile(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
                expect(running).toBe(wasRunning);
            }
        );

        it('restores both saved files without restarting if cleanup cannot confirm the stop', async () => {
            running = true;
            const nativeBefore = await readFile(configPath, 'utf-8');
            const settingsBefore = 'SERVICE="enable"\nBATTERYLEVEL="20"\n';
            await writeFile(settingsPath, settingsBefore);
            const probe = service['isUPSServiceRunning'].bind(service);
            let probes = 0;
            service['isUPSServiceRunning'] = async () => {
                if (++probes >= 3) throw new Error('Daemon state unknown');
                return probe();
            };

            await expect(service.configureUPS({ batteryLevel: 40 })).rejects.toThrow(
                /Recovery incomplete/
            );

            expect(await readFile(configPath, 'utf-8')).toBe(nativeBefore);
            expect(await readFile(settingsPath, 'utf-8')).toBe(settingsBefore);
            expect(
                mockExeca.mock.calls
                    .filter(([command]) => command === '/etc/rc.d/rc.apcupsd')
                    .map(([, args]) => args)
            ).toEqual([['stop'], ['start'], ['stop']]);
        });

        it('waits for the paired settings write before reading the configuration', async () => {
            const reachedSettings = Promise.withResolvers<void>();
            const resumeSettings = Promise.withResolvers<void>();
            const write = service['writeFileAtomically'].bind(service);
            service['writeFileAtomically'] = async (path, contents) => {
                if (path === settingsPath) {
                    reachedSettings.resolve();
                    await resumeSettings.promise;
                }
                await write(path, contents);
            };

            const save = service.configureUPS({ batteryLevel: 40 });
            await reachedSettings.promise;
            const read = service.getCurrentConfig();
            resumeSettings.resolve();
            await save;
            expect(await read).toMatchObject({ SERVICE: 'disable', BATTERYLEVEL: 40 });
        });
    });

    describe('getUPSData', () => {
        it.each([
            { exitCode: 1, stdout: 'MODEL : Real UPS\nSTATUS : ONLINE\n' },
            { exitCode: 0, stdout: 'HOSTNAME : tower\n' },
            { exitCode: 0, stdout: 'MODEL : Real UPS\n' },
        ])('returns unavailable for failed or incomplete telemetry ($stdout)', async (result) => {
            mockExeca.mockResolvedValueOnce(result as Awaited<ReturnType<typeof mockExeca>>);
            expect(await service.getUPSData()).toBeNull();
        });

        it('returns the real model, status, and readings', async () => {
            mockExeca.mockResolvedValueOnce({
                exitCode: 0,
                stdout: 'MODEL    : Real UPS\nSTATUS   : ONBATT\nTIMELEFT : 27.5 Minutes\n',
            } as Awaited<ReturnType<typeof mockExeca>>);
            expect(await service.getUPSData()).toEqual({
                MODEL: 'Real UPS',
                STATUS: 'ONBATT',
                TIMELEFT: '27.5 Minutes',
            });
        });
    });

    describe('killpower functionality', () => {
        let tempRc6Path: string;

        beforeEach(async () => {
            // Create a temporary rc.6 file for testing
            tempRc6Path = join(tempDir, 'rc.6');

            // Create a mock rc.6 content
            const mockRc6Content = `#!/bin/sh
# Shutdown script
echo "Shutting down..."
/sbin/poweroff
exit 0
`;
            await writeFile(tempRc6Path, mockRc6Content, 'utf-8');

            // Override the rc6Path in the service (we'll need to make it configurable)
            service['rc6Path'] = tempRc6Path;
        });

        it('should enable killpower when killUps=yes and service=enable', async () => {
            const config: UPSConfigInput = {
                killUps: UPSKillPower.YES,
                service: UPSServiceState.ENABLE,
                upsType: UPSType.USB,
            };

            await service.configureUPS(config);

            const rc6Content = await readFile(tempRc6Path, 'utf-8');
            expect(rc6Content).toContain('/etc/apcupsd/apccontrol killpower; /sbin/poweroff');
            // The file still contains "exit 0" on a separate line
            expect(rc6Content).toContain('exit 0');
        });

        it('should disable killpower when killUps=no', async () => {
            // First enable killpower
            const enableConfig: UPSConfigInput = {
                killUps: UPSKillPower.YES,
                service: UPSServiceState.ENABLE,
                upsType: UPSType.USB,
            };
            await service.configureUPS(enableConfig);

            // Then disable it
            const disableConfig: UPSConfigInput = {
                killUps: UPSKillPower.NO,
                service: UPSServiceState.ENABLE,
                upsType: UPSType.USB,
            };
            await service.configureUPS(disableConfig);

            const rc6Content = await readFile(tempRc6Path, 'utf-8');
            expect(rc6Content).not.toContain('apccontrol killpower');
            expect(rc6Content).toContain('/sbin/poweroff\nexit 0'); // Should be restored
        });

        it('should not enable killpower when service=disable', async () => {
            const config: UPSConfigInput = {
                killUps: UPSKillPower.YES,
                service: UPSServiceState.DISABLE, // Service is disabled
                upsType: UPSType.USB,
            };

            await service.configureUPS(config);

            const rc6Content = await readFile(tempRc6Path, 'utf-8');
            expect(rc6Content).not.toContain('apccontrol killpower');
        });

        it('should handle missing rc.6 file gracefully', async () => {
            // Remove the file
            await unlink(tempRc6Path);

            const config: UPSConfigInput = {
                killUps: UPSKillPower.YES,
                service: UPSServiceState.ENABLE,
                upsType: UPSType.USB,
            };

            // Should not throw - just skip killpower configuration
            await expect(service.configureUPS(config)).resolves.not.toThrow();
        });

        it('should be idempotent - enabling killpower multiple times', async () => {
            const config: UPSConfigInput = {
                killUps: UPSKillPower.YES,
                service: UPSServiceState.ENABLE,
                upsType: UPSType.USB,
            };

            // Enable killpower twice
            await service.configureUPS(config);
            const firstContent = await readFile(tempRc6Path, 'utf-8');

            await service.configureUPS(config);
            const secondContent = await readFile(tempRc6Path, 'utf-8');

            // Content should be the same after second run
            expect(firstContent).toBe(secondContent);
            // Should only have one instance of killpower
            expect((secondContent.match(/apccontrol killpower/g) || []).length).toBe(1);
        });

        it('should be idempotent - disabling killpower multiple times', async () => {
            const config: UPSConfigInput = {
                killUps: UPSKillPower.NO,
                service: UPSServiceState.ENABLE,
                upsType: UPSType.USB,
            };

            // Disable killpower twice (when it's not enabled)
            await service.configureUPS(config);
            const firstContent = await readFile(tempRc6Path, 'utf-8');

            await service.configureUPS(config);
            const secondContent = await readFile(tempRc6Path, 'utf-8');

            // Content should be the same after second run
            expect(firstContent).toBe(secondContent);
            expect(secondContent).not.toContain('apccontrol killpower');
        });
    });
});
