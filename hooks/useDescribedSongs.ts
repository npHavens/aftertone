'use client';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { describedTrackIds, repeatedSongIds } from '@/lib/playlist-selection';
import type {
  DescribedSize,
  DescribedSong,
  DescribeResult,
  DraftSong,
  PlaylistDraft,
  ProviderTrack,
} from '@/types';

// What the last description found, for explaining a short playlist. It keeps the response's
// counts while the user removes songs or adds missed ones.
export interface DescribeSummary {
  size: DescribedSize;
  found: number;
  notFound: boolean;
  unchecked: boolean;
  rateLimited: boolean;
  retryAfter: number | null;
}

// The songs in the playlist and the suggestions the catalog missed, kept together so a song
// moves between the lists in one update.
interface Described {
  songs: DraftSong[];
  missed: DraftSong[];
  summary: DescribeSummary | null;
}

const empty: Described = { songs: [], missed: [], summary: null };

const summarize = (result: DescribeResult, size: DescribedSize): DescribeSummary => ({
  size,
  found: result.songs.length,
  notFound: result.missed.some((song) => song.status === 'not_found'),
  unchecked: result.missed.some((song) => song.status === 'lookup_failed'),
  rateLimited: result.rateLimited,
  retryAfter: result.retryAfter,
});

const withIds = (songs: DescribedSong[]): DraftSong[] =>
  songs.map((song) => ({ ...song, id: crypto.randomUUID() }));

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

export function useDescribedSongs(csrf: string | undefined, sessionIdentity: string | null) {
  const [described, setDescribed] = useState<Described>(empty);
  const [describing, setDescribing] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    request.current?.abort();
    request.current = null;
    setDescribing(false);
  }, []);

  const reset = useCallback(() => {
    cancel();
    setDescribed(empty);
    setError('');
  }, [cancel]);

  // Clear provider data before painting another account, and cancel on unmount.
  useLayoutEffect(() => () => reset(), [sessionIdentity, reset]);

  // The current songs stay until new suggestions arrive, so a failed request loses nothing.
  async function describe(description: string, size: DescribedSize) {
    cancel();
    const controller = new AbortController();
    request.current = controller;
    setDescribing(true);
    setError('');

    try {
      const result = await api<DescribeResult>(
        '/describe',
        {
          method: 'POST',
          body: JSON.stringify({ description, size }),
          signal: controller.signal,
        },
        csrf,
      );

      if (!controller.signal.aborted)
        setDescribed({
          songs: withIds(result.songs),
          missed: withIds(result.missed),
          summary: summarize(result, size),
        });
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setDescribing(false);
      }
    }
  }

  // A track chosen for a song in the playlist replaces its match in place. One chosen for a
  // missed suggestion moves it to the end of the playlist.
  const choose = (id: string, track: ProviderTrack) =>
    setDescribed((current) => {
      const chosen = (song: DraftSong): DraftSong => ({ ...song, status: 'found', track });
      const missedSong = current.missed.find((song) => song.id === id);

      if (missedSong)
        return {
          ...current,
          songs: [...current.songs, chosen(missedSong)],
          missed: current.missed.filter((song) => song.id !== id),
        };

      return {
        ...current,
        songs: current.songs.map((song) => (song.id === id ? chosen(song) : song)),
      };
    });

  const remove = (id: string) =>
    setDescribed((current) => ({
      ...current,
      songs: current.songs.filter((song) => song.id !== id),
      missed: current.missed.filter((song) => song.id !== id),
    }));

  const { songs, missed, summary } = described;
  // Songs without a track, or whose track an earlier song has, can't go into the playlist.
  const repeated = repeatedSongIds(songs);
  const toFix = songs.filter((song) => !song.track).length + repeated.size;
  // A description whose suggestions all missed still needs a song found.
  const unresolved = describing || toFix > 0 || !songs.length;

  const draft: PlaylistDraft = {
    trackIds: describedTrackIds(songs),
    unresolved,
    // Missed suggestions alone still make a review to finish.
    hasDraft: !!songs.length || !!missed.length,
    tally: { count: toFix, label: 'to fix' },
    help: describedHelp(describing, songs.length, missed.length, toFix),
    reset,
  };

  return {
    ...draft,
    songs,
    missed,
    summary,
    repeated,
    describing,
    error,
    describe,
    cancel,
    choose,
    remove,
  };
}
