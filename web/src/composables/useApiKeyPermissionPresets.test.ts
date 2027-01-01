import { describe, expect, it } from 'vitest';

import { AuthAction, Resource } from '~/composables/gql/graphql.js';
import { useApiKeyPermissionPresets } from '~/composables/useApiKeyPermissionPresets.js';

describe('bulk API key permission presets', () => {
  const { applyPreset } = useApiKeyPermissionPresets();

  it.each([
    ['read_all', AuthAction.READ_ANY],
    ['update_all', AuthAction.UPDATE_ANY],
  ])('excludes key management from %s', (preset, action) => {
    const [permission] = applyPreset(preset);

    expect(permission.resources).toContain(Resource.DOCKER);
    expect(permission.resources).toHaveLength(Object.values(Resource).length - 1);
    expect(permission.resources).not.toContain(Resource.API_KEY);
    expect(permission.actions).toEqual([action]);
  });

  it('preserves explicitly selected key management when adding a preset', () => {
    const keyManagement = { resources: [Resource.API_KEY], actions: [AuthAction.READ_ANY] };
    const permissions = applyPreset('update_all', [keyManagement]);

    expect(permissions[0]).toEqual(keyManagement);
    expect(permissions[1].resources).not.toContain(Resource.API_KEY);
  });
});
