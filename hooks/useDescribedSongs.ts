'use client';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { DescribedSong, DraftSong, ProviderTrack } from '@/types';

export function useDescribedSongs(csrf: string | undefined, sessionIdentity: string | null) {
  const [songs, setSongs] = useState<DraftSong[]>([]);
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
    setSongs([]);
    setError('');
  }, [cancel]);

  // Clear provider data before painting another account, and cancel on unmount.
  useLayoutEffect(() => () => reset(), [sessionIdentity, reset]);

  // The current songs stay until new suggestions arrive, so a failed request loses nothing.
  async function describe(description: string) {
    cancel();
    const controller = new AbortController();
    request.current = controller;
    setDescribing(true);
    setError('');

    try {
      // Mirrors DescribeResult in backend/app/main.py.
      const result = await api<{ songs: DescribedSong[] }>(
        '/describe',
        { method: 'POST', body: JSON.stringify({ description }), signal: controller.signal },
        csrf,
      );

      if (!controller.signal.aborted)
        setSongs(result.songs.map((song) => ({ ...song, id: crypto.randomUUID() })));
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setDescribing(false);
      }
    }
  }

  const choose = (id: string, track: ProviderTrack) =>
    setSongs((current) =>
      current.map((song): DraftSong =>
        song.id === id ? { ...song, status: 'found', track } : song,
      ),
    );

  const remove = (id: string) => setSongs((current) => current.filter((song) => song.id !== id));

  return { songs, describing, error, describe, cancel, choose, remove, reset };
}
