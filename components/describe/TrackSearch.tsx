'use client';
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { ProviderTrack } from '@/types';

export function TrackSearch({
  id,
  initialQuery,
  onChoose,
  onClose,
}: {
  id: string;
  initialQuery: string;
  onChoose: (track: ProviderTrack) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [tracks, setTracks] = useState<ProviderTrack[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  function close() {
    controller.current?.abort();
    onClose();
  }

  async function search(value: string) {
    controller.current?.abort();
    const trimmed = value.trim();
    if (!trimmed) return;
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setTracks([]);
    setMessage('Searching your music service…');

    try {
      // Mirrors TrackSearchResult in backend/app/main.py.
      const result = await api<{ tracks: ProviderTrack[] }>(
        `/tracks/search?q=${encodeURIComponent(trimmed)}`,
        { signal: request.signal },
      );

      if (request.signal.aborted) return;
      setTracks(result.tracks);

      setMessage(
        result.tracks.length
          ? `${result.tracks.length} songs found. Choose the one you want.`
          : 'No songs found. Try the artist and song title.',
      );
    } catch (error) {
      if (!request.signal.aborted) setMessage(errorMessage(error));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <section
      id={id}
      className="match-search"
      aria-labelledby={`${id}-heading`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        }
      }}
    >
      <div className="section-heading">
        <h4 id={`${id}-heading`}>Find the right song</h4>
        <button className="text-button" onClick={close}>
          Close search
        </button>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void search(query);
        }}
      >
        <label>
          Artist and song title
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            maxLength={300}
            aria-controls={`${id}-results`}
            aria-describedby={`${id}-status`}
          />
        </label>
        <button className="button small" disabled={busy || !query.trim()}>
          {busy ? 'Searching…' : 'Search'}
        </button>
      </form>
      <p id={`${id}-status`} role="status">
        {message}
      </p>
      <ul id={`${id}-results`} className="search-results" aria-busy={busy}>
        {tracks.map((track) => (
          <li key={track.id}>
            <span>
              <strong>{track.title}</strong>
              <small>{track.artist}</small>
            </span>
            <button
              className="button secondary small"
              aria-label={`Choose ${track.title} by ${track.artist}`}
              onClick={() => onChoose(track)}
            >
              Choose
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
