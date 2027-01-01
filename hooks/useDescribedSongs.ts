'use client';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { DescribedSong, DescribeResult, DraftSong, ProviderTrack } from '@/types';

// The songs in the playlist, the suggestions the catalog missed, and the size that was asked
// for, kept together so a song moves between the lists in one update.
interface Described {
  songs: DraftSong[];
  missed: DraftSong[];
  size: number;
}

const empty: Described = { songs: [], missed: [], size: 0 };

const withIds = (songs: DescribedSong[]): DraftSong[] =>
  songs.map((song) => ({ ...song, id: crypto.randomUUID() }));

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
  async function describe(description: string, size: number) {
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
        setDescribed({ songs: withIds(result.songs), missed: withIds(result.missed), size });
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

  return {
    songs: described.songs,
    missed: described.missed,
    size: described.size,
    describing,
    error,
    describe,
    cancel,
    choose,
    remove,
    reset,
  };
}
