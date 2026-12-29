import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, URL, URLSearchParams } from 'node:url';
import { runInNewContext } from 'node:vm';

import { createCallback } from '@unraid/shared-callbacks/client';
import { describe, expect, it } from 'vitest';

const redirectPage = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../plugin/source/dynamix.unraid.net/usr/local/emhttp/redirect.htm'
  ),
  'utf8'
);
const redirectScript = /<script>([\s\S]*?)<\/script>/.exec(redirectPage)?.[1];
if (!redirectScript) throw new Error('Missing WebGUI redirect script');

const followRedirect = (incoming: URL) => {
  const location = new URL(incoming);
  runInNewContext(redirectScript, {
    window: { location },
    document: { readyState: 'complete', getElementById: () => null },
    console: { log: () => undefined },
    setTimeout: () => undefined,
    URL,
    URLSearchParams,
  });
  return location;
};

describe('WebGUI callback redirect', () => {
  const receiver = 'https://tower.example/redirect?target=%2FTools%2FRegistration';
  const sender = 'https://account.example/server';
  const actions = [{ type: 'recover' as const, keyUrl: 'https://keys.example/Lifetime.key' }];
  const nonce = 'test-nonce';

  it.each([false, true])('passes the callback to the receiver when useHash is %s', (useHash) => {
    const callback = createCallback({ encryptionKey: 'test-callback-key', useHash });
    const incoming = new URL(callback.generateUrl(receiver, actions, 'forUpc', sender, nonce));
    const destination = followRedirect(incoming);

    expect(destination.pathname).toBe('/Tools/Registration');
    expect(destination.search).toBe('');
    expect(callback.watcher({ baseUrl: destination.href })).toMatchObject({ actions, sender, nonce });
  });

  it('preserves the Base64 characters when moving query data to the fragment', () => {
    const incoming = new URL(receiver);
    incoming.searchParams.set('data', 'ab+c/de=');

    expect(followRedirect(incoming).hash).toBe('#data=ab+c/de=');
  });
});
