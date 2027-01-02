'use client';
import { SearchPanel } from '@/components/search/SearchPanel';
import { useCatalogSearch } from '@/hooks/useCatalogSearch';
import { api } from '@/lib/api';
import type { ProviderTrack } from '@/types';

async function findTracks(query: string, signal: AbortSignal): Promise<ProviderTrack[]> {
  // Mirrors TrackSearchResult in backend/app/main.py.
  const result = await api<{ tracks: ProviderTrack[] }>(
    `/tracks/search?q=${encodeURIComponent(query)}`,
    { signal },
  );

  return result.tracks;
}

function describeTracks(count: number): string {
  return count
    ? `${count} songs found. Choose the one you want.`
    : 'No songs found. Try the artist and song title.';
}

// Song search runs only when submitted: each description already makes many catalog searches,
// and searching as you type would spend more of the provider's rate limit.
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
  const search = useCatalogSearch({
    find: findTracks,
    describeResults: describeTracks,
    initialQuery,
  });

  return (
    <SearchPanel
      id={id}
      heading="Find the right song"
      label="Artist and song title"
      maxLength={300}
      search={search}
      onQueryChange={search.setQuery}
      onChoose={onChoose}
      onClose={onClose}
    />
  );
}
