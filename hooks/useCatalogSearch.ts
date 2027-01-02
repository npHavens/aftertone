'use client';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '@/lib/api';

const TYPING_PAUSE_MS = 350;

export type CatalogSearch<Result> = ReturnType<typeof useCatalogSearch<Result>>;

// One catalog search panel's state. Only one request runs at a time: a newer request, cancel(),
// closing the panel or unmounting it aborts the one in flight, so a late reply never shows.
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
  const controller = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function cancel() {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    controller.current?.abort();
  }

  useEffect(() => () => cancel(), []);

  // Resolves to what load returned, or to undefined when the request failed (its error is shown)
  // or was aborted.
  async function run<T>(
    pendingMessage: string,
    load: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    cancel();
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setMessage(pendingMessage);

    try {
      const value = await load(request.signal);
      if (!request.signal.aborted) return value;
    } catch (error) {
      if (!request.signal.aborted) setMessage(errorMessage(error));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function search(value: string) {
    cancel();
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
    const waiting = !!value.trim();
    setBusy(waiting);
    setMessage(waiting ? 'Waiting to search…' : '');
    if (waiting) timer.current = setTimeout(() => void search(value), TYPING_PAUSE_MS);
  }

  return { query, setQuery, results, message, busy, cancel, run, search, searchAfterTyping };
}
