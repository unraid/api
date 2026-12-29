import { createPinia, setActivePinia } from 'pinia';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExternalKeyActions } from '@unraid/shared-callbacks';
import type { MockInstance } from 'vitest';

import { useInstallKeyStore } from '~/store/installKey';

const setError = vi.hoisted(() => vi.fn());
vi.mock('~/store/errors', () => ({
  useErrorsStore: () => ({ setError }),
}));

const action: ExternalKeyActions = {
  type: 'recover',
  keyUrl: 'https://keys.example.test/fixture/Lifetime.key',
};

const confirmed = () => Response.json({ status: 'success' });

describe('InstallKey Store with the real WebGUI request client', () => {
  let store: ReturnType<typeof useInstallKeyStore>;
  let fetch: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    setActivePinia(createPinia());
    setError.mockReset();
    store = useInstallKeyStore();
    fetch = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it('waits for the installer response before showing success', async () => {
    let reply: ((response: Response) => void) | undefined;
    fetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          reply = resolve;
        })
    );
    const installation = store.install(action);
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(store.keyInstallStatus).toBe('installing');
    } finally {
      reply?.(confirmed());
      await installation;
    }
    expect(store.keyInstallStatus).toBe('success');
    const requestUrl = new URL(String(fetch.mock.calls[0][0]), location.origin);
    expect(requestUrl.pathname).toBe('/webGui/include/InstallKey.php');
    expect(requestUrl.searchParams.get('url')).toBe(action.keyUrl);
    expect(store.keyType).toBe('Lifetime');
  });

  it.each([
    ['an installer failure with HTTP 200', () => Response.json({ status: 'error' })],
    ['an empty success response', () => new Response(null, { status: 204 })],
    [
      'a signed-out WebGUI login page',
      () =>
        new Response('<html>Sign in</html>', {
          headers: { 'content-type': 'text/html' },
        }),
    ],
  ])('rejects %s', async (_name, response) => {
    fetch.mockResolvedValueOnce(response());

    await store.install(action);

    expect(store.keyInstallStatus).toBe('failed');
    expect(setError).toHaveBeenCalledOnce();
  });

  it('reports the HTTP failure without disclosing the license URL or response body', async () => {
    fetch.mockResolvedValueOnce(Response.json({ error: action.keyUrl }, { status: 500 }));

    await store.install(action);

    expect(store.keyInstallStatus).toBe('failed');
    expect(setError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('500') })
    );
    expect(JSON.stringify(setError.mock.calls)).not.toContain(action.keyUrl);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(action.keyUrl);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(action.keyUrl);
  });

  it('rejects a missing key URL before making a request', async () => {
    const { keyUrl: _keyUrl, ...malformedAction } = action;
    await store.install(malformedAction as ExternalKeyActions);

    expect(store.keyInstallStatus).toBe('failed');
    expect(fetch).not.toHaveBeenCalled();
  });
});
