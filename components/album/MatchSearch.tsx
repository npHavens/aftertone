'use client';
import { useState } from 'react';
import { SearchPanel } from '@/components/search/SearchPanel';
import { useCatalogSearch } from '@/hooks/useCatalogSearch';
import { api } from '@/lib/api';
import type { ProviderAlbum } from '@/types';

function suggestionMessage(count: number): string {
  if (!count) return '';
  const matches = count === 1 ? '1 possible match' : `${count} possible matches`;

  return `${matches} from your photo. Choose one or search.`;
}

async function findAlbums(query: string, signal: AbortSignal): Promise<ProviderAlbum[]> {
  // Mirrors AlbumSearchResult in backend/app/main.py.
  const result = await api<{ albums: ProviderAlbum[] }>(
    `/albums/search?q=${encodeURIComponent(query)}`,
    { signal },
  );

  return result.albums;
}

function describeAlbums(count: number): string {
  return count
    ? `${count} albums found. Choose a match to load its tracks.`
    : 'No albums found. Try the artist and album title.';
}

// Album correction searches as you type. Choosing a result loads its tracks first.
export function MatchSearch({
  id,
  suggestions = [],
  onChoose,
  onClose,
}: {
  id: string;
  suggestions?: ProviderAlbum[];
  onChoose: (album: ProviderAlbum) => void;
  onClose: () => void;
}) {
  const search = useCatalogSearch({
    find: findAlbums,
    describeResults: describeAlbums,
    initialResults: suggestions,
    initialMessage: suggestionMessage(suggestions.length),
  });

  const [choosingId, setChoosingId] = useState<string | null>(null);

  function changeQuery(value: string) {
    setChoosingId(null);
    search.searchAfterTyping(value);
  }

  async function choose(album: ProviderAlbum) {
    setChoosingId(album.id);

    const selected = await search.run(`Loading tracks for ${album.title}…`, (signal) =>
      api<ProviderAlbum>(`/albums/${encodeURIComponent(album.id)}`, { signal }),
    );

    setChoosingId(null);
    if (selected) onChoose(selected);
  }

  return (
    <SearchPanel
      id={id}
      heading="Find the right album"
      label="Artist or album title"
      placeholder="Search your music service"
      maxLength={200}
      search={search}
      onQueryChange={changeQuery}
      choosingId={choosingId}
      onChoose={(album) => void choose(album)}
      onClose={onClose}
    />
  );
}
