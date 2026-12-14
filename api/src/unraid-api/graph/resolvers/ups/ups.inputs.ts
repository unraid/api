import { Field, InputType, Int, registerEnumType } from '@nestjs/graphql';

import { IsEnum, IsOptional, IsString, Max, Min, NotContains } from 'class-validator';

/**
 * Service state for UPS daemon
 */
export enum UPSServiceState {
    ENABLE = 'enable',
    DISABLE = 'disable',
}

/**
 * UPS cable types
 */
export enum UPSCableType {
    USB = 'usb',
    SIMPLE = 'simple',
    SMART = 'smart',
    ETHER = 'ether',
    CUSTOM = 'custom',
}

/**
 * UPS communication types
 */
export enum UPSType {
    USB = 'usb',
    APCSMART = 'apcsmart',
    NET = 'net',
    SNMP = 'snmp',
    DUMB = 'dumb',
    PCNET = 'pcnet',
    MODBUS = 'modbus',
}

/**
 * Kill UPS power after shutdown option
 */
export enum UPSKillPower {
    YES = 'yes',
    NO = 'no',
}

// Register enums with GraphQL
registerEnumType(UPSServiceState, {
    name: 'UPSServiceState',
    description: 'Service state for UPS daemon',
});

registerEnumType(UPSCableType, {
    name: 'UPSCableType',
    description: 'UPS cable connection types',
});

registerEnumType(UPSType, {
    name: 'UPSType',
    description: 'UPS communication protocols',
});

registerEnumType(UPSKillPower, {
    name: 'UPSKillPower',
    description: 'Kill UPS power after shutdown option',
});

@InputType()
export class UPSConfigInput {
    @Field(() => UPSServiceState, {
        nullable: true,
        description: 'Enable or disable the UPS monitoring service',
    })
    @IsOptional()
    @IsEnum(UPSServiceState)
    service?: UPSServiceState;

    @Field(() => UPSCableType, {
        nullable: true,
        description: 'Type of cable connecting the UPS to the server',
    })
    @IsOptional()
    @IsEnum(UPSCableType)
    upsCable?: UPSCableType;

    @Field({
        nullable: true,
        description:
            'Custom cable configuration (only used when upsCable is CUSTOM). Format depends on specific UPS model',
    })
    @IsOptional()
    @IsString()
    @NotContains('\r')
    @NotContains('\n')
    customUpsCable?: string;

    @Field(() => UPSType, {
        nullable: true,
        description: 'UPS communication protocol',
    })
    @IsOptional()
    @IsEnum(UPSType)
    upsType?: UPSType;

    @Field({
        nullable: true,
        description:
            "Device path or network address for UPS connection. Examples: '/dev/ttyUSB0' for USB, '192.168.1.100:3551' for network",
    })
    @IsOptional()
    @IsString()
    @NotContains('\r')
    @NotContains('\n')
    device?: string;

    @Field(() => Int, {
        nullable: true,
        description:
            'Override UPS capacity for runtime calculations. Unit: watts (W). Leave unset to use UPS-reported capacity',
    })
    @IsOptional()
    @Min(0, { message: 'Override UPS capacity must be a positive number' })
    overrideUpsCapacity?: number;

    @Field(() => Int, {
        nullable: true,
        description:
            'Battery level percentage to initiate shutdown. Unit: percent (%) - Valid range: 0-100',
    })
    @IsOptional()
    @Min(0, { message: 'Battery level must be between 0 and 100' })
    @Max(100, { message: 'Battery level must be between 0 and 100' })
    batteryLevel?: number;

    @Field(() => Int, {
        nullable: true,
        description: 'Runtime left in minutes to initiate shutdown. Unit: minutes',
    })
    @IsOptional()
    @Min(0, { message: 'Minutes must be 0 or greater' })
    minutes?: number;

    @Field(() => Int, {
        nullable: true,
        description:
            'Time on battery before shutdown. Unit: seconds. Set to 0 to disable timeout-based shutdown',
    })
    @IsOptional()
    @Min(0, { message: 'Timeout must be 0 or greater (0 disables timeout-based shutdown)' })
    timeout?: number;

    @Field(() => UPSKillPower, {
        nullable: true,
        description:
            'Turn off UPS power after system shutdown. Useful for ensuring complete power cycle',
    })
    @IsOptional()
    @IsEnum(UPSKillPower)
    killUps?: UPSKillPower;
}
