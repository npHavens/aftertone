import Link from 'next/link';
import type { ReactNode } from 'react';

export type SitePage = 'playlists' | 'liner-notes';

// The wordmark and the links between Aftertone's pages. children go at the far end, such as the
// connection indicator.
export function SiteHeader({ current, children }: { current: SitePage; children?: ReactNode }) {
  return (
    <header className="site-header">
      <Link className="wordmark" href="/" aria-label="Aftertone home">
        aftertone<span className="wordmark-dot">▦</span>
      </Link>
      <span className="header-note">Good music. Second life.</span>
      <nav className="site-nav" aria-label="Aftertone">
        <Link href="/" aria-current={current === 'playlists' ? 'page' : undefined}>
          Playlists
        </Link>
        <Link href="/liner-notes" aria-current={current === 'liner-notes' ? 'page' : undefined}>
          Liner notes
        </Link>
      </nav>
      {children}
    </header>
  );
}
