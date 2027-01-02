// The browser loads these in the whole tab, so a failure must return to the app's connection
// notice instead of replacing the page with a JSON error.
const signInRoute = /^auth\/spotify\/(login|callback)$/;

// Only these routes, and only to the configured backend. This is not an open proxy.
const routes: Record<string, RegExp[]> = {
  GET: [
    /^session$/,
    signInRoute,
    /^auth\/apple\/developer-token$/,
    /^albums\/search$/,
    /^albums\/[A-Za-z0-9_-]+$/,
    /^tracks\/search$/,
    /^playlist-operations\/[A-Za-z0-9_-]+$/,
  ],
  POST: [/^auth\/apple\/session$/, /^recognize$/, /^describe$/, /^playlists$/],
  DELETE: [/^session$/],
};

const maxBodyBytes = 10 * 1024 * 1024 + 64 * 1024;

function error(code: string, message: string, status: number, retryable = false) {
  return Response.json(
    { code, message, retryable },
    {
      status,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

function isLoopback(origin: URL) {
  return (
    origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
  );
}

// Cloud Run sets K_SERVICE. Only there can the gateway get the identity token a private backend
// needs, so a run.app origin is a configuration error anywhere else.
function isCloudRunBackend(origin: URL) {
  return (
    Boolean(process.env.K_SERVICE) &&
    origin.protocol === 'https:' &&
    origin.port === '' &&
    origin.hostname.endsWith('.run.app')
  );
}

// The metadata server signs the token as the gateway's service account and caches it. Never log it.
async function identityToken(audience: string, upstreamFetch: typeof fetch) {
  const url = new URL(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity',
  );

  url.searchParams.set('audience', audience);

  const response = await upstreamFetch(url, {
    headers: { 'Metadata-Flavor': 'Google' },
    cache: 'no-store',
    signal: AbortSignal.timeout(5_000),
  });

  if (!response.ok) throw new Error('The metadata server did not issue an identity token.');

  return response.text();
}

export async function proxyLocalApi(
  request: Request,
  path: string[],
  backendOrigin = process.env.AFTERTONE_BACKEND_ORIGIN ?? 'http://127.0.0.1:8000',
  upstreamFetch: typeof fetch = fetch,
) {
  const route = path.join('/');
  const response = await forward(request, route, backendOrigin, upstreamFetch);

  const signInFailed =
    request.method === 'GET' && signInRoute.test(route) && response.status >= 400;

  if (!signInFailed) return response;
  // The backend returns its own sign-in failures to the app, so these come from the gateway or
  // an unexpected backend error. Only an invalid backend origin can't be fixed by retrying.
  const body = await response.json().catch(() => null);
  const outcome = body?.code === 'LOCAL_CONFIG_INVALID' ? 'setup' : 'unavailable';

  return new Response(null, {
    status: 303,
    headers: { Location: `/?connection=${outcome}`, 'Cache-Control': 'no-store' },
  });
}

async function forward(
  request: Request,
  route: string,
  backendOrigin: string,
  upstreamFetch: typeof fetch,
) {
  if (!routes[request.method]?.some((pattern) => pattern.test(route))) {
    return error('NOT_FOUND', 'This API route is not available.', 404);
  }

  let origin: URL;

  try {
    origin = new URL(backendOrigin);
    if (
      !(isLoopback(origin) || isCloudRunBackend(origin)) ||
      origin.username ||
      origin.password ||
      origin.pathname !== '/' ||
      origin.search ||
      origin.hash
    )
      throw new Error();
  } catch {
    return error(
      'LOCAL_CONFIG_INVALID',
      'Configure a loopback HTTP backend origin, or on Cloud Run an HTTPS run.app origin.',
      503,
    );
  }

  const target = new URL(`/api/${route}`, origin);
  target.search = new URL(request.url).search;
  const headers = new Headers();

  for (const name of [
    'accept',
    'content-type',
    'cookie',
    'origin',
    'x-csrf-token',
    'idempotency-key',
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  let body: Uint8Array | undefined;

  if (request.method === 'POST' && request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;

        if (size > maxBodyBytes) {
          await reader.cancel();

          return error('UPLOAD_TOO_LARGE', 'Choose an image smaller than 10 MB.', 413);
        }

        chunks.push(value);
      }
    } catch {
      return error('REQUEST_INTERRUPTED', 'The upload was interrupted. Try again.', 400, true);
    }

    body = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
  }

  try {
    if (isCloudRunBackend(origin))
      headers.set('Authorization', `Bearer ${await identityToken(origin.origin, upstreamFetch)}`);

    const result = await upstreamFetch(target, {
      method: request.method,
      headers,
      body: body as BodyInit | undefined,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
    });

    const responseHeaders = new Headers({ 'Cache-Control': 'no-store' });

    for (const name of ['content-type', 'location', 'retry-after']) {
      const value = result.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }

    for (const cookie of result.headers.getSetCookie())
      responseHeaders.append('set-cookie', cookie);

    return new Response(result.body, { status: result.status, headers: responseHeaders });
  } catch {
    return error(
      'BACKEND_UNAVAILABLE',
      isLoopback(origin)
        ? 'The local backend is not responding. Start it on port 8000 and try again.'
        : 'Aftertone is not responding. Try again in a moment.',
      503,
      true,
    );
  }
}
