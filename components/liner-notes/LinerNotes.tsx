'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { useSession } from '@/hooks/useSession';
import { api, ApiError, errorMessage, serviceLink } from '@/lib/api';
import { serviceName } from '@/lib/utils';
import type { SongMeaning } from '@/types';

type Finding = SongMeaning['findings'][number];
type Source = SongMeaning['sources'][number];

// The findings' groups, in the order the backend numbers their sources.
const findingGroups: { kind: Finding['kind']; heading: string }[] = [
  { kind: 'artist', heading: "In the artist's words" },
  { kind: 'annotation', heading: 'Lyric sites' },
  { kind: 'other', heading: 'Elsewhere' },
];

function resultMessage(notes: SongMeaning): string {
  if (!notes.song) return "Couldn't find that song. Check the spelling, or add the artist.";
  if (!notes.findings.length)
    return `Couldn't find a source that explains ${notes.song.title}. Try adding the artist, or check the spelling.`;
  const points = notes.findings.length === 1 ? 'point' : 'points';
  const sources = notes.sources.length === 1 ? 'source' : 'sources';

  return `${notes.findings.length} ${points} from ${notes.sources.length} ${sources}.`;
}

function unsourcedNote(count: number): string {
  return count === 1
    ? '1 point left out because no source backed it.'
    : `${count} points left out because no source backed them.`;
}

function overflowNote(count: number): string {
  return count === 1
    ? '1 more sourced point left out to keep the notes short.'
    : `${count} more sourced points left out to keep the notes short.`;
}

function SourceMarks({ ids, sources }: { ids: number[]; sources: Source[] }) {
  return ids.map((id) => {
    const source = sources.find((item) => item.id === id);
    if (!source) return null;

    return (
      <sup key={id} className="source-mark">
        <a
          href={source.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Source ${id}: ${source.title} (opens in a new tab)`}
        >
          {id}
        </a>
      </sup>
    );
  });
}

// What the Listen link says when there's no track to link to.
function listenNote(status: 'not_found' | 'unchecked' | 'no_artist', service: string): string {
  if (status === 'not_found') return `Not on ${service}.`;
  if (status === 'no_artist') return `Add the artist to find it on ${service}.`;

  return `Couldn't check ${service} for this song.`;
}

function ListenLink({ notes, service }: { notes: SongMeaning; service: string }) {
  const listen = notes.listen;
  if (!listen) return null;
  if (listen.status !== 'found')
    return <p className="helper">{listenNote(listen.status, service)}</p>;
  const link = serviceLink(listen.track.url);
  if (!link) return <p className="helper">{service} has this song.</p>;

  return (
    <a className="button secondary small" href={link} target="_blank" rel="noopener noreferrer">
      Listen on {service}
    </a>
  );
}

function NotesResult({ notes, service }: { notes: SongMeaning; service: string }) {
  if (!notes.song) return null;

  return (
    <article className="panel liner-result" aria-labelledby="liner-song">
      <div className="section-heading">
        <h2 id="liner-song">
          {notes.song.title}
          {notes.song.artist && <small>{notes.song.artist}</small>}
        </h2>
        <ListenLink notes={notes} service={service} />
      </div>
      {notes.summary && (
        <section className="liner-summary">
          <h3>What the sources say</h3>
          <p>{notes.summary}</p>
          <p className="helper">
            This summary is Gemini&apos;s reading of the sources below. Follow the links to check
            it.
          </p>
        </section>
      )}
      {findingGroups.map((group) => {
        const findings = notes.findings.filter((finding) => finding.kind === group.kind);
        if (!findings.length) return null;

        return (
          <section key={group.kind} className="finding-group">
            <h3>{group.heading}</h3>
            <ul className="findings">
              {findings.map((finding, index) => (
                <li key={index}>
                  {finding.text}
                  <SourceMarks ids={finding.sources} sources={notes.sources} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {notes.overflow > 0 && <p className="helper">{overflowNote(notes.overflow)}</p>}
      {notes.unsourced > 0 && <p className="helper">{unsourcedNote(notes.unsourced)}</p>}
      {notes.sources.length > 0 && (
        <section className="finding-group">
          <h3>Sources</h3>
          <ol className="source-list">
            {notes.sources.map((source) => (
              <li key={source.id} value={source.id}>
                <a href={source.url} target="_blank" rel="noopener noreferrer">
                  {source.title}
                </a>
                {source.domain && source.domain !== source.title && <small>{source.domain}</small>}
              </li>
            ))}
          </ol>
        </section>
      )}
    </article>
  );
}

// Google's Search Suggestions, which its grounding terms require showing with grounded results.
// The HTML is Google's, shown as it came in a frame that can't run scripts or reach this page;
// the base target opens its links in a new tab.
function SearchSuggestions({ html }: { html: string }) {
  return (
    <iframe
      className="search-suggestions"
      title="Google Search Suggestions"
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      srcDoc={'<base target="_blank">' + html}
    />
  );
}

// Finds where a song's meaning has been talked about. Only what the user types is sent; the
// backend looks the song up in their music service afterwards, for the Listen link.
export function LinerNotes() {
  const { session, loading, error: sessionError, refresh } = useSession();
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [notes, setNotes] = useState<SongMeaning | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const service = serviceName(session);
  const geminiReady = !!session?.capabilities.gemini;

  useEffect(() => () => controller.current?.abort(), []);

  async function findNotes() {
    controller.current?.abort();
    if (!session?.authenticated || !title.trim()) return;
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setNotes(null);
    setMessage('Searching interviews, lyric sites and reviews… This can take half a minute.');

    try {
      const result = await api<SongMeaning>(
        '/song-meaning',
        {
          method: 'POST',
          body: JSON.stringify({ title: title.trim(), artist: artist.trim() }),
          signal: request.signal,
        },
        session.csrfToken,
      );

      if (request.signal.aborted) return;
      setNotes(result);
      setMessage(resultMessage(result));
    } catch (error) {
      if (request.signal.aborted) return;
      setMessage(errorMessage(error));
      // An expired session shows the connect step again.
      if (error instanceof ApiError && error.status === 401) void refresh();
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#liner-notes">
        Skip to liner notes
      </a>
      <SiteHeader current="liner-notes" session={session} />
      <main id="liner-notes" className="liner-notes">
        <section className="liner-intro">
          <p className="small-tag">The story behind the song.</p>
          <h1>Liner notes</h1>
          <p className="hero-description">
            Find where a song&apos;s meaning has been talked about: the artist&apos;s own
            interviews, lyric sites&apos; explanations and critics. Every point links to its source,
            and lyrics are never reproduced.
          </p>
        </section>
        <section className="panel liner-panel" aria-labelledby="liner-form-heading">
          <h2 id="liner-form-heading">Look up a song</h2>
          {loading && (
            <p role="status" className="helper">
              Checking your connection…
            </p>
          )}
          {!loading && sessionError && (
            <div className="alert" role="alert">
              {sessionError}
              <button className="text-button" onClick={() => void refresh()}>
                Retry connection check
              </button>
            </div>
          )}
          {!loading && !sessionError && !session?.authenticated && (
            <div className="liner-connect">
              <p>
                Connect Spotify or Apple Music first. Liner notes use your connection to link to the
                song.
              </p>
              <Link className="button" href="/">
                Connect on the Playlists page
              </Link>
            </div>
          )}
          {session?.authenticated && (
            <form
              className="liner-form"
              onSubmit={(event) => {
                event.preventDefault();
                void findNotes();
              }}
            >
              <label>
                Song title
                <input
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={200}
                  required
                  aria-describedby="liner-status"
                />
              </label>
              <label>
                Artist <span className="optional">(optional)</span>
                <input
                  value={artist}
                  onChange={(event) => setArtist(event.target.value)}
                  maxLength={200}
                />
              </label>
              <button className="button" disabled={busy || !title.trim() || !geminiReady}>
                {busy ? 'Searching…' : 'Find liner notes'}
              </button>
            </form>
          )}
          {session?.authenticated && !geminiReady && (
            <p className="helper">Liner notes need Gemini configured on the local backend.</p>
          )}
          <p id="liner-status" role="status" className="liner-status">
            {message}
          </p>
        </section>
        {notes && <NotesResult notes={notes} service={service} />}
        {notes?.searchSuggestions && <SearchSuggestions html={notes.searchSuggestions} />}
      </main>
    </div>
  );
}
