import { describe, expect, it } from 'vitest';

import manifest from '../../restic.manifest.json' with { type: 'json' };

describe('Restic manifest', () => {
    it('pins one release by version, asset, URL and checksum', () => {
        expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
        expect(manifest.asset).toBe(`restic_${manifest.version}_linux_amd64.bz2`);
        expect(manifest.url).toBe(
            `https://github.com/restic/restic/releases/download/v${manifest.version}/${manifest.asset}`
        );
        expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    });
});
