'use client';
import { useId, useRef, useState } from 'react';
import { TrackSearch } from './TrackSearch';
import { serviceLink } from '@/lib/api';
import type { DraftSong, ProviderTrack } from '@/types';

interface ReviewSongProps {
  song: DraftSong;
  number: number;
  service: string;
  locked: boolean;
  onChoose: (track: ProviderTrack) => void;
  onRemove: () => void;
}

export function ReviewSong({ song, number, service, locked, onChoose, onRemove }: ReviewSongProps) {
  const [searching, setSearching] = useState(false);
  const searchId = useId();
  const searchButton = useRef<HTMLButtonElement>(null);
  const { proposal, track } = song;
  // A found song shows the catalog's own title and artist, which is what will be added.
  const title = track?.title ?? proposal.title;
  const link = serviceLink(track?.url);

  const closeSearch = () => {
    setSearching(false);
    searchButton.current?.focus();
  };

  return (
    <li className="song-review">
      <div className="song-review-main">
        <span className="song-number" aria-hidden="true">
          {number.toString().padStart(2, '0')}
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
          {!track && <span className="match-status">Not found on {service}</span>}
        </div>
        <div className="album-actions">
          <button
            ref={searchButton}
            className="text-button"
            disabled={locked}
            aria-label={
              track ? `Find another match for ${proposal.title}` : `Search for ${proposal.title}`
            }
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
