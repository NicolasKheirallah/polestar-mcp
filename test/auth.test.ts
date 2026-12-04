import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthError, TokenProvider } from '../src/auth.js';
import type { Transport, TransportResponse } from '../src/transport.js';
import { ok, ScriptedTransport, tokenBody } from './helpers.js';

test('collapses concurrent token() callers into a single token request', async () => {
  let resolveFirst: (r: TransportResponse) => void = () => {};
  const slow: Transport = {
    fetch: (url, request) =>
      new Promise((resolve) => {
        resolveFirst = resolve;
        void url;
        void request;
      }),
  };
  const tp = new TokenProvider(slow, { tokenUrl: 'https://x/token', clientId: 'id', clientSecret: 'secret' });

  const pending = [tp.token(), tp.token(), tp.token()];
  await new Promise((resolve) => setImmediate(resolve)); // let the fetch start
  resolveFirst(tokenBody('token-1'));
  const [t1, t2, t3] = await Promise.all(pending);

  assert.equal(t1, 'token-1');
  assert.equal(t2, 'token-1');
  assert.equal(t3, 'token-1');
});

test('caches a valid token: repeated token() does not refetch', async () => {
  const transport = new ScriptedTransport([tokenBody('token-1')]);
  const tp = new TokenProvider(transport, { tokenUrl: 'https://x/token', clientId: 'id', clientSecret: 'secret' });
  const first = await tp.token();
  const second = await tp.token();
  assert.equal(first, 'token-1');
  assert.equal(second, 'token-1');
  assert.equal(transport.calls.length, 1);
});

test('refetches only after expiry minus skew, and sends the credentials + scope', async () => {
  let now = 1_000_000;
  const transport = new ScriptedTransport([
    tokenBody('token-1'), // first fetch → token-1
    ok({ accessToken: 'token-2', expiresIn: 3600, tokenType: 'Bearer' }), // refresh after expiry
  ]);
  const tp = new TokenProvider(transport, {
    tokenUrl: 'https://x/token',
    clientId: 'id',
    clientSecret: 'secret',
    scopes: ['pdp-telemetry/battery', 'pdp-charging/targetSoc'],
    now: () => now,
  });

  await tp.token();
  now += 3_200_000; // inside the 5-minute skew window → still cached
  await tp.token();
  now += 300_000; // past expiry − skew → refetch
  const refreshed = await tp.token();

  assert.equal(refreshed, 'token-2');
  assert.equal(transport.calls.length, 2); // 1 token request + 1 refresh
  const req = transport.calls[0]!.request;
  assert.equal(req.method, 'POST');
  assert.deepEqual(JSON.parse(req.body ?? '{}'), {
    clientId: 'id',
    clientSecret: 'secret',
    scope: 'pdp-telemetry/battery pdp-charging/targetSoc',
  });
});

test('surfaces token-endpoint failures as AuthError with OAuth error, requestId and timestamp', async () => {
  const transport = new ScriptedTransport([
    {
      status: 401,
      body: JSON.stringify({
        error: 'invalid_client',
        error_description: 'Bad credentials',
        requestId: 'auth-req-7',
        timestamp: '2026-01-01T00:00:00Z',
      }),
    },
  ]);
  const tp = new TokenProvider(transport, { tokenUrl: 'https://x/token', clientId: 'id', clientSecret: 'wrong' });
  await assert.rejects(tp.token(), (err: unknown) => {
    assert.ok(err instanceof AuthError);
    assert.equal(err.status, 401);
    assert.match(err.message, /invalid_client/);
    assert.match(err.message, /Bad credentials/);
    assert.equal(err.requestId, 'auth-req-7');
    assert.equal(err.timestamp, '2026-01-01T00:00:00Z');
    return true;
  });
});

test('rejects expiresIn that is not a finite positive number of seconds', async () => {
  // A missing, NaN, zero or negative expiresIn used to be accepted as a number
  // and put the cached expiry at or before now, so every call re-requested a
  // token and the server turned one bad response into a token storm.
  const bodies = [
    '{"accessToken":"token-1","expiresIn":0}',
    '{"accessToken":"token-1","expiresIn":-60}',
    '{"accessToken":"token-1","expiresIn":1e999}', // parses as Infinity
    '{"accessToken":"token-1","expiresIn":"3600"}',
    '{"accessToken":"token-1"}',
  ];
  for (const body of bodies) {
    const tp = new TokenProvider(new ScriptedTransport([{ status: 200, body }]), {
      tokenUrl: 'https://x/token',
      clientId: 'id',
      clientSecret: 'secret',
    });
    await assert.rejects(tp.token(), (err: unknown) => {
      assert.ok(err instanceof AuthError, `expected AuthError for ${body}`);
      assert.match(err.message, /expiresIn/);
      return true;
    });
  }
});

test('a valid expiresIn still caches the token until expiry minus skew', async () => {
  const now = 0;
  const tp = new TokenProvider(
    new ScriptedTransport([ok({ accessToken: 'token-1', expiresIn: 3_600, tokenType: 'Bearer' })]),
    { tokenUrl: 'https://x/token', clientId: 'id', clientSecret: 'secret', now: () => now },
  );
  assert.equal(await tp.token(), 'token-1');
  assert.equal(tp.expiresAt(), 3_600_000);
});

test('invalidate(failedToken) ignores stale tokens so concurrent 401s do not wipe a fresh token', async () => {
  const transport = new ScriptedTransport([
    ok({ accessToken: 'token-1', expiresIn: 3_600, tokenType: 'Bearer' }),
    ok({ accessToken: 'token-2', expiresIn: 3_600, tokenType: 'Bearer' }),
  ]);
  const tp = new TokenProvider(transport, {
    tokenUrl: 'https://x/token',
    clientId: 'id',
    clientSecret: 'secret',
    now: () => 0,
  });
  assert.equal(await tp.token(), 'token-1');
  tp.invalidate('token-1');
  assert.equal(await tp.token(), 'token-2');
  // A second staggered 401 still naming token-1 must not drop token-2.
  tp.invalidate('token-1');
  assert.equal(await tp.token(), 'token-2');
  assert.equal(transport.calls.length, 2);
});
