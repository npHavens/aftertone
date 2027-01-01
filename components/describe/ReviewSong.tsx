'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { TrackSearch } from './TrackSearch';
import { serviceLink } from '@/lib/api';
import type { DraftSong, ProviderTrack } from '@/types';

interface ReviewSongProps {
  song: DraftSong;
  // Songs in the playlist are numbered; missed suggestions aren't.
  number?: number;
  service: string;
  // An earlier song in the list already has this song's track.
  repeated: boolean;
  locked: boolean;
  // A missed suggestion the user just added remounts in the playlist; focus follows it there.
  // onFocused tells the page it has, so a later remount of the list doesn't take focus again.
  focusOnMount?: boolean;
  onFocused?: () => void;
  onChoose: (track: ProviderTrack) => void;
  onRemove: () => void;
}

function songStatus(song: DraftSong, service: string, repeated: boolean): string | null {
  if (song.status === 'lookup_failed') return `Couldn’t check ${service} right now`;
  if (song.status === 'not_found') return `Not found on ${service}`;
  if (repeated) return 'Already in this playlist';

  return null;
}

export function ReviewSong({
  song,
  number,
  service,
  repeated,
  locked,
  focusOnMount = false,
  onFocused,
  onChoose,
  onRemove,
}: ReviewSongProps) {
  const [searching, setSearching] = useState(false);
  const searchId = useId();
  const searchButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!focusOnMount) return;
    searchButton.current?.focus();
    onFocused?.();
  }, [focusOnMount, onFocused]);

  const { proposal, track } = song;
  // A found song shows the catalog's own title and artist, which is what will be added.
  const title = track?.title ?? proposal.title;
  const link = serviceLink(track?.url);
  const status = songStatus(song, service, repeated);

  const closeSearch = () => {
    setSearching(false);
    searchButton.current?.focus();
  };

  return (
    <li className="song-review">
      <div className="song-review-main">
        <span className="song-number" aria-hidden="true">
          {number === undefined ? '--' : number.toString().padStart(2, '0')}
        </span>
        <div className="song-info">
          <strong>{title}</strong>
          <small>
            {track?.artist ?? proposal.artist}{' '}
            {link && (
              <a target="_blank" rel="noreferrer" href={link}>
                Listen ↗
              </a>
            )}
          </small>
          {status && <span className="match-status">{status}</span>}
        </div>
        <div className="album-actions">
          <button
            ref={searchButton}
            className="text-button"
            disabled={locked}
            aria-label={track ? `Find another match for ${title}` : `Search for ${title}`}
            aria-expanded={searching}
            aria-controls={searching ? searchId : undefined}
            onClick={() => setSearching(!searching)}
          >
            {track ? 'Find another match' : 'Search'}
          </button>
          <button
            className="text-button"
            disabled={locked}
            aria-label={`Remove ${title}`}
            onClick={onRemove}
          >
            Remove
          </button>
        </div>
      </div>
      {searching && !locked && (
        <TrackSearch
          id={searchId}
          initialQuery={`${proposal.artist} ${proposal.title}`}
          onClose={closeSearch}
          onChoose={(chosen) => {
            onChoose(chosen);
            closeSearch();
          }}
        />
      )}
    </li>
  );
}
