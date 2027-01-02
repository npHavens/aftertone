'use client';
import Script from 'next/script';
import Link from 'next/link';
import { Hero } from '@/components/layout/Hero';
import { ConnectionReturnNotice } from '@/components/auth/ConnectionReturnNotice';
import { ReviewAlbum } from '@/components/album/ReviewAlbum';
import { DescribeForm } from '@/components/describe/DescribeForm';
import { ReviewSong } from '@/components/describe/ReviewSong';
import {
  SourceTabs,
  sourcePanelId,
  sourceTabId,
  type PlaylistSource,
} from '@/components/playlist/SourceTabs';
import { useEffect, useRef, useState } from 'react';
import { useSession } from '@/hooks/useSession';
import { useScanner } from '@/hooks/useScanner';
import { useDescribedSongs } from '@/hooks/useDescribedSongs';
import { api, ApiError, errorMessage } from '@/lib/api';
import { describedTrackIds, repeatedSongIds, selectedTrackIds } from '@/lib/playlist-selection';
import { formatWait } from '@/lib/utils';
import { usePublishOperation } from '@/hooks/usePublishOperation';
import type { DraftSong, PlaylistOperation } from '@/types';
import type { DescribeSummary } from '@/hooks/useDescribedSongs';
import { PublishResult } from '@/components/playlist/PublishResult';

type MusicKitInstance = { authorize: () => Promise<string>; unauthorize: () => Promise<void> };
declare global {
  interface Window {
    MusicKit?: {
      configure: (config: {
        developerToken: string;
        app: { name: string; build: string };
      }) => Promise<MusicKitInstance>;
      getInstance: () => MusicKitInstance;
    };
  }
}

// Start a new mix resets the name to this, so a finished playlist's name isn't reused by accident.
const defaultPlaylistName = 'My rediscovered favorites';

// What Disconnect asks before it clears anything, or null when there's nothing to lose.
function disconnectQuestion(
  status: PlaylistOperation['status'] | undefined,
  hasDraft: boolean,
): string | null {
  // Like "I've checked — start a new mix": a playlist may exist, and nothing is retried.
  if (status === 'needs_attention')
    return 'I have checked my music service and understand a playlist may already exist. Disconnect and clear this result? This will not retry or remove any saved music.';
  // A published mix is cleared the way Start a new mix clears it, name included.
  if (status === 'completed') return 'Disconnect and clear your albums and songs?';
  if (hasDraft)
    return 'Disconnect and clear your albums and songs? Your playlist name will be kept.';

  return null;
}

function describedHelp(
  describing: boolean,
  songCount: number,
  missedCount: number,
  toFix: number,
): string {
  if (describing) return 'Picking songs for your description…';
  if (!songCount && missedCount)
    return 'Search for a missed suggestion, or describe it differently.';
  if (!songCount) return 'Describe what you want to hear to get song suggestions.';
  if (toFix === 1) return 'Search for or remove the marked song.';
  if (toFix) return `Search for or remove the ${toFix} marked songs.`;

  return 'Your songs, in this order. Ready when you are.';
}

// The music service turned the lookups away for sending too many, and may have said for how long.
function rateLimitNote(retryAfter: number | null, service: string): string {
  const wait = retryAfter === null ? 'a little while' : formatWait(retryAfter);

  return `${service} asked Aftertone to slow down, so the rest couldn’t be checked. Try again in ${wait}.`;
}

// Why a description came back with fewer songs than asked for, from what its lookups found.
function shortListNote(summary: DescribeSummary | null, service: string): string | null {
  if (!summary || summary.found >= summary.size) return null;
  const reasons: string[] = [];
  if (summary.notFound) reasons.push(`Some of Gemini’s suggestions weren’t on ${service}.`);
  if (summary.rateLimited) reasons.push(rateLimitNote(summary.retryAfter, service));
  else if (summary.unchecked) reasons.push(`Some couldn’t be checked on ${service} right now.`);
  // With nothing missed, every suggestion was found: Gemini just suggested fewer.
  if (!reasons.length) reasons.push('Gemini suggested fewer songs than that.');

  return [`Found ${summary.found} of the ${summary.size} songs you asked for.`, ...reasons].join(
    ' ',
  );
}

function missedSummary(missed: DraftSong[], service: string): string {
  const count =
    missed.length === 1 ? '1 suggestion wasn’t' : `${missed.length} suggestions weren’t`;

  const unchecked = missed.some((song) => song.status === 'lookup_failed');

  return unchecked
    ? `${count} found on ${service} or couldn’t be checked`
    : `${count} on ${service}`;
}

export default function Home() {
  const { session, refresh, error: sessionError, loading } = useSession();

  const sessionIdentity = session?.authenticated
    ? JSON.stringify([session.service, session.sessionScope])
    : null;

  const scanner = useScanner(
    session?.csrfToken,
    !!session?.authenticated && !!session.capabilities.recognition,
    sessionIdentity,
  );

  const describer = useDescribedSongs(session?.csrfToken, sessionIdentity);
  // The missed suggestion the user last added to the playlist, whose new row takes focus.
  const [addedSongId, setAddedSongId] = useState<string | null>(null);
  const [source, setSource] = useState<PlaylistSource>('photos');
  // A new key empties the description box once its mix is published and the user starts anew.
  const [describeFormKey, setDescribeFormKey] = useState(0);
  const fromDescription = source === 'describe';

  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [kitLoaded, setKitLoaded] = useState(false);
  const [kitReady, setKitReady] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [name, setName] = useState(defaultPlaylistName);
  const publisher = usePublishOperation(session);
  const { operation, busy: publishing, locked } = publisher;
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const albums = scanner.items
    .filter((item) => item.status === 'confirmed' && item.album)
    .map((item) => item.album!);

  // The playlist comes from whichever tab is selected.
  const trackIds = fromDescription
    ? describedTrackIds(describer.songs)
    : selectedTrackIds(scanner.items);

  // Songs without a track, or whose track an earlier song has, can't go into the playlist.
  const repeated = repeatedSongIds(describer.songs);
  const toFix = describer.songs.filter((song) => !song.track).length + repeated.size;

  const frozenDraft = publisher.pending
    ? (JSON.parse(publisher.pending.body) as { name: string; trackIds: string[] })
    : null;

  // Every album, and every song in the playlist, must be resolved or removed first. A
  // description whose suggestions all missed still needs a song found.
  const unresolved = fromDescription
    ? describer.describing || toFix > 0 || !describer.songs.length
    : scanner.items.some((item) => item.status !== 'confirmed');

  // Missed suggestions alone still make a review to finish.
  const hasDescribed = !!describer.songs.length || !!describer.missed.length;
  const hasDraft = fromDescription ? hasDescribed : !!scanner.items.length;
  const mixReady = fromDescription ? !!trackIds.length : !!albums.length;
  const service = session?.service === 'apple-music' ? 'Apple Music' : 'Spotify';

  useEffect(() => {
    if (!kitLoaded || !session?.capabilities.appleMusic) return;
    let cancelled = false;

    // Mirrors MusicKitConfig in backend/app/main.py.
    void api<{ developerToken: string; app: { name: string; build: string } }>(
      '/auth/apple/developer-token',
    )
      .then(async (config) => {
        await window.MusicKit?.configure(config);
        if (!cancelled) setKitReady(true);
      })
      .catch((error) => {
        if (!cancelled) setNotice(errorMessage(error));
      });

    return () => {
      cancelled = true;
    };
  }, [kitLoaded, session?.capabilities.appleMusic]);

  useEffect(() => {
    // Back from Spotify's sign-in page can restore this page from the back/forward cache with
    // the Connect buttons still disabled and the session from before any sign-in there.
    function resetRestoredPage(event: PageTransitionEvent) {
      if (!event.persisted) return;
      setConnecting(false);
      void refresh();
    }

    window.addEventListener('pageshow', resetRestoredPage);

    return () => window.removeEventListener('pageshow', resetRestoredPage);
  }, [refresh]);

  async function connectApple() {
    if (!window.MusicKit || !kitReady || connecting) return;
    setConnecting(true);
    setNotice('');

    try {
      const tokenPromise = window.MusicKit.getInstance().authorize();
      const musicUserToken = await tokenPromise;

      await api(
        '/auth/apple/session',
        { method: 'POST', body: JSON.stringify({ musicUserToken }) },
        session?.csrfToken,
      );

      await refresh();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setConnecting(false);
    }
  }

  // Clears the published tab's draft and the name, once its publish result is cleared.
  function resetPublishedMix() {
    // Only the published draft is cleared: the other tab's draft wasn't published.
    if (fromDescription) {
      describer.reset();
      setDescribeFormKey((key) => key + 1);
    } else {
      scanner.reset();
    }

    setName(defaultPlaylistName);
  }

  async function disconnect() {
    const status = operation?.status;
    const question = disconnectQuestion(status, !!scanner.items.length || hasDescribed);
    if (question && !window.confirm(question)) return;
    // Nothing may start a publish while the session is being deleted.
    setDisconnecting(true);

    try {
      await signOut(status);
    } finally {
      setDisconnecting(false);
    }
  }

  async function signOut(status: PlaylistOperation['status'] | undefined) {
    try {
      await api('/session', { method: 'DELETE' }, session?.csrfToken);
    } catch (error) {
      // An expired session is already disconnected on the server, so carry on to sign out locally.
      const alreadySignedOut = error instanceof ApiError && error.status === 401;

      if (!alreadySignedOut) {
        setNotice(errorMessage(error));

        return;
      }
    }

    // A publish result belongs to the session that's now gone. A completed or acknowledged one
    // starts a new mix, as Start a new mix would; a failed one keeps its name, as Edit this mix
    // would.
    if (publisher.clear(status === 'needs_attention') && status !== 'failed') resetPublishedMix();
    scanner.reset();
    describer.reset();

    // The server session is already gone, so refresh even if MusicKit's own sign-out fails.
    if (session?.service === 'apple-music') {
      try {
        await window.MusicKit?.getInstance().unauthorize();
      } catch {
        setNotice(
          'You are disconnected, but Apple Music did not finish signing out in this browser.',
        );
      }
    }

    await refresh();
  }

  const add = (files: File[]) => {
    if (session?.authenticated && !locked) scanner.addFiles(files);
  };

  return (
    <div className="app-shell">
      {session?.capabilities.appleMusic && (
        <Script
          src="https://js-cdn.music.apple.com/musickit/v3/musickit.js"
          onReady={() => setKitLoaded(true)}
          onError={() =>
            setNotice('Apple Music could not load. Check your connection and reload the page.')
          }
        />
      )}
      <a className="skip-link" href="#workspace">
        Skip to playlist builder
      </a>
      <header className="site-header">
        <Link className="wordmark" href="/" aria-label="Aftertone home">
          aftertone<span className="wordmark-dot">▦</span>
        </Link>
        <span className="header-note">Good music. Second life.</span>
        <span className="connection-indicator">
          <span className={session?.authenticated ? 'status-light connected' : 'status-light'} />
          {session?.authenticated ? `${service} connected` : 'Your personal mixtape maker'}
        </span>
      </header>
      <main id="workspace">
        <ConnectionReturnNotice connected={!!session?.authenticated} />
        <Hero />
        <nav className="steps" aria-label="Playlist creation steps">
          {[
            'Connect',
            fromDescription ? 'Describe a mix' : 'Add photos',
            'Review matches',
            'Make a playlist',
          ].map((label, index) => (
            <span
              key={index}
              className={
                (index === 0 && !session?.authenticated) ||
                (index === 1 && session?.authenticated && !hasDraft && !publisher.pending) ||
                (index === 2 && hasDraft && unresolved) ||
                (index === 3 && ((mixReady && !unresolved) || !!publisher.pending))
                  ? 'step active'
                  : 'step'
              }
            >
              <b>0{index + 1}</b>
              {label}
            </span>
          ))}
        </nav>
        {(notice || sessionError || publisher.message) && (
          <div className="alert" role="alert">
            {notice || sessionError || publisher.message}
            {sessionError && (
              <button className="text-button" onClick={() => void refresh()}>
                Retry connection check
              </button>
            )}
          </div>
        )}
        <div className="workspace-grid">
          <div className="workspace-main">
            <section className="panel connection-panel">
              <div className="section-heading">
                <h2>
                  <span className="section-number">01</span> Find your frequency.
                </h2>
                {session?.authenticated && (
                  <button
                    className="text-button"
                    disabled={publisher.holdsSession || disconnecting}
                    onClick={() => void disconnect()}
                  >
                    Disconnect
                  </button>
                )}
              </div>
              <p>
                {session?.authenticated
                  ? `You're connected to ${service}. Your playlist will be saved to this account.`
                  : 'Connect your music service. Your next favorite playlist starts here.'}
              </p>
              {!session?.authenticated && (
                <div className="provider-buttons">
                  <button
                    className="provider-button"
                    disabled={loading || !session?.capabilities.spotify || connecting}
                    onClick={() => {
                      setConnecting(true);
                      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a route handler that redirects to Spotify, not a page; OAuth needs a full-page navigation
                      window.location.assign('/api/auth/spotify/login');
                    }}
                  >
                    <span>Connect Spotify</span>
                  </button>
                  <button
                    className="provider-button"
                    disabled={
                      loading || !session?.capabilities.appleMusic || !kitReady || connecting
                    }
                    onClick={() => void connectApple()}
                  >
                    <span>Connect Apple Music</span>
                  </button>
                </div>
              )}
              {loading && (
                <p role="status" className="helper">
                  Checking your connection…
                </p>
              )}
              {!loading &&
                !session?.authenticated &&
                (!session || !session.capabilities.spotify || !session.capabilities.appleMusic) && (
                  <div className="setup-note">
                    <span aria-hidden="true">▧</span>
                    <p>
                      <strong>Getting the turntable ready.</strong>
                      <br />
                      {!session
                        ? 'The local music service is not running yet. Start it, then retry the connection check.'
                        : 'Music connections need to be configured before you can sign in. Available services will light up here.'}
                    </p>
                  </div>
                )}
            </section>
            <section className="panel photos-panel">
              <div className="section-heading">
                <h2>
                  <span className="section-number">02</span>{' '}
                  {fromDescription ? 'Say the word.' : 'Give your shelf a spin.'}
                </h2>
                {hasDraft && (
                  <button
                    className="text-button"
                    disabled={locked}
                    onClick={fromDescription ? describer.reset : scanner.reset}
                  >
                    {fromDescription ? 'Clear songs' : 'Clear photos'}
                  </button>
                )}
              </div>
              <SourceTabs source={source} locked={locked} onChange={setSource} />
              <div
                className="source-panel"
                role="tabpanel"
                id={sourcePanelId('photos')}
                aria-labelledby={sourceTabId('photos')}
                hidden={fromDescription}
              >
                <p>One album cover per photo. We’ll find it; you get the final say.</p>
                <div
                  className={`drop-zone ${dragging ? 'dragging' : ''} ${!session?.authenticated ? 'upload-disabled' : ''}`}
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (session?.authenticated && !locked) setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragging(false);
                    add(Array.from(event.dataTransfer.files));
                  }}
                >
                  <div className="upload-icon" aria-hidden="true">
                    ▧<span>+</span>
                  </div>
                  <h3>Drop your album photos here.</h3>
                  <p>Or dig them out of your camera roll.</p>
                  <button
                    className="button"
                    disabled={!session?.authenticated || locked}
                    onClick={() => picker.current?.click()}
                  >
                    Choose photos <span aria-hidden="true">↗</span>
                  </button>
                  <input
                    ref={picker}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    multiple
                    hidden
                    onChange={(event) => {
                      add(Array.from(event.target.files || []));
                      event.target.value = '';
                    }}
                  />
                  <small>
                    {session?.authenticated
                      ? 'JPG, PNG or WebP · Up to 50 MB each · 20 photos'
                      : 'Connect a music service to add photos.'}
                  </small>
                </div>
                {session?.authenticated && !session.capabilities.recognition && (
                  <p className="helper">
                    Photo recognition isn’t configured yet. You can still add photos and search for
                    each album yourself.
                  </p>
                )}
                {scanner.error && (
                  <p className="alert" role="alert">
                    {scanner.error}
                  </p>
                )}
              </div>
              <div
                className="source-panel"
                role="tabpanel"
                id={sourcePanelId('describe')}
                aria-labelledby={sourceTabId('describe')}
                hidden={!fromDescription}
              >
                <p>
                  An artist, a genre, an era, a mood or a moment: describe what you want to hear.
                  Gemini suggests songs; you choose what stays.
                </p>
                <DescribeForm
                  key={describeFormKey}
                  connected={!!session?.authenticated}
                  available={!!session?.capabilities.recognition}
                  locked={locked}
                  describing={describer.describing}
                  described={hasDescribed}
                  error={describer.error}
                  onDescribe={(description, size) => void describer.describe(description, size)}
                  onCancel={describer.cancel}
                />
              </div>
            </section>
            {fromDescription && hasDescribed && (
              <section className="review-section">
                <div className="section-heading">
                  <h2>
                    <span className="section-number">03</span> Looking like your kind of mix.
                  </h2>
                  <span>{describer.songs.length} songs</span>
                </div>
                <p className="helper">
                  {shortListNote(describer.summary, service) ??
                    'Gemini suggested these from your description, and each one is on ' +
                      `${service}. Remove anything that doesn’t fit.`}
                </p>
                {!!describer.songs.length && (
                  <ol className="song-list panel">
                    {describer.songs.map((song, index) => (
                      <ReviewSong
                        key={song.id}
                        song={song}
                        number={index + 1}
                        service={service}
                        repeated={repeated.has(song.id)}
                        locked={locked}
                        focusOnMount={song.id === addedSongId}
                        onFocused={() => setAddedSongId(null)}
                        onChoose={(track) => describer.choose(song.id, track)}
                        onRemove={() => describer.remove(song.id)}
                      />
                    ))}
                  </ol>
                )}
                {!!describer.missed.length && (
                  <details className="missed-songs">
                    <summary>{missedSummary(describer.missed, service)}</summary>
                    <p className="helper">
                      Search for one to add it to the end of your playlist, or remove it from this
                      list.
                    </p>
                    <ol className="song-list">
                      {describer.missed.map((song) => (
                        <ReviewSong
                          key={song.id}
                          song={song}
                          service={service}
                          repeated={false}
                          locked={locked}
                          onChoose={(track) => {
                            setAddedSongId(song.id);
                            describer.choose(song.id, track);
                          }}
                          onRemove={() => describer.remove(song.id)}
                        />
                      ))}
                    </ol>
                  </details>
                )}
              </section>
            )}
            {!fromDescription && !!scanner.items.length && (
              <section className="review-section">
                <div className="section-heading">
                  <h2>
                    <span className="section-number">03</span> Looking like your kind of mix.
                  </h2>
                  <span>{scanner.items.length} photos</span>
                </div>
                <p className="helper">
                  Confirm each album. Use the arrows to set the order; repeated tracks are included
                  only once.
                </p>
                <div className="album-list">
                  {scanner.items.map((item, index) => (
                    <ReviewAlbum
                      key={item.id}
                      item={item}
                      first={index === 0}
                      last={index === scanner.items.length - 1}
                      locked={locked}
                      onChoose={(album) => scanner.choose(item.id, album)}
                      onToggleTrack={(trackId) => scanner.toggleTrack(item.id, trackId)}
                      onRetry={
                        session?.capabilities.recognition ? () => scanner.retry(item.id) : undefined
                      }
                      onRemove={() => scanner.remove(item.id)}
                      onMove={(offset) => scanner.move(item.id, offset)}
                    />
                  ))}
                </div>
              </section>
            )}
          </div>
          <aside className="playlist-summary panel">
            <div className="summary-strip">Your next repeat listen</div>
            <div className="summary-body">
              <div className="mix-icon" aria-hidden="true">
                ▤
              </div>
              <h2>The mix starts here.</h2>
              <p>
                A little nostalgia.
                <br />A whole new playlist.
              </p>
              <label htmlFor="playlist-name">Playlist name</label>
              <input
                id="playlist-name"
                value={frozenDraft?.name || name}
                maxLength={100}
                disabled={locked}
                onChange={(event) => setName(event.target.value)}
              />
              <div className="mix-counts">
                <div>
                  <strong>
                    {(fromDescription ? toFix : albums.length).toString().padStart(2, '0')}
                  </strong>
                  <span>{fromDescription ? 'to fix' : 'albums'}</span>
                </div>
                <div>
                  <strong>
                    {(frozenDraft?.trackIds.length ?? trackIds.length).toString().padStart(2, '0')}
                  </strong>
                  <span>tracks</span>
                </div>
              </div>
              <div className="destination">
                Save to <strong>{session?.authenticated ? service : 'your music service'}</strong>
              </div>
              <button
                className="button publish-button"
                disabled={
                  !session?.authenticated ||
                  !trackIds.length ||
                  trackIds.length > 500 ||
                  unresolved ||
                  !name.trim() ||
                  locked ||
                  disconnecting
                }
                onClick={() => void publisher.publish(name, trackIds)}
              >
                {publishing ? 'Saving your playlist…' : 'Make my playlist'}{' '}
                <span aria-hidden="true">▶</span>
              </button>
              <p className="helper">
                {fromDescription
                  ? describedHelp(
                      describer.describing,
                      describer.songs.length,
                      describer.missed.length,
                      toFix,
                    )
                  : trackIds.length > 500
                    ? 'Choose 500 tracks or fewer. Open an album’s track list to deselect songs.'
                    : unresolved
                      ? 'Review every album before creating your playlist.'
                      : albums.length > 0 && !trackIds.length
                        ? 'Choose at least one track from your albums to create a playlist.'
                        : 'Your albums, in your order. Ready when you are.'}
              </p>
              {publisher.pending && (
                <PublishResult
                  operation={operation}
                  busy={publishing}
                  service={service}
                  onCheck={() => void publisher.check()}
                  onEditMix={() => {
                    if (publisher.clear() && frozenDraft) setName(frozenDraft.name);
                  }}
                  onNewMix={(acknowledged) => {
                    if (publisher.clear(acknowledged)) resetPublishedMix();
                  }}
                />
              )}
            </div>
            <div className="summary-footer" aria-hidden="true">
              <span>▮▮▮ ▮▮ ▮▮▮▮ ▮▮</span>
              <span>MADE FOR ANOTHER SPIN</span>
            </div>
          </aside>
        </div>
        <footer className="site-footer">
          <span className="footer-wordmark">aftertone</span>
          <p>Your collection has more to give.</p>
          <span>Less scrolling. More listening.</span>
        </footer>
      </main>
    </div>
  );
}
