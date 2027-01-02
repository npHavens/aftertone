import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { proxyLocalApi } from '../lib/server/local-api-proxy.ts';

test('rejects unlisted paths and non-local upstreams without fetching', async () => {
  const neverFetch = (() => {
    throw new Error('must not fetch');
  }) as typeof fetch;

  const request = new Request('http://127.0.0.1:3000/api/session');
  assert.equal((await proxyLocalApi(request, ['admin'], undefined, neverFetch)).status, 404);

  assert.equal(
    (await proxyLocalApi(request, ['session'], 'https://example.com', neverFetch)).status,
    503,
  );
});

test('preserves OAuth redirects and separate cookies without following the redirect', async () => {
  const upstream = (async (_url, init) => {
    assert.equal(init?.redirect, 'manual');
    const h = new Headers({ Location: 'https://accounts.spotify.com/authorize' });
    h.append('set-cookie', 'session=opaque; HttpOnly');
    h.append('set-cookie', 'state=nonce; HttpOnly');

    return new Response(null, { status: 302, headers: h });
  }) as typeof fetch;

  const result = await proxyLocalApi(
    new Request('http://127.0.0.1:3000/api/auth/spotify/login'),
    ['auth', 'spotify', 'login'],
    undefined,
    upstream,
  );

  assert.equal(result.status, 302);
  assert.equal(result.headers.getSetCookie().length, 2);
  assert.equal(result.headers.get('cache-control'), 'no-store');
});

test('forwards multipart bytes, CSRF and session headers but not arbitrary headers', async () => {
  const upstream = (async (_url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('cookie'), 'session=opaque');
    assert.equal(headers.get('x-csrf-token'), 'csrf');
    assert.equal(headers.get('x-arbitrary'), null);
    assert.equal(new TextDecoder().decode(init?.body as Uint8Array), 'image payload');

    return Response.json({ outcome: 'unrecognized' });
  }) as typeof fetch;

  const request = new Request('http://127.0.0.1:3000/api/recognize', {
    method: 'POST',
    body: 'image payload',
    headers: { cookie: 'session=opaque', 'x-csrf-token': 'csrf', 'x-arbitrary': 'drop' },
  });

  assert.equal((await proxyLocalApi(request, ['recognize'], undefined, upstream)).status, 200);
});

test('forwards describe a playlist and song search, and only with their methods', async () => {
  const forwarded: string[] = [];

  const upstream = (async (url, init) => {
    const headers = new Headers(init?.headers);
    forwarded.push(`${init?.method} ${url}`);

    if (init?.method === 'POST') {
      assert.equal(headers.get('x-csrf-token'), 'csrf');
      assert.equal(new TextDecoder().decode(init?.body as Uint8Array), '{"description":"rain"}');
    }

    return Response.json({ songs: [] });
  }) as typeof fetch;

  const describe = new Request('http://127.0.0.1:3000/api/describe', {
    method: 'POST',
    body: '{"description":"rain"}',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf' },
  });

  const search = new Request('http://127.0.0.1:3000/api/tracks/search?q=hey%20jude');
  assert.equal((await proxyLocalApi(describe, ['describe'], undefined, upstream)).status, 200);

  assert.equal(
    (await proxyLocalApi(search, ['tracks', 'search'], undefined, upstream)).status,
    200,
  );

  const wrongMethod = new Request('http://127.0.0.1:3000/api/describe');
  assert.equal((await proxyLocalApi(wrongMethod, ['describe'], undefined, upstream)).status, 404);

  assert.deepEqual(forwarded, [
    'POST http://127.0.0.1:8000/api/describe',
    'GET http://127.0.0.1:8000/api/tracks/search?q=hey%20jude',
  ]);
});

test('reports backend downtime as a retryable setup state', async () => {
  const upstream = (async () => {
    throw new Error('connection refused');
  }) as typeof fetch;

  const result = await proxyLocalApi(
    new Request('http://127.0.0.1:3000/api/session'),
    ['session'],
    undefined,
    upstream,
  );

  assert.equal(result.status, 503);
  assert.equal((await result.json()).code, 'BACKEND_UNAVAILABLE');
});

test('sends Spotify sign-in failures back to the app instead of showing JSON', async () => {
  const backendDown = (async () => {
    throw new Error('connection refused');
  }) as typeof fetch;

  const backendCrashed = (async () =>
    new Response('Internal Server Error', { status: 500 })) as typeof fetch;

  const nullBody = (async () => Response.json(null, { status: 500 })) as typeof fetch;

  const failures: [string[], string | undefined, typeof fetch, string][] = [
    [['auth', 'spotify', 'login'], undefined, backendDown, 'unavailable'],
    [['auth', 'spotify', 'login'], undefined, backendCrashed, 'unavailable'],
    [['auth', 'spotify', 'login'], undefined, nullBody, 'unavailable'],
    [['auth', 'spotify', 'login'], 'https://example.com', backendDown, 'setup'],
    [['auth', 'spotify', 'callback'], undefined, backendDown, 'unavailable'],
  ];

  for (const [path, backendOrigin, upstream, outcome] of failures) {
    const request = new Request(`http://127.0.0.1:3000/api/${path.join('/')}`);
    const result = await proxyLocalApi(request, path, backendOrigin, upstream);
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('location'), `/?connection=${outcome}`);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
});

const cloudRunBackend = 'https://aftertone-backend-abc123-uc.a.run.app';

function onCloudRun(t: TestContext) {
  const previous = process.env.K_SERVICE;
  process.env.K_SERVICE = 'aftertone-gateway';

  t.after(() => {
    if (previous === undefined) delete process.env.K_SERVICE;
    else process.env.K_SERVICE = previous;
  });
}

test('calls a Cloud Run backend with an identity token made for it', async (t) => {
  onCloudRun(t);
  const requested: string[] = [];

  const upstream = (async (url, init) => {
    requested.push(String(url));
    const headers = new Headers(init?.headers);

    if (String(url).startsWith('http://metadata.google.internal/')) {
      assert.equal(headers.get('metadata-flavor'), 'Google');
      assert.equal(headers.get('cookie'), null);

      return new Response('identity-token');
    }

    assert.equal(headers.get('authorization'), 'Bearer identity-token');
    assert.equal(headers.get('cookie'), 'session=opaque');

    return Response.json({ authenticated: false });
  }) as typeof fetch;

  const request = new Request('https://aftertone.example/api/session', {
    headers: { cookie: 'session=opaque', authorization: 'Bearer from-the-browser' },
  });

  const result = await proxyLocalApi(request, ['session'], cloudRunBackend, upstream);
  assert.equal(result.status, 200);

  assert.deepEqual(requested, [
    `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(cloudRunBackend)}`,
    `${cloudRunBackend}/api/session`,
  ]);
});

test('reports the backend unavailable without calling it when no identity token is issued', async (t) => {
  onCloudRun(t);

  const refused = async () => new Response('not found', { status: 404 });

  const unreachable = async () => {
    throw new Error('connection refused');
  };

  for (const metadataServer of [refused, unreachable]) {
    const requested: string[] = [];

    const upstream = (async (url) => {
      requested.push(new URL(String(url)).hostname);

      return metadataServer();
    }) as typeof fetch;

    const session = await proxyLocalApi(
      new Request('https://aftertone.example/api/session'),
      ['session'],
      cloudRunBackend,
      upstream,
    );

    assert.equal(session.status, 503);

    assert.deepEqual(await session.json(), {
      code: 'BACKEND_UNAVAILABLE',
      message: 'Aftertone is not responding. Try again in a moment.',
      retryable: true,
    });

    const signIn = await proxyLocalApi(
      new Request('https://aftertone.example/api/auth/spotify/login'),
      ['auth', 'spotify', 'login'],
      cloudRunBackend,
      upstream,
    );

    assert.equal(signIn.headers.get('location'), '/?connection=unavailable');
    assert.deepEqual(requested, ['metadata.google.internal', 'metadata.google.internal']);
  }
});

test('accepts only HTTPS run.app backends on Cloud Run, and none elsewhere', async (t) => {
  const neverFetch = (() => {
    throw new Error('must not fetch');
  }) as typeof fetch;

  const statusFor = async (origin: string) => {
    const request = new Request('https://aftertone.example/api/session');
    const result = await proxyLocalApi(request, ['session'], origin, neverFetch);

    return (await result.json()).code;
  };

  assert.equal(await statusFor(cloudRunBackend), 'LOCAL_CONFIG_INVALID');
  onCloudRun(t);

  for (const origin of [
    'http://aftertone-backend-abc123-uc.a.run.app',
    'https://example.com',
    'https://run.app.example.com',
    'https://evilrun.app',
    'https://user:pass@aftertone-backend-abc123-uc.a.run.app',
    `${cloudRunBackend}/path`,
    `${cloudRunBackend}:8443`,
  ])
    assert.equal(await statusFor(origin), 'LOCAL_CONFIG_INVALID', origin);
});

test('sends no identity token to a loopback backend, even on Cloud Run', async (t) => {
  onCloudRun(t);

  const upstream = (async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:8000/api/session');
    assert.equal(new Headers(init?.headers).get('authorization'), null);

    return Response.json({});
  }) as typeof fetch;

  const request = new Request('http://127.0.0.1:3000/api/session');

  assert.equal(
    (await proxyLocalApi(request, ['session'], 'http://127.0.0.1:8000', upstream)).status,
    200,
  );
});
