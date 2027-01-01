import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getters } from '@app/store/index.js';
import { FlashResolver } from '@app/unraid-api/graph/resolvers/flash/flash.resolver.js';

vi.mock('@app/store/index.js', () => ({
    getters: {
        emhttp: vi.fn(),
    },
}));

describe('FlashResolver', () => {
    let resolver: FlashResolver;

    beforeEach(async () => {
        vi.clearAllMocks();
        vi.mocked(getters.emhttp).mockReturnValue({
            var: {
                flashGuid: '01234567-89ab-cdef-0123-456789abcdef',
                flashVendor: 'SanDisk',
                flashProduct: 'Cruzer',
            },
        } as unknown as ReturnType<typeof getters.emhttp>);

        const module: TestingModule = await Test.createTestingModule({
            providers: [FlashResolver],
        }).compile();

        resolver = module.get<FlashResolver>(FlashResolver);
    });

    it('should be defined', () => {
        expect(resolver).toBeDefined();
    });

    it('returns guid from emhttp flashGuid', async () => {
        const result = await resolver.flash();

        expect(result).toEqual({
            id: 'flash',
            guid: '01234567-89ab-cdef-0123-456789abcdef',
            vendor: 'SanDisk',
            product: 'Cruzer',
        });
    });
});
