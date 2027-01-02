'use client';
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';

const TYPING_PAUSE_MS = 350;

export type CatalogSearch<Result> = ReturnType<typeof useCatalogSearch<Result>>;

// A find function for useCatalogSearch: asks path for the query and reads the results under key.
export function catalogSearch<Result>(path: string, key: string) {
  return async (query: string, signal: AbortSignal): Promise<Result[]> => {
    const reply = await api<Record<string, Result[]>>(`${path}?q=${encodeURIComponent(query)}`, {
      signal,
    });

    return reply[key];
  };
}

// One catalog search panel's state. Only one request runs at a time: a newer request, cancel(),
// or unmounting the panel aborts the one in flight, so a late reply never shows.
export function useCatalogSearch<Result>({
  find,
  describeResults,
  initialQuery = '',
  initialResults = [],
  initialMessage = '',
}: {
  find: (query: string, signal: AbortSignal) => Promise<Result[]>;
  describeResults: (count: number) => string;
  initialQuery?: string;
  initialResults?: Result[];
  initialMessage?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState(initialResults);
  const [message, setMessage] = useState(initialMessage);
  const [busy, setBusy] = useState(false);
  // The result whose details are loading before it is chosen.
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function abortPending() {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    controller.current?.abort();
  }

  useEffect(() => () => abortPending(), []);

  // Stops a scheduled search and the request in flight, and leaves the panel ready for another.
  function cancel() {
    abortPending();
    setBusy(false);
    setLoadingId(null);
    setMessage('');
  }

  // Resolves to what load returned, or to undefined when the request failed (its error is shown)
  // or was aborted. An aborted request leaves the state to whatever aborted it.
  async function run<T>(
    pendingMessage: string,
    load: (signal: AbortSignal) => Promise<T>,
    loadingResultId: string | null = null,
  ): Promise<T | undefined> {
    cancel();
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setLoadingId(loadingResultId);
    setMessage(pendingMessage);

    try {
      const value = await load(request.signal);
      if (!request.signal.aborted) return value;
    } catch (error) {
      if (!request.signal.aborted) setMessage(errorMessage(error));
    } finally {
      if (!request.signal.aborted) {
        setBusy(false);
        setLoadingId(null);
      }
    }
  }

  async function search(value: string) {
    const trimmed = value.trim();
    if (!trimmed) return;
    setResults([]);

    const found = await run('Searching your music service…', (signal) => find(trimmed, signal));
    if (!found) return;
    setResults(found);
    setMessage(describeResults(found.length));
  }

  // For searching as you type: searches once typing pauses.
  function searchAfterTyping(value: string) {
    cancel();
    setQuery(value);
    setResults([]);
    if (!value.trim()) return;
    setBusy(true);
    setMessage('Waiting to search…');
    timer.current = setTimeout(() => void search(value), TYPING_PAUSE_MS);
  }

  return {
    query,
    setQuery,
    results,
    message,
    busy,
    loadingId,
    cancel,
    run,
    search,
    searchAfterTyping,
  };
}
