'use client';
import { useRef } from 'react';

export type PlaylistSource = 'photos' | 'describe';

const sources: { id: PlaylistSource; label: string }[] = [
  { id: 'photos', label: 'Photos' },
  { id: 'describe', label: 'Describe' },
];

export function sourcePanelId(source: PlaylistSource) {
  return `source-${source}`;
}

export function sourceTabId(source: PlaylistSource) {
  return `source-${source}-tab`;
}

// Tabs for where the playlist comes from. Arrow keys move between them, as in the ARIA tabs
// pattern. While locked, only the selected tab stays usable, so focus isn't lost.
export function SourceTabs({
  source,
  locked,
  onChange,
}: {
  source: PlaylistSource;
  locked: boolean;
  onChange: (source: PlaylistSource) => void;
}) {
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  function moveFocus(index: number, key: string) {
    if (locked || (key !== 'ArrowLeft' && key !== 'ArrowRight')) return;
    const offset = key === 'ArrowRight' ? 1 : -1;
    const next = (index + offset + sources.length) % sources.length;
    onChange(sources[next].id);
    tabs.current[next]?.focus();
  }

  return (
    <div className="source-tabs" role="tablist" aria-label="Make a playlist from">
      {sources.map((item, index) => {
        const selected = item.id === source;

        return (
          <button
            key={item.id}
            ref={(element) => {
              tabs.current[index] = element;
            }}
            id={sourceTabId(item.id)}
            role="tab"
            aria-selected={selected}
            aria-controls={sourcePanelId(item.id)}
            tabIndex={selected ? 0 : -1}
            disabled={locked && !selected}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => moveFocus(index, event.key)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
