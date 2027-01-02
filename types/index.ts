export type StreamingService = 'spotify' | 'apple-music';

export type ScanStatus = 'pending' | 'scanning' | 'done' | 'error';

export interface Track {
  id: string;
  number: number;
  title: string;
  durationSeconds: number;
}

export interface Album {
  id: string;
  title: string;
  artist: string;
  year: number;
  genre: string;
  coverUrl: string;
  tracks: Track[];
  totalDurationSeconds: number;
}

export interface ScannedCD {
  id: string;
  file: File;
  previewUrl: string;
  status: ScanStatus;
  album: Album | null;
  error: string | null;
}

export interface PlaylistState {
  scannedCDs: ScannedCD[];
  selectedService: StreamingService | null;
  isCreating: boolean;
  isSuccess: boolean;
}

// Real provider contracts. Legacy prototype types above are isolated from this flow.
// ProviderTrack and ProviderAlbum mirror the TypedDicts in backend/app/providers.py; change both together.
export interface ProviderTrack {
  id: string;
  title: string;
  artist: string;
  durationMs: number | null;
  url: string | null;
}

export interface ProviderAlbum {
  id: string;
  service: StreamingService;
  title: string;
  artist: string;
  artworkUrl: string | null;
  url: string | null;
  tracks: ProviderTrack[];
}

export interface Session {
  authenticated: boolean;
  sessionScope?: string;
  service: StreamingService | null;
  csrfToken: string;
  capabilities: { spotify: boolean; appleMusic: boolean; gemini: boolean; recognition: boolean };
  setupRequired: string[];
}

// Mirrors RecognitionResult in backend/app/main.py, which also sends an unread source field;
// change both together.
export interface RecognitionResult {
  outcome: 'needs_review' | 'unrecognized';
  candidates: ProviderAlbum[];
  selected: ProviderAlbum | null;
  evidence: string;
}

// Mirrors DescribedSong in backend/app/main.py; change both together. A song is not_found when
// the catalog had no matching track, and lookup_failed when the lookup itself failed, so it
// wasn't checked.
export type DescribedSong = { proposal: { artist: string; title: string } } & (
  { status: 'found'; track: ProviderTrack } | { status: 'not_found' | 'lookup_failed'; track: null }
);

// Mirrors DescribedSize in backend/app/main.py: the playlist sizes a user can ask for.
export type DescribedSize = 15 | 25 | 50;

// Mirrors DescribeResult in backend/app/main.py: the first songs found, up to the size asked
// for, and the checked suggestions that weren't found or couldn't be checked. rateLimited is
// true when the music service's rate limit stopped the lookups, and retryAfter is then how many
// seconds it asked to wait, if it said.
export interface DescribeResult {
  songs: DescribedSong[];
  missed: DescribedSong[];
  rateLimited: boolean;
  retryAfter: number | null;
}

// Mirrors SongMeaningResult in backend/app/main.py and the TypedDicts in backend/app/meaning.py;
// change them together. Every finding cites at least one source, numbered by source id.
// unsourced counts the findings left out because no source backed them.
export interface SongMeaning {
  song: { title: string; artist: string } | null;
  summary: string | null;
  findings: { kind: 'artist' | 'annotation' | 'other'; text: string; sources: number[] }[];
  sources: { id: number; title: string; domain: string | null; url: string }[];
  unsourced: number;
  overflow: number;
  // Google's HTML, shown only in a sandboxed frame and never parsed or trusted.
  searchSuggestions: string | null;
  listen:
    | { status: 'found'; track: ProviderTrack }
    | { status: 'not_found' | 'unchecked' | 'no_artist'; track: null }
    | null;
}

// A described song in the playlist being reviewed. The user can find a track or remove it.
export type DraftSong = DescribedSong & { id: string };

export interface ScanItem {
  id: string;
  file: File;
  previewUrl: string;
  status: 'queued' | 'processing' | 'review' | 'confirmed' | 'error';
  album: ProviderAlbum | null;
  candidates: ProviderAlbum[];
  message: string;
  excludedTrackIds?: string[];
}

// Mirrors Operation in backend/app/core.py; change both together.
export interface PlaylistOperation {
  id: string;
  status: 'completed' | 'needs_attention' | 'failed' | 'processing';
  playlistId?: string;
  // null when the music service didn't return a link.
  playlistUrl?: string | null;
  addedCount: number;
  code?: string;
  message?: string;
}
