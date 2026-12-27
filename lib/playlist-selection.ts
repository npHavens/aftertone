import type { DraftSong, ScanItem } from '../types/index';

export function selectedTrackIds(items: ScanItem[]): string[] {
  const selected = new Set<string>();

  for (const item of items) {
    if (item.status !== 'confirmed' || !item.album) continue;
    const excluded = new Set(item.excludedTrackIds ?? []);

    for (const track of item.album.tracks) {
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
