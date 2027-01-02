import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright';

const origin = process.env.AFTERTONE_TEST_ORIGIN ?? 'http://127.0.0.1:3000';
// The page decodes every photo before it uploads, so this has to be a real image.
const photo = noisyPhoto('cover.png', 1, 1);

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
});

function album(service = 'spotify') {
  return {
    id: 'album1',
    service,
    title: 'Test album',
    artist: 'Test artist',
    artworkUrl: null,
    url:
      service === 'spotify'
        ? 'https://open.spotify.com/album/album1'
        : 'https://music.apple.com/us/album/album1',
    tracks: [
      { id: 'track1', title: 'First song', artist: 'Test artist', durationMs: 181000, url: null },
    ],
  };
}

function song(id: string, title: string, artist = 'Test artist') {
  return { id, title, artist, durationMs: 200000, url: null };
}

// Two songs the catalog found and one suggestion it didn't, as /api/describe returns them.
function describedSongs() {
  return {
    songs: [
      {
        proposal: { artist: 'Test artist', title: 'Morning song' },
        status: 'found',
        track: song('song1', 'Morning song'),
      },
      {
        proposal: { artist: 'Test artist', title: 'Evening song' },
        status: 'found',
        track: song('song2', 'Evening song'),
      },
    ],
    missed: [
      {
        proposal: { artist: 'Lost artist', title: 'Missing song' },
        status: 'not_found',
        track: null,
      },
    ],
    rateLimited: false,
    retryAfter: null,
  };
}

// Stands in for Apple's MusicKit script, so tests never load it from Apple's CDN.
const musicKitStub = `
window.MusicKit = {
  configure: async (config) => { window.musicKitConfig = config; },
  getInstance: () => ({
    authorize: async () => 'test-music-user-token',
    unauthorize: async () => {
      if (window.failMusicKitSignOut) throw new Error('MusicKit sign-out failed');
    },
  }),
};`;

const developerTokenConfig = {
  developerToken: 'test-developer-token',
  app: { name: 'Aftertone', build: '1' },
};

async function newTestContext(): Promise<BrowserContext> {
  const context = await browser.newContext();

  await context.route('https://js-cdn.music.apple.com/**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: musicKitStub }),
  );

  return context;
}

function sessionJson(service: string | null) {
  return {
    authenticated: !!service,
    service,
    sessionScope: 'test-session',
    csrfToken: 'test-csrf',
    capabilities: { spotify: true, appleMusic: true, gemini: true, recognition: true },
    setupRequired: [],
  };
}

async function fixturePage(
  overrides: (route: Route, path: string) => Promise<boolean>,
  service = 'spotify',
) {
  const context = await newTestContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  // All API traffic is intercepted. These tests cannot write to a user's music account.
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (await overrides(route, path)) return;

    if (path === '/api/session') {
      await route.fulfill({ json: sessionJson(service) });
    } else if (path === '/api/auth/apple/developer-token') {
      await route.fulfill({ json: developerTokenConfig });
    } else if (path === '/api/recognize') {
      await route.fulfill({
        json: {
          outcome: 'needs_review',
          selected: album(service),
          candidates: [album(service)],
          evidence: 'Review this match.',
        },
      });
    } else if (path === '/api/albums/search') {
      await route.fulfill({ json: { albums: [album(service)] } });
    } else if (path === '/api/albums/album1') {
      await route.fulfill({ json: album(service) });
    } else if (path === '/api/describe') {
      await route.fulfill({ json: describedSongs() });
    } else if (path === '/api/tracks/search') {
      await route.fulfill({ json: { tracks: [song('found1', 'Found song', 'Lost artist')] } });
    } else {
      await route.fulfill({
        status: 500,
        json: { code: 'unexpected_test_request', message: path },
      });
    }
  });

  await page.goto(origin);

  await page
    .getByText(`You're connected to ${service === 'spotify' ? 'Spotify' : 'Apple Music'}.`, {
      exact: false,
    })
    .waitFor();

  return { page, context };
}

async function confirmPhoto(page: Page) {
  await page.locator('input[type=file]').setInputFiles(photo);
  await page.getByRole('button', { name: 'Confirm album', exact: true }).click();
}

async function describe(page: Page, description = 'Songs for a rainy Sunday morning') {
  await page.getByRole('tab', { name: 'Describe' }).click();
  await page.getByLabel('Describe your playlist').fill(description);
  await page.getByRole('button', { name: 'Suggest songs' }).click();
}

// Opens the collapsed list of suggestions the catalog missed.
async function showMissed(page: Page) {
  await page.locator('.missed-songs summary').click();
}

function completedPublish(addedCount: number) {
  return { id: 'op1', status: 'completed', addedCount, playlistUrl: null };
}

test('failed recognition retries the same photo and displays reviewable tracks', async () => {
  let scans = 0;

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/recognize') return false;
    scans += 1;
    if (scans > 1) return false;

    await route.fulfill({
      status: 502,
      json: { code: 'recognition_unavailable', message: 'Recognition temporarily unavailable.' },
    });

    return true;
  });

  try {
    await page.locator('input[type=file]').setInputFiles(photo);
    await page.getByRole('button', { name: 'Retry recognition' }).click();
    await page.getByRole('button', { name: 'Confirm album', exact: true }).click();
    await page.getByText('View tracks', { exact: true }).click();
    await page.getByText('First song', { exact: true }).waitFor();
    assert.equal(scans, 2);
    assert.equal(await page.locator('.album-review').count(), 1);
  } finally {
    await context.close();
  }
});

test('correction searches while typing and Escape restores focus', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await confirmPhoto(page);
    await page.getByRole('button', { name: 'Find another match' }).click();
    await page.getByLabel('Artist or album title').fill('Test artist');

    await page
      .getByRole('button', { name: 'Choose Test album by Test artist', exact: true })
      .waitFor();

    await page.getByLabel('Artist or album title').press('Escape');
    await page.getByRole('button', { name: 'Close search' }).waitFor({ state: 'hidden' });

    assert.equal(
      await page
        .getByRole('button', { name: 'Find another match' })
        .evaluate((el) => el === document.activeElement),
      true,
    );
  } finally {
    await context.close();
  }
});

for (const service of ['spotify', 'apple-music']) {
  test(`${service}: confirmed album publishes canonical IDs and opens the correct service`, async () => {
    let publishes = 0;

    const { page, context } = await fixturePage(async (route, path) => {
      if (path !== '/api/playlists') return false;
      publishes += 1;
      assert.deepEqual(route.request().postDataJSON().trackIds, ['track1']);
      assert.equal(route.request().headers()['x-csrf-token'], 'test-csrf');
      assert.ok(route.request().headers()['idempotency-key']);

      await route.fulfill({
        json: {
          id: 'op1',
          status: 'completed',
          addedCount: 1,
          playlistUrl:
            service === 'spotify'
              ? 'https://open.spotify.com/playlist/p1'
              : 'https://music.apple.com/us/playlist/p1',
        },
      });

      return true;
    }, service);

    try {
      await confirmPhoto(page);
      await page.getByRole('button', { name: 'Make my playlist' }).click();
      await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();

      await page
        .getByRole('link', {
          name: `Open in ${service === 'spotify' ? 'Spotify' : 'Apple Music'}`,
          exact: false,
        })
        .waitFor();

      assert.equal(publishes, 1);
    } finally {
      await context.close();
    }
  });
}

test('a lost publish response survives reload and reuses the exact request key', async () => {
  const requests: { key: string; body: string }[] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists') return false;

    requests.push({
      key: route.request().headers()['idempotency-key'],
      body: route.request().postData() || '',
    });

    if (requests.length === 1) await route.abort('connectionfailed');
    else await route.fulfill({ json: { id: 'recovered-op', status: 'completed', addedCount: 1 } });

    return true;
  });

  try {
    await confirmPhoto(page);
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('button', { name: 'Check same request' }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: 'Check same request' }).click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    const stored = await page.evaluate(() => JSON.stringify(sessionStorage));
    assert.ok(!stored.includes('test-csrf'));
    assert.ok(!stored.includes('cover.png'));
  } finally {
    await context.close();
  }
});

test('a definitive validation rejection keeps the draft editable', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists') return false;

    await route.fulfill({
      status: 422,
      json: { code: 'invalid_request', message: 'Choose a shorter playlist name.' },
    });

    return true;
  });

  try {
    await confirmPhoto(page);
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByText('Your draft is ready to edit.', { exact: false }).waitFor();
    await page.getByLabel('Playlist name').fill('Fixed playlist');
    assert.equal(await page.getByRole('button', { name: 'Make my playlist' }).isEnabled(), true);
    assert.equal(await page.locator('.album-review').count(), 1);
  } finally {
    await context.close();
  }
});

test('track exclusions affect publishing and choosing another match resets them', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await confirmPhoto(page);
    await page.getByText('View tracks', { exact: true }).click();
    await page.getByRole('checkbox', { name: 'Include First song' }).uncheck();
    assert.equal(await page.getByRole('button', { name: 'Make my playlist' }).isDisabled(), true);
    await page.getByText('0 of 1 tracks selected', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Find another match' }).click();
    await page.getByLabel('Artist or album title').fill('Test artist');
    await page.getByRole('button', { name: 'Choose Test album by Test artist' }).click();
    await page.getByRole('button', { name: 'Close search' }).waitFor({ state: 'hidden' });

    assert.equal(
      await page.getByRole('checkbox', { name: 'Include First song' }).isChecked(),
      true,
    );

    assert.equal(await page.getByRole('button', { name: 'Make my playlist' }).isEnabled(), true);
  } finally {
    await context.close();
  }
});

test('processing polls the existing operation without another playlist submission', async () => {
  let publishes = 0;
  let checks = 0;

  const { page, context } = await fixturePage(async (route, path) => {
    if (path === '/api/playlists') {
      publishes += 1;
      await route.fulfill({ json: { id: 'pending-op', status: 'processing', addedCount: 0 } });

      return true;
    }

    if (path === '/api/playlist-operations/pending-op') {
      checks += 1;
      await route.fulfill({ json: { id: 'pending-op', status: 'completed', addedCount: 1 } });

      return true;
    }

    return false;
  });

  try {
    await confirmPhoto(page);
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.equal(publishes, 1);
    assert.equal(checks, 1);
  } finally {
    await context.close();
  }
});

test('a definite operation failure allows editing without discarding the draft', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists') return false;
    await route.fulfill({ json: { id: 'failed-op', status: 'failed', addedCount: 0 } });

    return true;
  });

  try {
    await confirmPhoto(page);
    await page.getByLabel('Playlist name').fill('Evening favorites');
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('button', { name: 'Edit this mix' }).click();
    assert.equal(await page.getByLabel('Playlist name').inputValue(), 'Evening favorites');
    assert.equal(await page.locator('.album-review').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Make my playlist' }).isEnabled(), true);
  } finally {
    await context.close();
  }
});

test('mobile track selection submits only included tracks without horizontal overflow', async () => {
  let selected: string[] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path === '/api/recognize') {
      const match = album();

      match.tracks.push({
        id: 'track2',
        title: 'Second song',
        artist: 'Test artist',
        durationMs: 200000,
        url: null,
      });

      await route.fulfill({
        json: { outcome: 'needs_review', selected: match, candidates: [match] },
      });

      return true;
    }

    if (path === '/api/playlists') {
      selected = route.request().postDataJSON().trackIds;
      await route.fulfill({ json: { id: 'selected-op', status: 'completed', addedCount: 1 } });

      return true;
    }

    return false;
  });

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await confirmPhoto(page);
    await page.getByText('View tracks', { exact: true }).click();
    await page.getByRole('checkbox', { name: 'Include Second song' }).uncheck();
    await page.getByText('1 of 2 tracks selected', { exact: false }).waitFor();

    const checkboxSize = await page
      .getByRole('checkbox', { name: 'Include Second song' })
      .boundingBox();

    assert.ok(checkboxSize && checkboxSize.width <= 24 && checkboxSize.height <= 24);

    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );

    await page.screenshot({
      path: 'test-results/aftertone-track-selection-mobile.png',
      fullPage: true,
    });

    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.deepEqual(selected, ['track1']);
  } finally {
    await context.close();
  }
});

type SignInState = { service: string | null };

// The session can change mid-test, so connection flows start signed out (or as a given service).
async function connectionPage(
  handle: (route: Route, path: string, state: SignInState) => Promise<boolean>,
  initialService: string | null = null,
) {
  const context = await newTestContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const state: SignInState = { service: initialService };

  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (await handle(route, path, state)) return;

    if (path === '/api/session') {
      await route.fulfill({ json: sessionJson(state.service) });
    } else if (path === '/api/auth/apple/developer-token') {
      await route.fulfill({ json: developerTokenConfig });
    } else {
      await route.fulfill({
        status: 500,
        json: { code: 'unexpected_test_request', message: path },
      });
    }
  });

  await page.goto(origin);
  await waitForSessionLoaded(page);

  return { page, context };
}

// The Connect buttons stay disabled until the page's session request settles.
async function waitForSessionLoaded(page: Page) {
  await page.getByRole('status').filter({ hasText: 'Checking your connection' }).waitFor({
    state: 'hidden',
  });
}

function spotifyReturn(outcome: string) {
  return async (route: Route, path: string, state: SignInState) => {
    if (path !== '/api/auth/spotify/login') return false;
    if (outcome === 'connected=spotify') state.service = 'spotify';
    await route.fulfill({ status: 302, headers: { location: `${origin}/?${outcome}` } });

    return true;
  };
}

test('spotify: connecting from a signed-out session returns to the connected app', async () => {
  const { page, context } = await connectionPage(spotifyReturn('connected=spotify'));

  try {
    await page.getByRole('button', { name: 'Connect Spotify' }).click();
    await page.getByText("You're connected to Spotify.", { exact: false }).waitFor();
    assert.match(page.url(), /connected=spotify/);
  } finally {
    await context.close();
  }
});

test('a cancelled Spotify connection explains what happened once', async () => {
  const { page, context } = await connectionPage(spotifyReturn('connection=cancelled'));

  try {
    await page.getByRole('button', { name: 'Connect Spotify' }).click();
    const notice = page.getByRole('alert').filter({ hasText: 'Connection was cancelled.' });
    await notice.waitFor();
    await waitForSessionLoaded(page);
    await page.getByRole('button', { name: 'Connect Spotify', disabled: false }).waitFor();
    await page.waitForFunction(() => !new URLSearchParams(location.search).has('connection'));
    assert.equal(await notice.count(), 1);
    await page.reload();
    await waitForSessionLoaded(page);
    assert.equal(await notice.count(), 0);
  } finally {
    await context.close();
  }
});

test('every connection outcome the backend or gateway sends has a notice', async () => {
  const notices = {
    cancelled: 'Connection was cancelled.',
    expired: 'That connection attempt expired.',
    failed: 'The music service did not complete the connection.',
    unavailable: 'Aftertone could not connect your music service right now.',
    rate_limited: 'Too many connection attempts.',
    setup: 'Aftertone is not set up to connect this music service.',
  };

  const { page, context } = await connectionPage(async () => false);

  try {
    for (const [outcome, text] of Object.entries(notices)) {
      await page.goto(`${origin}/?connection=${outcome}`);
      await page.getByRole('alert').filter({ hasText: text }).waitFor();
    }
  } finally {
    await context.close();
  }
});

test('a connection notice clears once another service connects', async () => {
  const cancelSpotify = spotifyReturn('connection=cancelled');

  const { page, context } = await connectionPage(async (route, path, state) => {
    if (await cancelSpotify(route, path, state)) return true;
    if (path !== '/api/auth/apple/session') return false;
    state.service = 'apple-music';
    await route.fulfill({ json: { authenticated: true, service: 'apple-music' } });

    return true;
  });

  try {
    await page.getByRole('button', { name: 'Connect Spotify' }).click();
    const notice = page.getByRole('alert').filter({ hasText: 'Connection was cancelled.' });
    await notice.waitFor();
    await waitForSessionLoaded(page);
    await page.getByRole('button', { name: 'Connect Apple Music' }).click();
    await page.getByText("You're connected to Apple Music.", { exact: false }).waitFor();
    await notice.waitFor({ state: 'hidden' });
  } finally {
    await context.close();
  }
});

// A 204 keeps the browser on this page, as if it had left for Spotify's sign-in. The test then
// returns with Back, optionally after signing in there.
function backFromSpotify(signedIn: boolean) {
  return async (route: Route, path: string, state: SignInState) => {
    if (path !== '/api/auth/spotify/login') return false;
    if (signedIn) state.service = 'spotify';
    await route.fulfill({ status: 204 });

    return true;
  };
}

// Playwright's Chromium never restores pages from that cache, so send the event it would fire.
async function restoreFromBackForwardCache(page: Page) {
  await page.getByRole('button', { name: 'Connect Spotify', disabled: true }).waitFor();

  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
}

test('a page restored from the back/forward cache re-enables the Connect buttons', async () => {
  const { page, context } = await connectionPage(backFromSpotify(false));

  try {
    await page.getByRole('button', { name: 'Connect Spotify' }).click();
    await restoreFromBackForwardCache(page);
    await page.getByRole('button', { name: 'Connect Spotify', disabled: false }).waitFor();
  } finally {
    await context.close();
  }
});

test('a page restored from the back/forward cache shows a sign-in finished meanwhile', async () => {
  const { page, context } = await connectionPage(backFromSpotify(true));

  try {
    await page.getByRole('button', { name: 'Connect Spotify' }).click();
    await restoreFromBackForwardCache(page);
    await page.getByText("You're connected to Spotify.", { exact: false }).waitFor();
  } finally {
    await context.close();
  }
});

test('apple-music: connecting hands the MusicKit token to the server', async () => {
  let grant: unknown = null;
  let csrfHeader: string | undefined;

  const { page, context } = await connectionPage(async (route, path, state) => {
    if (path !== '/api/auth/apple/session') return false;
    grant = route.request().postDataJSON();
    csrfHeader = route.request().headers()['x-csrf-token'];
    state.service = 'apple-music';
    await route.fulfill({ json: { authenticated: true, service: 'apple-music' } });

    return true;
  });

  try {
    await page.getByRole('button', { name: 'Connect Apple Music' }).click();
    await page.getByText("You're connected to Apple Music.", { exact: false }).waitFor();
    assert.deepEqual(grant, { musicUserToken: 'test-music-user-token' });
    assert.equal(csrfHeader, 'test-csrf');

    const configured = await page.evaluate(
      () => (window as unknown as { musicKitConfig: unknown }).musicKitConfig,
    );

    assert.deepEqual(configured, developerTokenConfig);
  } finally {
    await context.close();
  }
});

test('apple-music: disconnecting still signs out when MusicKit sign-out fails', async () => {
  const { page, context } = await connectionPage(async (route, path, state) => {
    if (path !== '/api/session' || route.request().method() !== 'DELETE') return false;
    state.service = null;
    await route.fulfill({ json: { disconnected: true } });

    return true;
  }, 'apple-music');

  try {
    await page.getByText("You're connected to Apple Music.", { exact: false }).waitFor();
    await page.waitForFunction(() => 'musicKitConfig' in window);

    await page.evaluate(() => {
      (window as unknown as { failMusicKitSignOut: boolean }).failMusicKitSignOut = true;
    });

    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Connect Apple Music' }).waitFor();
    await page.getByText('Apple Music did not finish signing out', { exact: false }).waitFor();
  } finally {
    await context.close();
  }
});

test('alternatives from the photo are offered when the top match did not load', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/recognize') return false;

    await route.fulfill({
      json: {
        outcome: 'needs_review',
        selected: null,
        candidates: [album()],
        evidence: 'Test artist — Test album',
      },
    });

    return true;
  });

  try {
    await page.locator('input[type=file]').setInputFiles(photo);
    await page.getByRole('button', { name: 'Choose a match' }).click();
    await page.getByText('1 possible match from your photo.', { exact: false }).waitFor();

    await page
      .getByRole('button', { name: 'Choose Test album by Test artist', exact: true })
      .click();

    await page.getByText('View tracks', { exact: true }).waitFor();
  } finally {
    await context.close();
  }
});

test('a publish the server can no longer report can be acknowledged', async () => {
  let attempts = 0;

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists') return false;
    attempts += 1;
    if (attempts === 1) await route.abort('connectionfailed');
    else
      await route.fulfill({
        status: 410,
        json: { code: 'operation_expired', message: 'This publish record expired.' },
      });

    return true;
  });

  try {
    await confirmPhoto(page);
    await page.getByLabel('Playlist name').fill('Unconfirmed playlist');
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('button', { name: 'Check same request' }).click();
    await page.getByText('This publish can no longer be checked.', { exact: false }).waitFor();
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'I’ve checked — start a new mix' }).click();
    await page.getByRole('button', { name: 'Choose photos' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Choose photos' }).isEnabled(), true);
    assert.equal(await page.getByLabel('Playlist name').inputValue(), 'My rediscovered favorites');
    assert.equal(attempts, 2);
  } finally {
    await context.close();
  }
});

test('disconnecting after the session expired returns to signed out', async () => {
  const { page, context } = await connectionPage(async (route, path, state) => {
    if (path !== '/api/session' || route.request().method() !== 'DELETE') return false;
    state.service = null;

    await route.fulfill({
      status: 401,
      json: {
        code: 'unauthenticated',
        message: 'Your session expired. Reconnect your music service.',
      },
    });

    return true;
  }, 'spotify');

  try {
    await page.getByText("You're connected to Spotify.", { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
  } finally {
    await context.close();
  }
});

// Signed in to Spotify with two described songs. The publish gets `published`, and Disconnect
// signs out, unless `handle` answers the request first.
async function describedPublishPage(
  published: unknown,
  handle: (route: Route, path: string, state: SignInState) => Promise<boolean> = async () => false,
) {
  return connectionPage(async (route, path, state) => {
    if (await handle(route, path, state)) return true;

    if (path === '/api/describe') {
      await route.fulfill({ json: describedSongs() });
    } else if (path === '/api/playlists') {
      await route.fulfill({ json: published });
    } else if (path === '/api/session' && route.request().method() === 'DELETE') {
      state.service = null;
      await route.fulfill({ json: { disconnected: true } });
    } else {
      return false;
    }

    return true;
  }, 'spotify');
}

// The publish the page keeps in session storage so it can be checked after a reload.
function storedPublish(page: Page) {
  return page.evaluate(() => sessionStorage.getItem('aftertone.pending-publish.v1'));
}

// Answers the next confirm and returns its question.
function answerConfirm(page: Page, accept: boolean) {
  return new Promise<string>((resolve) => {
    page.once('dialog', (dialog) => {
      resolve(dialog.message());
      void (accept ? dialog.accept() : dialog.dismiss());
    });
  });
}

test('disconnecting after a completed publish clears it the way Start a new mix does', async () => {
  const { page, context } = await describedPublishPage(completedPublish(2));

  try {
    await describe(page);
    await page.getByText('Morning song').waitFor();
    await page.getByLabel('Playlist name').fill('Road trip');
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    const question = answerConfirm(page, true);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    assert.equal(await question, 'Disconnect and clear your albums and songs?');
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
    assert.equal(await storedPublish(page), null);
    // The next mix doesn't go out under the finished playlist's name.
    assert.equal(await page.getByLabel('Playlist name').inputValue(), 'My rediscovered favorites');
  } finally {
    await context.close();
  }
});

test('disconnecting after a failed publish clears it and keeps the name', async () => {
  const { page, context } = await describedPublishPage({
    id: 'failed-op',
    status: 'failed',
    addedCount: 0,
  });

  try {
    await describe(page);
    await page.getByText('Morning song').waitFor();
    await page.getByLabel('Playlist name').fill('Evening favorites');
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Your playlist wasn’t created.' }).waitFor();
    const question = answerConfirm(page, true);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    assert.match(await question, /Your playlist name will be kept\.$/);
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
    assert.equal(await storedPublish(page), null);
    assert.equal(await page.getByLabel('Playlist name').inputValue(), 'Evening favorites');
  } finally {
    await context.close();
  }
});

test('a publish that needs attention can be disconnected once the user has checked', async () => {
  const { page, context } = await describedPublishPage(
    { id: 'gone-op', status: 'processing', addedCount: 0 },
    async (route, path) => {
      if (path !== '/api/playlist-operations/gone-op') return false;

      await route.fulfill({
        status: 404,
        json: { code: 'not_found', message: 'Publish operation not found.' },
      });

      return true;
    },
  );

  try {
    await describe(page);
    await page.getByText('Morning song').waitFor();
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    const result = page.getByText('This publish can no longer be checked.', { exact: false });
    await result.waitFor();

    // Declining the acknowledgment keeps the result and the session.
    let question = answerConfirm(page, false);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    assert.match(await question, /^I have checked my music service/);
    assert.equal(await result.isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Connect Spotify' }).count(), 0);
    assert.notEqual(await storedPublish(page), null);

    question = answerConfirm(page, true);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await question;
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
    assert.equal(await storedPublish(page), null);
    assert.equal(await page.getByLabel('Playlist name').inputValue(), 'My rediscovered favorites');
  } finally {
    await context.close();
  }
});

test('nothing can be published while the session is being deleted', async () => {
  const held: Route[] = [];

  const { page, context } = await describedPublishPage(completedPublish(2), async (route, path) => {
    if (path !== '/api/session' || route.request().method() !== 'DELETE') return false;
    held.push(route);

    return true;
  });

  try {
    await describe(page);
    await page.getByText('Morning song').waitFor();
    const publish = page.getByRole('button', { name: 'Make my playlist' });
    assert.equal(await publish.isEnabled(), true);
    void answerConfirm(page, true);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await until(() => held.length === 1);
    assert.equal(await publish.isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Disconnect' }).isDisabled(), true);
  } finally {
    await context.close();
  }
});

test('a publish that is still processing keeps Disconnect disabled', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists' && path !== '/api/playlist-operations/pending-op') return false;
    await route.fulfill({ json: { id: 'pending-op', status: 'processing', addedCount: 0 } });

    return true;
  });

  try {
    await confirmPhoto(page);
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Your mix is on its way.' }).waitFor();
    // Disconnecting now would lose the way to check this publish.
    assert.equal(await page.getByRole('button', { name: 'Disconnect' }).isDisabled(), true);
  } finally {
    await context.close();
  }
});

test('an older session check never replaces a newer one', async () => {
  const held: Route[] = [];
  let checks = 0;

  const { page, context } = await connectionPage(async (route, path, state) => {
    if (path !== '/api/session') return false;

    if (route.request().method() === 'DELETE') {
      state.service = null;
      await route.fulfill({ json: { disconnected: true } });

      return true;
    }

    checks += 1;

    if (checks === 2) {
      await route.fulfill({
        status: 503,
        json: { code: 'unavailable', message: 'The connection check failed.' },
      });

      return true;
    }

    if (checks === 3) {
      held.push(route);

      return true;
    }

    return false;
  }, 'spotify');

  try {
    // A failed check after disconnecting keeps the signed-in page and offers a retry, so retrying
    // and then disconnecting again runs two checks at once.
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Retry connection check' }).click();
    await until(() => held.length === 1);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
    await release(held, sessionJson('spotify'));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.equal(await page.getByText("You're connected to Spotify.", { exact: false }).count(), 0);
  } finally {
    await context.close();
  }
});

test('a known operation the server no longer has can be acknowledged', async () => {
  let publishes = 0;

  const { page, context } = await fixturePage(async (route, path) => {
    if (path === '/api/playlists') {
      publishes += 1;
      await route.fulfill({ json: { id: 'gone-op', status: 'processing', addedCount: 0 } });

      return true;
    }

    if (path === '/api/playlist-operations/gone-op') {
      await route.fulfill({
        status: 404,
        json: { code: 'not_found', message: 'Publish operation not found.' },
      });

      return true;
    }

    return false;
  });

  try {
    await confirmPhoto(page);
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByText('This publish can no longer be checked.', { exact: false }).waitFor();
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'I’ve checked — start a new mix' }).click();
    await page.getByRole('button', { name: 'Choose photos' }).waitFor();
    assert.equal(publishes, 1);
  } finally {
    await context.close();
  }
});

// Responses held until the test releases them, to simulate slow requests.
async function release(held: Route[], result: unknown) {
  for (const route of held.splice(0)) {
    // A request the page already aborted can't be fulfilled; that is the point of the test.
    await route.fulfill({ json: result }).catch(() => {});
  }
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  assert.ok(condition());
}

function recognized(match = album()) {
  return { outcome: 'needs_review', selected: match, candidates: [match], evidence: 'Match' };
}

test('a late recognition result never restores a removed photo, and queued photos continue', async () => {
  const held: Route[] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/recognize') return false;
    held.push(route);

    return true;
  });

  try {
    const photos = ['one.png', 'two.png', 'three.png'].map((name) => ({ ...photo, name }));
    await page.locator('input[type=file]').setInputFiles(photos);
    await until(() => held.length === 2);
    await page.locator('.album-review').first().getByRole('button', { name: 'Remove' }).click();
    await until(() => held.length === 3);
    await release(held, recognized());
    await page.getByText('Your review needed').nth(1).waitFor();
    assert.equal(await page.locator('.album-review').count(), 2);
  } finally {
    await context.close();
  }
});

test('a late recognition result never replaces a match chosen by hand', async () => {
  const held: Route[] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/recognize') return false;
    held.push(route);

    return true;
  });

  try {
    await page.locator('input[type=file]').setInputFiles(photo);
    await until(() => held.length === 1);
    await page.getByRole('button', { name: 'Choose a match' }).click();
    await page.getByLabel('Artist or album title').fill('Test artist');

    await page
      .getByRole('button', { name: 'Choose Test album by Test artist', exact: true })
      .click();

    await page.getByText('Added to your mix').waitFor();
    await release(held, recognized({ ...album(), id: 'album2', title: 'Wrong album' }));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.equal(await page.getByText('Wrong album').count(), 0);
    assert.equal(await page.getByText('Added to your mix').count(), 1);
  } finally {
    await context.close();
  }
});

test('a late recognition result never returns after disconnecting', async () => {
  const held: Route[] = [];

  const { page, context } = await connectionPage(async (route, path, state) => {
    if (path === '/api/recognize') {
      held.push(route);

      return true;
    }

    if (path !== '/api/session' || route.request().method() !== 'DELETE') return false;
    state.service = null;
    await route.fulfill({ json: { disconnected: true } });

    return true;
  }, 'spotify');

  try {
    await page.getByText("You're connected to Spotify.", { exact: false }).waitFor();
    await page.locator('input[type=file]').setInputFiles(photo);
    await until(() => held.length === 1);
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
    await release(held, recognized());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.equal(await page.locator('.album-review').count(), 0);
  } finally {
    await context.close();
  }
});

function pngChunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));

  return Buffer.concat([length, body, checksum]);
}

// Random pixels don't compress, so the PNG stays about as large as a phone photo saved as PNG.
function noisyPhoto(name: string, width: number, height: number) {
  const rowLength = 1 + width * 3;
  const rows = randomBytes(rowLength * height);
  // Each row starts with its filter type; 0 stores the pixels as they are.
  for (let offset = 0; offset < rows.length; offset += rowLength) rows[offset] = 0;

  return pngPhoto(name, width, height, 2, rows); // 8-bit RGB
}

// Every byte is zero: filter type 0, then pixels with no colour and no opacity.
function transparentPhoto(name: string, width: number, height: number) {
  const rows = Buffer.alloc((1 + width * 4) * height);

  return pngPhoto(name, width, height, 6, rows); // 8-bit RGBA
}

function pngPhoto(name: string, width: number, height: number, colorType: number, rows: Buffer) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, colorType, 0, 0, 0], 8); // 8 bits per channel, no interlacing
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  return {
    name,
    mimeType: 'image/png',
    buffer: Buffer.concat([
      signature,
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(rows, { level: 1 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  };
}

type Upload = { type: string; size: number; width: number; height: number; corner: number[] };

// Records each photo the page uploads, measured upright as the backend reads it.
async function recordUploads(page: Page) {
  await page.evaluate(() => {
    const recorded: Upload[] = [];
    (window as unknown as { uploads: Upload[] }).uploads = recorded;
    const send = window.fetch;

    window.fetch = async (input, init) => {
      const photo = init?.body instanceof FormData ? init.body.get('file') : null;

      if (photo instanceof Blob) {
        const upload: Upload = {
          type: photo.type,
          size: photo.size,
          width: 0,
          height: 0,
          corner: [],
        };

        try {
          const bitmap = await createImageBitmap(photo, { imageOrientation: 'from-image' });
          upload.width = bitmap.width;
          upload.height = bitmap.height;
          // The top-left pixel's red, green, blue and alpha.
          const canvas = new OffscreenCanvas(1, 1);
          const context = canvas.getContext('2d');
          context?.drawImage(bitmap, 0, 0);
          upload.corner = Array.from(context?.getImageData(0, 0, 1, 1).data ?? []);
          bitmap.close();
        } catch {
          // An unreadable upload is still recorded, with no size.
        }

        recorded.push(upload);
      }

      return send(input, init);
    };
  });
}

function uploads(page: Page) {
  return page.evaluate(() => (window as unknown as { uploads: Upload[] }).uploads);
}

test('a photo over the upload limit is shrunk to the size Gemini sees before it uploads', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await recordUploads(page);
    const large = noisyPhoto('large.png', 3000, 1600);
    assert.ok(large.buffer.length > 10 * 1024 * 1024);
    await page.locator('input[type=file]').setInputFiles(large);
    await page.getByText('Your review needed').waitFor();
    const [upload] = await uploads(page);
    assert.equal(upload.type, 'image/jpeg');
    assert.equal(upload.width, 2048);
    // 1600 × 2048 / 3000 is 1092.3, so either rounding keeps the shape.
    assert.ok(Math.abs(upload.height - 1092) <= 1, `height ${upload.height}`);
    assert.ok(upload.size < 10 * 1024 * 1024, `${upload.size} bytes`);
  } finally {
    await context.close();
  }
});

test('a small photo uploads upright at its own size', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await recordUploads(page);

    // A 40 × 20 JPEG whose EXIF orientation turns it a quarter turn, made with Pillow.
    const rotated = {
      name: 'rotated.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from(
        '/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAAUACgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACiiiiiiiiiiiiiiv//Z',
        'base64',
      ),
    };

    await page.locator('input[type=file]').setInputFiles(rotated);
    await page.getByText('Your review needed').waitFor();
    const [upload] = await uploads(page);
    assert.equal(upload.type, 'image/jpeg');
    assert.deepEqual([upload.width, upload.height], [20, 40]);
  } finally {
    await context.close();
  }
});

test('a photo the browser cannot read shows an error and never uploads', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await recordUploads(page);

    const broken = {
      name: 'broken.png',
      mimeType: 'image/png',
      buffer: Buffer.from('not a photo'),
    };

    await page.locator('input[type=file]').setInputFiles(broken);
    await page.getByText('This file is not a supported, readable image.').waitFor();
    assert.deepEqual(await uploads(page), []);
  } finally {
    await context.close();
  }
});

test('a photo the browser cannot encode shows an error, never uploads, and retries', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await recordUploads(page);

    await page.evaluate(() => {
      const encode = OffscreenCanvas.prototype.convertToBlob;

      (window as unknown as { restoreEncoder: () => void }).restoreEncoder = () => {
        OffscreenCanvas.prototype.convertToBlob = encode;
      };

      OffscreenCanvas.prototype.convertToBlob = () =>
        Promise.reject(new DOMException('Encoding failed.', 'EncodingError'));
    });

    await page.locator('input[type=file]').setInputFiles(photo);
    await page.getByText("This photo couldn't be prepared for upload. Please try again.").waitFor();
    assert.deepEqual(await uploads(page), []);

    await page.evaluate(() =>
      (window as unknown as { restoreEncoder: () => void }).restoreEncoder(),
    );

    await page.getByRole('button', { name: 'Retry recognition' }).click();
    await page.getByText('Your review needed').waitFor();

    assert.deepEqual(
      (await uploads(page)).map((upload) => upload.type),
      ['image/jpeg'],
    );
  } finally {
    await context.close();
  }
});

test('a long, thin photo keeps at least one pixel on its short side', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await recordUploads(page);
    await page.locator('input[type=file]').setInputFiles(noisyPhoto('thin.png', 1, 5000));
    await page.getByText('Your review needed').waitFor();
    const [upload] = await uploads(page);
    assert.deepEqual([upload.width, upload.height], [1, 2048]);
  } finally {
    await context.close();
  }
});

test('a transparent photo uploads on white, not black', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await recordUploads(page);
    await page.locator('input[type=file]').setInputFiles(transparentPhoto('clear.png', 8, 8));
    await page.getByText('Your review needed').waitFor();
    const [upload] = await uploads(page);
    const [red, green, blue] = upload.corner;
    assert.ok(Math.min(red, green, blue) >= 250, `corner ${upload.corner}`);
  } finally {
    await context.close();
  }
});

test('removing a photo while it is being shrunk lets the next photo start', async () => {
  let recognitions = 0;

  const { page, context } = await fixturePage(async (_route, path) => {
    if (path === '/api/recognize') recognitions += 1;

    return false;
  });

  try {
    // Holds every decode until the test releases them, so photos stay mid-shrink, and counts
    // how many decoded bitmaps the page frees.
    await page.evaluate(() => {
      const state = { held: [] as (() => void)[], closed: 0 };
      (window as unknown as { decodes: typeof state }).decodes = state;
      const decode = window.createImageBitmap.bind(window);

      window.createImageBitmap = ((source: ImageBitmapSource, options?: ImageBitmapOptions) =>
        new Promise<ImageBitmap>((resolve, reject) => {
          state.held.push(() => decode(source, options).then(resolve, reject));
        })) as typeof createImageBitmap;

      const close = ImageBitmap.prototype.close;

      ImageBitmap.prototype.close = function () {
        state.closed += 1;
        close.call(this);
      };
    });

    const photos = ['one.png', 'two.png', 'three.png'].map((name) => ({ ...photo, name }));
    await page.locator('input[type=file]').setInputFiles(photos);

    const decodes = (count: number) =>
      page.waitForFunction(
        (count) =>
          (window as unknown as { decodes: { held: unknown[] } }).decodes.held.length === count,
        count,
      );

    await decodes(2);
    await page.locator('.album-review').first().getByRole('button', { name: 'Remove' }).click();
    // The third photo takes the removed one's place before that decode finishes.
    await decodes(3);

    await page.evaluate(() =>
      (window as unknown as { decodes: { held: (() => void)[] } }).decodes.held.forEach((release) =>
        release(),
      ),
    );

    await page.getByText('Your review needed').nth(1).waitFor();

    // The removed photo's late bitmap is freed too.
    await page.waitForFunction(
      () => (window as unknown as { decodes: { closed: number } }).decodes.closed === 3,
    );

    assert.equal(await page.locator('.album-review').count(), 2);
    assert.equal(recognitions, 2);
  } finally {
    await context.close();
  }
});

for (const service of ['spotify', 'apple-music']) {
  test(`${service}: described songs publish right away, with missed suggestions set aside`, async () => {
    const descriptions: unknown[] = [];
    const publishes: string[][] = [];

    const { page, context } = await fixturePage(async (route, path) => {
      if (path === '/api/describe') {
        descriptions.push(route.request().postDataJSON());
        assert.equal(route.request().headers()['x-csrf-token'], 'test-csrf');

        return false;
      }

      if (path !== '/api/playlists') return false;
      publishes.push(route.request().postDataJSON().trackIds);
      await route.fulfill({ json: completedPublish(1) });

      return true;
    }, service);

    try {
      await page.getByRole('tab', { name: 'Describe' }).click();
      await page.getByRole('radio', { name: '25' }).check();
      await describe(page);
      const label = service === 'spotify' ? 'Spotify' : 'Apple Music';

      assert.deepEqual(descriptions, [
        { description: 'Songs for a rainy Sunday morning', size: 25 },
      ]);

      const note = page.getByText('Found 2 of the 25 songs you asked for.');
      await note.waitFor();

      assert.equal(
        await note.textContent(),
        `Found 2 of the 25 songs you asked for. Some of Gemini’s suggestions weren’t on ${label}.`,
      );

      // The missed suggestion waits, collapsed, outside the playlist.
      const missed = page.locator('.missed-songs');
      await missed.getByText(`1 suggestion wasn’t on ${label}`).waitFor();
      assert.equal(await missed.getByText(`Not found on ${label}`).isVisible(), false);
      await showMissed(page);
      await missed.getByText(`Not found on ${label}`).waitFor();
      const publish = page.getByRole('button', { name: 'Make my playlist' });
      assert.equal(await publish.isEnabled(), true);
      await page.getByRole('button', { name: 'Remove Evening song' }).click();
      // The note reports what the description found, not what the user kept.
      assert.match((await note.textContent()) ?? '', /^Found 2 of the 25 songs/);
      await publish.click();
      await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
      assert.deepEqual(publishes, [['song1']]);
    } finally {
      await context.close();
    }
  });
}

test('a missed suggestion can be found by search and joins the end of the playlist', async () => {
  const searches: (string | null)[] = [];
  const publishes: string[][] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path === '/api/tracks/search') {
      searches.push(new URL(route.request().url()).searchParams.get('q'));

      return false;
    }

    if (path !== '/api/playlists') return false;
    publishes.push(route.request().postDataJSON().trackIds);
    await route.fulfill({ json: completedPublish(3) });

    return true;
  });

  try {
    await describe(page);
    await showMissed(page);
    await page.getByRole('button', { name: 'Search for Missing song' }).click();
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('button', { name: 'Choose Found song by Lost artist' }).click();
    // With nothing left missed, the collapsed list goes away.
    await page.locator('.missed-songs').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.song-review').nth(2).getByText('Found song').count(), 1);

    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Find another match for Found song',
    );

    // Leaving the tab and coming back remounts the list; the added song doesn't take focus again.
    const describeTab = page.getByRole('tab', { name: 'Describe' });
    await describeTab.focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    await page.getByText('Found song').waitFor();
    assert.equal(await describeTab.evaluate((tab) => tab === document.activeElement), true);

    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.deepEqual(searches, ['Lost artist Missing song']);
    assert.deepEqual(publishes, [['song1', 'song2', 'found1']]);
  } finally {
    await context.close();
  }
});

test('a song whose track is already in the playlist is replaced or removed first', async () => {
  const publishes: string[][] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path === '/api/tracks/search') {
      await route.fulfill({ json: { tracks: [song('song1', 'Morning song')] } });

      return true;
    }

    if (path !== '/api/playlists') return false;
    publishes.push(route.request().postDataJSON().trackIds);
    await route.fulfill({ json: completedPublish(2) });

    return true;
  });

  try {
    await describe(page);
    await showMissed(page);
    await page.getByRole('button', { name: 'Search for Missing song' }).click();
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('button', { name: 'Choose Morning song by Test artist' }).click();
    // The repeat is the added last row, not the first song that already had this track.
    const repeat = page.locator('.song-review').nth(2);
    await repeat.getByText('Already in this playlist').waitFor();
    await page.getByText('Search for or remove the marked song.').waitFor();
    const publish = page.getByRole('button', { name: 'Make my playlist' });
    assert.equal(await publish.isDisabled(), true);
    await repeat.getByRole('button', { name: 'Remove Morning song' }).click();
    await publish.click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.deepEqual(publishes, [['song1', 'song2']]);
  } finally {
    await context.close();
  }
});

test('a suggestion the catalog could not check says so and can be searched for', async () => {
  const publishes: string[][] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path === '/api/describe') {
      await route.fulfill({
        json: {
          songs: [
            {
              proposal: { artist: 'Test artist', title: 'Morning song' },
              status: 'found',
              track: song('song1', 'Morning song'),
            },
          ],
          missed: [
            {
              proposal: { artist: 'Lost artist', title: 'Unchecked song' },
              status: 'lookup_failed',
              track: null,
            },
          ],
          rateLimited: false,
          retryAfter: null,
        },
      });

      return true;
    }

    if (path !== '/api/playlists') return false;
    publishes.push(route.request().postDataJSON().trackIds);
    await route.fulfill({ json: completedPublish(2) });

    return true;
  });

  try {
    await describe(page);
    await page.getByText('1 suggestion wasn’t found on Spotify or couldn’t be checked').waitFor();

    await page
      .getByText(
        'Found 1 of the 15 songs you asked for. Some couldn’t be checked on Spotify right now.',
      )
      .waitFor();

    await showMissed(page);
    await page.getByText('Couldn’t check Spotify right now').waitFor();
    assert.equal(await page.getByText('Not found on Spotify').count(), 0);
    const publish = page.getByRole('button', { name: 'Make my playlist' });
    assert.equal(await publish.isEnabled(), true);
    await page.getByRole('button', { name: 'Search for Unchecked song' }).click();
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('button', { name: 'Choose Found song by Lost artist' }).click();
    await publish.click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.deepEqual(publishes, [['song1', 'found1']]);
  } finally {
    await context.close();
  }
});

test('a rate limit that stopped the lookups says how long the service asked to wait', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/describe') return false;

    const unchecked = {
      proposal: { artist: 'Lost artist', title: 'Unchecked song' },
      status: 'lookup_failed',
      track: null,
    };

    await route.fulfill({
      json: { ...describedSongs(), missed: [unchecked], rateLimited: true, retryAfter: 15005 },
    });

    return true;
  });

  try {
    await describe(page);

    // Exact, so the note about songs that couldn't be checked is replaced, not added to.
    await page
      .getByText(
        'Found 2 of the 15 songs you asked for. Spotify asked Aftertone to slow down, so the ' +
          'rest couldn’t be checked. Try again in about 4 hours.',
        { exact: true },
      )
      .waitFor();

    await showMissed(page);
    await page.getByText('Couldn’t check Spotify right now').waitFor();
  } finally {
    await context.close();
  }
});

test('a rate limit that said no wait asks to try again in a little while', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/describe') return false;

    await route.fulfill({ json: { ...describedSongs(), rateLimited: true, retryAfter: null } });

    return true;
  });

  try {
    await describe(page);

    await page
      .getByText(
        'Found 2 of the 15 songs you asked for. Some of Gemini’s suggestions weren’t on ' +
          'Spotify. Spotify asked Aftertone to slow down, so the rest couldn’t be checked. Try ' +
          'again in a little while.',
        { exact: true },
      )
      .waitFor();
  } finally {
    await context.close();
  }
});

test('a description whose suggestions all missed is still a review to finish', async () => {
  const { page, context } = await connectionPage(async (route, path) => {
    if (path !== '/api/describe') return false;
    await route.fulfill({ json: { ...describedSongs(), songs: [] } });

    return true;
  }, 'spotify');

  try {
    await describe(page);
    await page.getByText('Found 0 of the 15 songs you asked for.').waitFor();
    const steps = page.getByRole('navigation', { name: 'Playlist creation steps' });
    assert.equal(await steps.locator('.step.active').textContent(), '03Review matches');
    // Disconnecting would clear the missed suggestions, so it asks first.
    page.once('dialog', (dialog) => void dialog.dismiss());
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.locator('.missed-songs summary').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Connect Spotify' }).count(), 0);
  } finally {
    await context.close();
  }
});

test('disconnecting clears described songs, and a late description never returns', async () => {
  const held: Route[] = [];
  let describes = 0;

  const { page, context } = await connectionPage(async (route, path, state) => {
    if (path === '/api/describe') {
      describes += 1;
      // The first description answers; the second is held until after disconnecting.
      if (describes === 1) await route.fulfill({ json: describedSongs() });
      else held.push(route);

      return true;
    }

    if (path !== '/api/session' || route.request().method() !== 'DELETE') return false;
    state.service = null;
    await route.fulfill({ json: { disconnected: true } });

    return true;
  }, 'spotify');

  try {
    await describe(page);
    await page.getByText('Morning song').waitFor();
    await page.getByRole('button', { name: 'Suggest new songs' }).click();
    await until(() => held.length === 1);
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: 'Connect Spotify' }).waitFor();
    assert.equal(await page.locator('.song-review').count(), 0);
    await release(held, describedSongs());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.equal(await page.locator('.song-review').count(), 0);
  } finally {
    await context.close();
  }
});

test('a busy model keeps the description so it can be tried again', async () => {
  let describes = 0;

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/describe') return false;
    describes += 1;
    if (describes > 1) return false;

    await route.fulfill({
      status: 503,
      json: {
        code: 'description_busy',
        message: 'Gemini is busy right now. Try again in a moment.',
        retryable: true,
      },
    });

    return true;
  });

  try {
    await describe(page);
    await page.getByRole('alert').filter({ hasText: 'Gemini is busy right now.' }).waitFor();
    assert.equal(await page.locator('.song-review').count(), 0);
    await page.getByRole('button', { name: 'Suggest songs' }).click();
    await page.getByText('Morning song').waitFor();
    assert.equal(describes, 2);
    assert.equal(await page.getByRole('alert').filter({ hasText: 'Gemini is busy' }).count(), 0);
  } finally {
    await context.close();
  }
});

test('a cancelled description never shows its songs late', async () => {
  const held: Route[] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/describe') return false;
    held.push(route);

    return true;
  });

  try {
    await describe(page);
    await until(() => held.length === 1);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await release(held, describedSongs());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.equal(await page.locator('.song-review').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Suggest songs' }).isEnabled(), true);
  } finally {
    await context.close();
  }
});

test('the playlist comes from the selected tab, and arrow keys switch tabs', async () => {
  const publishes: string[][] = [];

  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists') return false;
    publishes.push(route.request().postDataJSON().trackIds);
    await route.fulfill({ json: completedPublish(2) });

    return true;
  });

  try {
    await confirmPhoto(page);
    await page.getByRole('tab', { name: 'Photos' }).focus();
    await page.keyboard.press('ArrowRight');
    const describeTab = page.getByRole('tab', { name: 'Describe' });
    assert.equal(await describeTab.getAttribute('aria-selected'), 'true');
    assert.equal(await describeTab.evaluate((tab) => tab === document.activeElement), true);
    // The confirmed album stays under Photos but isn't part of a described playlist.
    await page.getByLabel('Describe your playlist').fill('Songs for a rainy Sunday morning');
    await page.getByRole('button', { name: 'Suggest songs' }).click();
    await page.getByText('Morning song').waitFor();
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('heading', { name: 'Back in rotation.' }).waitFor();
    assert.deepEqual(publishes, [['song1', 'song2']]);
  } finally {
    await context.close();
  }
});

test('starting a new mix after a publish clears the description, songs and name', async () => {
  const { page, context } = await fixturePage(async (route, path) => {
    if (path !== '/api/playlists') return false;
    await route.fulfill({ json: completedPublish(2) });

    return true;
  });

  try {
    await page.getByRole('tab', { name: 'Describe' }).click();
    await page.getByRole('radio', { name: '50' }).check();
    await describe(page);
    await page.getByText('Morning song').waitFor();
    await page.getByLabel('Playlist name').fill('Rainy Sunday');
    await page.getByRole('button', { name: 'Make my playlist' }).click();
    await page.getByRole('button', { name: 'Start a new mix' }).click();
    assert.equal(await page.getByLabel('Playlist name').inputValue(), 'My rediscovered favorites');
    await page.getByText('Morning song').waitFor({ state: 'detached' });
    assert.equal(await page.getByLabel('Describe your playlist').isEnabled(), true);
    assert.equal(await page.getByLabel('Describe your playlist').inputValue(), '');
    assert.equal(await page.getByRole('radio', { name: '15' }).isChecked(), true);
  } finally {
    await context.close();
  }
});

const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/';

// Liner notes as /api/song-meaning returns them, with the Listen link given.
function linerNotes(listen: unknown = { status: 'found', track: spotifySong('moon1') }) {
  return {
    song: { title: 'Harvest Moon', artist: 'Neil Young' },
    summary: 'Sources agree it celebrates a long marriage.',
    findings: [
      { kind: 'artist', text: 'Young said it is a love song for his wife.', sources: [1] },
      {
        kind: 'annotation',
        text: 'Annotators read the moon as love that lasted.',
        sources: [2, 1],
      },
      { kind: 'other', text: 'A critic called it a slow dance.', sources: [3] },
    ],
    sources: [
      {
        id: 1,
        title: 'Neil Young on Harvest Moon',
        domain: 'rollingstone.com',
        url: redirect + '1',
      },
      { id: 2, title: 'genius.com', domain: 'genius.com', url: redirect + '2' },
      { id: 3, title: 'Harvest Moon review', domain: 'pitchfork.com', url: redirect + '3' },
    ],
    unsourced: 1,
    overflow: 0,
    searchSuggestions: null,
    listen,
  };
}

// Stands in for Google's Search Suggestions HTML, with a script the sandbox must not run.
const suggestionsHtml =
  '<a class="chip" href="https://www.google.com/search?q=harvest+moon">harvest moon</a>' +
  '<script>document.body.append("script ran")</script>';

function spotifySong(id: string) {
  return { ...song(id, 'Harvest Moon', 'Neil Young'), url: `https://open.spotify.com/track/${id}` };
}

const notFoundNotes = {
  song: null,
  summary: null,
  findings: [],
  sources: [],
  unsourced: 0,
  overflow: 0,
  searchSuggestions: null,
  listen: null,
};

async function linerNotesPage(
  answer: (route: Route) => Promise<void>,
  service: string | null = 'spotify',
  answerSession: (route: Route) => Promise<void> = (route) =>
    route.fulfill({ json: sessionJson(service) }),
) {
  const context = await newTestContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  // All API traffic is intercepted, so these tests never reach Gemini or a music service.
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === '/api/session') {
      await answerSession(route);
    } else if (path === '/api/song-meaning') {
      await answer(route);
    } else {
      await route.fulfill({
        status: 500,
        json: { code: 'unexpected_test_request', message: path },
      });
    }
  });

  await page.goto(`${origin}/liner-notes`);

  return { page, context };
}

async function findLinerNotes(page: Page, title = 'Harvest Moon', artist = 'Neil Young') {
  await page.getByLabel('Song title').fill(title);
  await page.getByLabel('Artist').fill(artist);
  await page.getByRole('button', { name: 'Find liner notes' }).click();
}

test('liner notes group sourced findings and link every point and the song', async () => {
  const requests: { body: unknown; csrf: string | null }[] = [];

  const { page, context } = await linerNotesPage(async (route) => {
    requests.push({
      body: route.request().postDataJSON(),
      csrf: await route.request().headerValue('x-csrf-token'),
    });

    await route.fulfill({ json: linerNotes() });
  });

  try {
    assert.equal(
      await page
        .getByRole('link', { name: 'Liner notes', exact: true })
        .getAttribute('aria-current'),
      'page',
    );

    await findLinerNotes(page, ' Harvest Moon ', 'Neil Young');
    await page.getByRole('status').filter({ hasText: '3 points from 3 sources.' }).waitFor();

    assert.deepEqual(requests, [
      { body: { title: 'Harvest Moon', artist: 'Neil Young' }, csrf: 'test-csrf' },
    ]);

    const result = page.getByRole('article', { name: /Harvest Moon/ });
    await result.getByText('Sources agree it celebrates a long marriage.').waitFor();
    await result.getByText("This summary is Gemini's reading of the sources below.").waitFor();

    for (const heading of ["In the artist's words", 'Lyric sites', 'Elsewhere', 'Sources']) {
      await result.getByRole('heading', { name: heading, level: 3, exact: true }).waitFor();
    }

    const lyricSites = page.locator('.finding-group', {
      has: page.getByRole('heading', { name: 'Lyric sites' }),
    });

    const marks = lyricSites.getByRole('link');
    assert.deepEqual(await marks.allTextContents(), ['2', '1']);
    assert.equal(await marks.first().getAttribute('href'), redirect + '2');

    assert.equal(
      await marks.first().getAttribute('aria-label'),
      'Source 2: genius.com (opens in a new tab)',
    );

    const source = page.getByRole('link', { name: 'Harvest Moon review', exact: true });
    assert.equal(await source.getAttribute('href'), redirect + '3');
    assert.equal(await source.getAttribute('target'), '_blank');
    assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
    await page.locator('.source-list').getByText('pitchfork.com').waitFor();
    await result.getByText('1 point left out because no source backed it.').waitFor();

    const listen = page.getByRole('link', { name: 'Listen on Spotify' });
    assert.equal(await listen.getAttribute('href'), 'https://open.spotify.com/track/moon1');
  } finally {
    await context.close();
  }
});

test('liner notes say when Gemini could not find the song', async () => {
  const { page, context } = await linerNotesPage((route) => route.fulfill({ json: notFoundNotes }));

  try {
    await findLinerNotes(page, 'Not a real song', '');

    await page
      .getByRole('status')
      .filter({ hasText: "Couldn't find that song. Check the spelling, or add the artist." })
      .waitFor();

    assert.equal(await page.getByRole('article').count(), 0);
  } finally {
    await context.close();
  }
});

test('a failed liner notes search shows why and can be tried again', async () => {
  let attempts = 0;

  const { page, context } = await linerNotesPage(async (route) => {
    attempts += 1;

    if (attempts === 1) {
      await route.fulfill({
        status: 503,
        json: {
          code: 'meaning_busy',
          message: 'Gemini is busy right now. Try again in a moment.',
          retryable: true,
        },
      });

      return;
    }

    await route.fulfill({ json: linerNotes() });
  });

  try {
    await findLinerNotes(page);

    await page
      .getByRole('status')
      .filter({ hasText: 'Gemini is busy right now. Try again in a moment.' })
      .waitFor();

    await page.getByRole('button', { name: 'Find liner notes' }).click();
    await page.getByRole('heading', { name: 'What the sources say' }).waitFor();
    assert.equal(attempts, 2);
  } finally {
    await context.close();
  }
});

test('liner notes ask a signed-out user to connect first', async () => {
  let requests = 0;

  const { page, context } = await linerNotesPage(async (route) => {
    requests += 1;
    await route.fulfill({ json: notFoundNotes });
  }, null);

  try {
    await page.getByText('Connect Spotify or Apple Music first.', { exact: false }).waitFor();

    assert.equal(
      await page.getByRole('link', { name: 'Connect on the Playlists page' }).getAttribute('href'),
      '/',
    );

    assert.equal(await page.getByLabel('Song title').count(), 0);
    assert.equal(requests, 0);
  } finally {
    await context.close();
  }
});

test('liner notes show a failed connection check with a retry, not the connect step', async () => {
  let checks = 0;

  const { page, context } = await linerNotesPage(
    (route) => route.fulfill({ json: linerNotes() }),
    'spotify',
    async (route) => {
      checks += 1;

      if (checks === 1) {
        await route.fulfill({
          status: 503,
          json: { code: 'backend_unavailable', message: 'The local backend is not running.' },
        });

        return;
      }

      await route.fulfill({ json: sessionJson('spotify') });
    },
  );

  try {
    const alert = page.getByRole('alert');
    await alert.getByText('The local backend is not running.').waitFor();
    assert.equal(await page.getByText('Connect Spotify or Apple Music first.').count(), 0);
    await alert.getByRole('button', { name: 'Retry connection check' }).click();
    await page.getByLabel('Song title').waitFor();
    assert.equal(await page.getByText('The local backend is not running.').count(), 0);
    assert.equal(checks, 2);
  } finally {
    await context.close();
  }
});

test('liner notes show Google Search Suggestions in a frame that cannot run scripts', async () => {
  const { page, context } = await linerNotesPage((route) =>
    route.fulfill({ json: { ...linerNotes(), searchSuggestions: suggestionsHtml } }),
  );

  try {
    await findLinerNotes(page);
    const frame = page.getByTitle('Google Search Suggestions');
    await frame.waitFor();

    assert.equal(
      await frame.getAttribute('sandbox'),
      'allow-popups allow-popups-to-escape-sandbox',
    );

    assert.equal(await frame.getAttribute('srcdoc'), '<base target="_blank">' + suggestionsHtml);

    const suggestions = page.frameLocator('iframe[title="Google Search Suggestions"]');
    await suggestions.getByRole('link', { name: 'harvest moon' }).waitFor();
    assert.equal(await suggestions.getByText('script ran').count(), 0);
  } finally {
    await context.close();
  }
});

test('liner notes without a sourced finding say so once and count what was left out', async () => {
  const { page, context } = await linerNotesPage((route) =>
    route.fulfill({
      json: { ...linerNotes(), summary: null, findings: [], sources: [], unsourced: 2 },
    }),
  );

  try {
    await findLinerNotes(page);
    await page.getByRole('article', { name: /Harvest Moon/ }).waitFor();
    assert.equal(await page.getByText("Couldn't find a source that explains").count(), 1);
    await page.getByText('2 points left out because no source backed them.').waitFor();
  } finally {
    await context.close();
  }
});

test('liner notes count the sourced points left out past the limit', async () => {
  const { page, context } = await linerNotesPage((route) =>
    route.fulfill({ json: { ...linerNotes(), overflow: 2 } }),
  );

  try {
    await findLinerNotes(page);
    await page.getByText('2 more sourced points left out to keep the notes short.').waitFor();
  } finally {
    await context.close();
  }
});

test('the Listen link says when the service lacks the song or could not check it', async () => {
  const answers = [
    linerNotes({ status: 'not_found', track: null }),
    linerNotes({ status: 'unchecked', track: null }),
    linerNotes({ status: 'no_artist', track: null }),
  ];

  const { page, context } = await linerNotesPage(
    (route) => route.fulfill({ json: answers.shift() }),
    'apple-music',
  );

  try {
    await findLinerNotes(page);
    await page.getByText('Not on Apple Music.').waitFor();
    assert.equal(await page.getByRole('link', { name: /Listen on/ }).count(), 0);
    await page.getByRole('button', { name: 'Find liner notes' }).click();
    await page.getByText("Couldn't check Apple Music for this song.").waitFor();
    await page.getByRole('button', { name: 'Find liner notes' }).click();
    await page.getByText('Add the artist to find it on Apple Music.').waitFor();
  } finally {
    await context.close();
  }
});

for (const service of ['spotify', null]) {
  test(`the header fits a narrow phone ${service ? 'connected' : 'signed out'}`, async () => {
    const { page, context } = await linerNotesPage(async () => {}, service);

    try {
      await page.getByRole('link', { name: 'Liner notes', exact: true }).waitFor();

      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 700 });

        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          true,
          `the Liner notes page scrolls sideways at ${width}px`,
        );
      }
    } finally {
      await context.close();
    }
  });
}

test('the header links the playlist builder and liner notes', async () => {
  const { page, context } = await fixturePage(async () => false);

  try {
    await page.getByRole('link', { name: 'Liner notes' }).click();
    await page.getByRole('heading', { name: 'Liner notes', level: 1 }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/liner-notes');
    await page.getByRole('link', { name: 'Playlists' }).click();
    await page.getByText("You're connected to Spotify.", { exact: false }).waitFor();
  } finally {
    await context.close();
  }
});
