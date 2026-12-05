import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    ForbiddenException,
    Get,
    Post,
    ServiceUnavailableException,
    UsePipes,
    ValidationPipe,
} from '@nestjs/common';

import { AuthAction, Resource } from '@unraid/shared/graphql.model.js';
import { UsePermissions } from '@unraid/shared/use-permissions.directive.js';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

import { ManagedBackupRequestError } from './managed-backup.request.js';
import {
    IncorrectRecoveryPhraseError,
    InvalidRecoveryPhraseError,
    ManagedBackupBusyError,
    ManagedBackupService,
    ManagedBackupSignedOutError,
    ManagedBackupStorageClearedError,
} from './managed-backup.service.js';

const signInRequired = () =>
    new ConflictException({
        message: 'Sign in to Unraid Connect to use flash backup.',
        reason: 'signed_out',
    });

function planRefusal(error: unknown): ForbiddenException | ConflictException | null {
    if (!(error instanceof ManagedBackupRequestError)) return null;
    if (error.reason === 'backup_not_entitled') {
        return new ForbiddenException({
            message: 'Backup storage is not included in your plan.',
            reason: 'backup_not_entitled',
        });
    }
    if (error.reason === 'backup_owner_mismatch') {
        return new ConflictException({
            message: 'The backup storage for this server belongs to another Unraid account.',
            reason: 'backup_owner_mismatch',
        });
    }
    return null;
}

class ManagedBackupSetupInput {
    @IsOptional()
    @IsString()
    @MaxLength(256)
    recoveryPhrase?: string;
}

class ManagedBackupUnlockInput {
    @IsOptional()
    @IsBoolean()
    removeAll = false;
}

@Controller('/graphql/api/connect/managed-backup')
export class ManagedBackupController {
    constructor(private readonly backup: ManagedBackupService) {}

    @Get('/status')
    @UsePermissions({ action: AuthAction.READ_ANY, resource: Resource.FLASH })
    async status(): Promise<unknown> {
        try {
            return await this.backup.status();
        } catch {
            throw new ServiceUnavailableException('Managed backup status is unavailable');
        }
    }

    @Post('/setup')
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.FLASH })
    @UsePipes(
        new ValidationPipe({
            transform: true,
            whitelist: true,
            forbidNonWhitelisted: true,
            validationError: { target: false, value: false },
        })
    )
    async setup(@Body() input: ManagedBackupSetupInput): Promise<unknown> {
        try {
            return await this.backup.setup(input.recoveryPhrase);
        } catch (error) {
            if (error instanceof InvalidRecoveryPhraseError) {
                throw new BadRequestException(
                    'Enter a recovery phrase without leading or trailing whitespace.'
                );
            }
            if (error instanceof IncorrectRecoveryPhraseError) {
                throw new BadRequestException('Recovery phrase is incorrect for the existing backup.');
            }
            const refusal = planRefusal(error);
            if (refusal) throw refusal;
            throw new ServiceUnavailableException(
                'Managed backup could not be prepared. Check your Connect plan and try again.'
            );
        }
    }

    @Post('/reconnect')
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.FLASH })
    async reconnect(): Promise<unknown> {
        try {
            return await this.backup.reconnect();
        } catch (error) {
            if (error instanceof ManagedBackupSignedOutError) throw signInRequired();
            if (error instanceof ManagedBackupBusyError) {
                throw new ConflictException('Wait for the current backup to finish before reconnecting');
            }
            if (error instanceof ManagedBackupStorageClearedError) {
                throw new ConflictException({
                    message:
                        'The backup storage this server used was cleared. Set it up again with a new recovery phrase.',
                    reason: 'storage_cleared',
                });
            }
            const refusal = planRefusal(error);
            if (refusal) throw refusal;
            throw new ServiceUnavailableException('Backup storage could not be reconnected');
        }
    }

    @Post('/free-space')
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.FLASH })
    freeSpace() {
        try {
            return this.backup.startFreeSpace();
        } catch (error) {
            if (error instanceof ManagedBackupSignedOutError) throw signInRequired();
            throw error;
        }
    }

    @Post('/run')
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.FLASH })
    run() {
        try {
            return this.backup.startBackup();
        } catch (error) {
            if (error instanceof ManagedBackupSignedOutError) throw signInRequired();
            throw error;
        }
    }

    @Get('/locks')
    @UsePermissions({ action: AuthAction.READ_ANY, resource: Resource.FLASH })
    async locks(): Promise<unknown> {
        try {
            return await this.backup.listLocks();
        } catch {
            throw new ServiceUnavailableException('Repository locks could not be loaded');
        }
    }

    @Post('/unlock')
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.FLASH })
    @UsePipes(
        new ValidationPipe({
            transform: true,
            whitelist: true,
            forbidNonWhitelisted: true,
            validationError: { target: false, value: false },
        })
    )
    async unlock(@Body() input: ManagedBackupUnlockInput): Promise<unknown> {
        try {
            return await this.backup.unlock(input.removeAll);
        } catch (error) {
            if (error instanceof ManagedBackupBusyError) {
                throw new ConflictException('Wait for the current backup to finish before unlocking');
            }
            throw new ServiceUnavailableException('Repository locks could not be removed');
        }
    }
}
