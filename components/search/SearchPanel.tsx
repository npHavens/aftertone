'use client';
import type { CatalogSearch } from '@/hooks/useCatalogSearch';

type CatalogItem = { id: string; title: string; artist: string };

// The markup album and song search share. Escape or Close search cancels the request in flight
// itself, so the panel is usable again even if its owner keeps it mounted.
export function SearchPanel<Result extends CatalogItem>({
  id,
  heading,
  label,
  placeholder,
  maxLength,
  search,
  onQueryChange,
  loadingLabel = 'Loading…',
  onChoose,
  onClose,
}: {
  id: string;
  heading: string;
  label: string;
  placeholder?: string;
  maxLength: number;
  search: CatalogSearch<Result>;
  onQueryChange: (value: string) => void;
  // The Search button's label while a chosen result's details load.
  loadingLabel?: string;
  onChoose: (result: Result) => void;
  onClose: () => void;
}) {
  const { query, results, message, busy, loadingId } = search;

  function close() {
    search.cancel();
    onClose();
  }

  return (
    <section
      id={id}
      className="match-search"
      aria-labelledby={`${id}-heading`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        }
      }}
    >
      <div className="section-heading">
        <h4 id={`${id}-heading`}>{heading}</h4>
        <button className="text-button" onClick={close}>
          Close search
        </button>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void search.search(query);
        }}
      >
        <label>
          {label}
          <input
            autoFocus
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={placeholder}
            maxLength={maxLength}
            aria-controls={`${id}-results`}
            aria-describedby={`${id}-status`}
          />
        </label>
        <button className="button small" disabled={busy || !query.trim()}>
          {loadingId ? loadingLabel : busy ? 'Searching…' : 'Search'}
        </button>
      </form>
      <p id={`${id}-status`} role="status">
        {message}
      </p>
      <ul id={`${id}-results`} className="search-results" aria-busy={busy}>
        {results.map((result) => (
          <li key={result.id}>
            <span>
              <strong>{result.title}</strong>
              <small>{result.artist}</small>
            </span>
            <button
              className="button secondary small"
              disabled={busy}
              aria-label={`Choose ${result.title} by ${result.artist}`}
              onClick={() => onChoose(result)}
            >
              {loadingId === result.id ? 'Loading…' : 'Choose'}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
