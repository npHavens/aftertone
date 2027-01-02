'use client';
import { SearchPanel } from '@/components/search/SearchPanel';
import { catalogSearch, useCatalogSearch } from '@/hooks/useCatalogSearch';
import { api } from '@/lib/api';
import type { ProviderAlbum } from '@/types';

function suggestionMessage(count: number): string {
  if (!count) return '';
  const matches = count === 1 ? '1 possible match' : `${count} possible matches`;

  return `${matches} from your photo. Choose one or search.`;
}

// Mirrors AlbumSearchResult in backend/app/main.py.
const findAlbums = catalogSearch<ProviderAlbum>('/albums/search', 'albums');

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

  async function choose(album: ProviderAlbum) {
    const selected = await search.run(
      `Loading tracks for ${album.title}…`,
      (signal) => api<ProviderAlbum>(`/albums/${encodeURIComponent(album.id)}`, { signal }),
      album.id,
    );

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
      onQueryChange={search.searchAfterTyping}
      loadingLabel="Loading tracks…"
      onChoose={(album) => void choose(album)}
      onClose={onClose}
    />
  );
}
