# Aftertone local backend

This is a local FastAPI implementation. Nothing is deployed. Provider and Vertex calls require your own configured credentials; missing setup returns errors, never demo results.

From this directory:

```sh
uv sync --python 3.11
cp .env.example .env
uv run uvicorn --factory app.main:create_app --host 127.0.0.1 --port 8000
```

Keep one worker: SQLite and process-local refresh/recognition locks are intended for local development. The frontend gateway runs at `http://127.0.0.1:3000`; use that hostname consistently. Register the exact Spotify callback shown in `.env.example`.

Set `TOKEN_ENCRYPTION_KEY` to a generated Fernet key before connecting a provider. Anonymous sessions use an ephemeral key if absent and expire on restart. Configured provider credentials are encrypted in SQLite; the cookie holds only a random opaque identifier and SQLite holds its hash. HTTP localhost cookies omit Secure deliberately; HTTPS origins enable it. Never commit `.env`, `.local/`, private keys, or databases.

Apple Music requires developer signing credentials, not just a subscription. `APPLE_PRIVATE_KEY_PATH` points to your local MusicKit P8 signing key. The browser obtains a developer token limited to the app origin and explicitly authorizes MusicKit; it hands the Music User Token to the server through the CSRF-protected endpoint. MusicKit cannot swap a configured token, so the browser token is signed for each request and lasts 30 days (Apple allows up to six months): every newly loaded page configures MusicKit with the full 30 days, and a page left open longer needs a reload. Server-side Apple Music calls use a separate one-hour developer token without an origin claim, reused until five minutes before it expires.

Recognition uses ADC, explicit `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, and an exact `GEMINI_MODEL` (currently `gemini-4-argon` on `global` in `nhs-aftertone`). `GOOGLE_CLOUD_QUOTA_PROJECT` keeps quota and billing on the Aftertone project when the ADC quota project points elsewhere. Set `VERTEX_ACCESS_VERIFIED=true` only after verifying ownership, billing, model access and region. There is no default model or alternate provider. The request leaves sampling to the model, as Gemini 3+ models require. Photos are validated and normalized in memory. Catalog results never enter the model prompt. One Gen AI client is reused for the app's lifetime. If the catalog search or the top album lookup fails after an identification, the identification and any candidates still go to review; only authorization failures are raised. Album track lists include only tracks playable in the user's market or storefront. When Vertex answers 429 or 503 because Gemini's capacity is busy, recognition retries after 1, 2 and 4 seconds, then returns a retryable `recognition_busy` 503 that the user can retry. A retry starts only if it would end within 70 seconds of the request, leaving time for the catalog search inside the frontend proxy's 120-second limit. Every call first checks that the photo is still wanted, and holds a recognition slot only while it runs. Any other Vertex error, a timeout or invalid output fails at once as `recognition_unavailable`. Vertex errors are logged with their code, status and message. On Standard PayGo a 429 means contention for shared capacity, not a project quota, and Google serves traffic within the organization's spend-based usage tier first.

Publishing validates canonical tracks, deduplicates first occurrences, and persists an operation before provider writes. Up to eight track checks run at once, and each one that finishes starts the next; after a failure no new check starts, and once the running checks finish, the failure of the earliest track in the playlist is reported. A failure doesn't cancel the running checks, because one may be saving a refreshed Spotify token. On Spotify, tracks that this session's own album lookups showed as playable in the user's market in the last hour (`VERIFIED_TRACK_LIFETIME`) aren't checked again, because those lookups made the same check. The record is per session, in memory, and never comes from the browser. That keeps a playlist of a few hundred tracks from confirmed albums within Spotify's Development Mode rate limit. Apple Music tracks are always checked. Tracks chosen any other way are still checked, and if a check hits the rate limit, preflight fails with `rate_limited` before any write and the user can publish again. The tradeoff: a track that became unavailable within that hour isn't caught before the playlist is created. Spotify checks use the user's market (`market=from_token`), because Development Mode has no batch track lookup and omits playability without a market. Reusing an idempotency key returns the same operation; a changed payload conflicts. Writes run within the request, and uncertain writes are never replayed automatically. On restart, interrupted operations become `needs_attention`. Check the provider library before starting another publish after uncertainty. This is a conservative local implementation, not a durable distributed worker or automatic reconciliation system.

`GET /api/session` includes a stable, non-secret `sessionScope` for browser recovery storage. It changes when authorization rotates the session or a session expires. An expired session mutation returns `401 unauthenticated`; provider authorization failures return `401 provider_authorization` so the browser can reconnect.

Publish `failed` means no playlist write succeeded or remains uncertain; its `code` and `message` explain the failure. `needs_attention` preserves the known playlist URL and confirmed `addedCount`, which excludes an uncertain batch. Neither status automatically replays writes. Publish records last at least as long as the owner session, so a live session can always re-check its publish; a record that has expired returns `410 operation_expired` and its key stays blocked. An unexpected error during publishing never leaves an operation `processing`: before any write it is `failed`, after that `needs_attention`. Spotify sign-in always returns to the app. When it does not complete, the login adds `?connection=setup`, `expired` or `rate_limited`, and the callback adds `cancelled`, `expired` or `failed`. If the backend can't be reached or fails unexpectedly, the frontend gateway returns to the app with `?connection=unavailable`, or `setup` when its backend origin is invalid. Database initialization and interrupted-operation recovery run at application startup, not module import. uvicorn builds the app with `--factory`, so importing `app.main`, as the tests do, never reads `.env`.

Tooling:

```sh
uv run ruff check .
uv run ruff format --check .
uv run pytest -q
uv run mypy
```

mypy runs in strict mode on `app/`, with no per-module exceptions, so new backend code needs full type annotations.

The lockfile pins resolved dependencies. Tests use mocked provider HTTP responses and temporary databases. Live OAuth, MusicKit authorization, Vertex recognition and real playlist creation need deliberate account acceptance testing. No actual playlists were created during implementation.

Provider references: [Spotify PKCE](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow), [Spotify 2026 routes](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide), [Apple playlist creation](https://developer.apple.com/documentation/applemusicapi/create-a-new-library-playlist), [Google Gen AI SDK](https://googleapis.github.io/python-genai/).
