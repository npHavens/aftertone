import type { DraftSong, PlaylistDraft, ProviderAlbum, ScanItem } from '../types/index';

// Mirrors max_length on Playlist.trackIds in backend/app/main.py; change both together.
export const maxPlaylistTracks = 500;

// A draft as these functions work it out. The hooks add its reset.
type DraftState = Omit<PlaylistDraft, 'reset'>;

// The album of a photo the user has confirmed, or null while the photo still needs review.
export function confirmedAlbum(item: ScanItem): ProviderAlbum | null {
  return item.status === 'confirmed' ? item.album : null;
}

export function selectedTrackIds(items: ScanItem[]): string[] {
  const selected = new Set<string>();

  for (const item of items) {
    const album = confirmedAlbum(item);
    if (!album) continue;
    const excluded = new Set(item.excludedTrackIds ?? []);

    for (const track of album.tracks) {
      if (!excluded.has(track.id)) selected.add(track.id);
    }
  }

  return [...selected];
}

export function describedTrackIds(songs: DraftSong[]): string[] {
  const found = songs.flatMap((song) => (song.track ? [song.track.id] : []));

  return [...new Set(found)];
}

// Songs whose track an earlier song already has. A playlist holds each track once, so the
// user removes these or finds another match before publishing.
export function repeatedSongIds(songs: DraftSong[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();

  for (const song of songs) {
    if (!song.track) continue;
    if (seen.has(song.track.id)) repeated.add(song.id);
    seen.add(song.track.id);
  }

  return repeated;
}

// The music service takes a playlist once nothing is left to review and it has at least one
// track and no more than it allows.
function canMake(unresolved: boolean, trackCount: number): boolean {
  return !unresolved && trackCount > 0 && trackCount <= maxPlaylistTracks;
}

// The help sentences live with the drafts, not in the page's per-tab copy, because they depend
// on what's in the draft.
function scannedHelp(
  ready: boolean,
  unresolved: boolean,
  albumCount: number,
  trackCount: number,
): string {
  if (ready) return 'Your albums, in your order. Ready when you are.';
  if (trackCount > maxPlaylistTracks)
    return `Choose ${maxPlaylistTracks} tracks or fewer. Open an album’s track list to deselect songs.`;
  if (unresolved) return 'Review every album before creating your playlist.';
  if (albumCount) return 'Choose at least one track from your albums to create a playlist.';

  return 'Add album photos to start your mix.';
}

export function scannedDraft(items: ScanItem[]): DraftState {
  const trackIds = selectedTrackIds(items);
  const albumCount = items.filter((item) => confirmedAlbum(item)).length;
  // Some photo still needs its album confirmed, or removing.
  const unresolved = items.some((item) => item.status !== 'confirmed');
  const ready = canMake(unresolved, trackIds.length);

  return {
    trackIds,
    hasDraft: !!items.length,
    ready,
    tally: albumCount,
    help: scannedHelp(ready, unresolved, albumCount, trackIds.length),
  };
}

function describedHelp(
  describing: boolean,
  songCount: number,
  missedCount: number,
  toFix: number,
): string {
  if (describing) return 'Picking songs for your description…';
  if (!songCount && missedCount)
    return 'Search for a missed suggestion, or describe it differently.';
  if (!songCount) return 'Describe what you want to hear to get song suggestions.';
  if (toFix === 1) return 'Search for or remove the marked song.';
  if (toFix) return `Search for or remove the ${toFix} marked songs.`;

  return 'Your songs, in this order. Ready when you are.';
}

// repeated is returned too, for marking those songs in the list.
export function describedDraft(
  songs: DraftSong[],
  missed: DraftSong[],
  describing: boolean,
): DraftState & { repeated: Set<string> } {
  const trackIds = describedTrackIds(songs);
  // Songs without a track, or whose track an earlier song has, can't go into the playlist.
  const repeated = repeatedSongIds(songs);
  const toFix = songs.filter((song) => !song.track).length + repeated.size;
  // Suggestions are still coming, none were found yet, or some songs need fixing.
  const unresolved = describing || toFix > 0 || !songs.length;

  return {
    trackIds,
    // Missed suggestions alone still make a review to finish.
    hasDraft: !!songs.length || !!missed.length,
    ready: canMake(unresolved, trackIds.length),
    tally: toFix,
    help: describedHelp(describing, songs.length, missed.length, toFix),
    repeated,
  };
}
