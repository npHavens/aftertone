import Link from 'next/link';
import { serviceName } from '@/lib/utils';
import type { Session } from '@/types';

export type SitePage = 'playlists' | 'liner-notes';

// What the connection indicator says on each page before a service is connected.
const signedOutLabels: Record<SitePage, string> = {
  playlists: 'Your personal mixtape maker',
  'liner-notes': 'Not connected',
};

// The wordmark, the links between Aftertone's pages and the connection indicator.
export function SiteHeader({ current, session }: { current: SitePage; session: Session | null }) {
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
      <span className="connection-indicator">
        <span className={session?.authenticated ? 'status-light connected' : 'status-light'} />
        {session?.authenticated ? `${serviceName(session)} connected` : signedOutLabels[current]}
      </span>
    </header>
  );
}
