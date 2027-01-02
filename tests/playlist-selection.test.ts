import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describedDraft,
  describedTrackIds,
  maxPlaylistTracks,
  repeatedSongIds,
  scannedDraft,
  selectedTrackIds,
} from '../lib/playlist-selection.ts';
import type { DraftSong, ScanItem } from '../types/index.ts';

function scan(id: string, tracks: string[], excludedTrackIds: string[] = []): ScanItem {
  return {
    id,
    file: new File(['cover'], `${id}.png`, { type: 'image/png' }),
    previewUrl: `blob:${id}`,
    status: 'confirmed',
    candidates: [],
    message: '',
    excludedTrackIds,
    album: {
      id,
      service: 'spotify',
      title: id,
      artist: 'Test artist',
      artworkUrl: null,
      url: null,
      tracks: tracks.map((trackId) => ({
        id: trackId,
        title: trackId,
        artist: 'Test artist',
        durationMs: null,
        url: null,
      })),
    },
  };
}

test('keeps album and track order while including repeated canonical tracks only once', () => {
  const first = scan('first', ['b', 'a']);
  const second = scan('second', ['a', 'c']);
  assert.deepEqual(selectedTrackIds([first, second]), ['b', 'a', 'c']);
  assert.deepEqual(selectedTrackIds([second, first]), ['a', 'c', 'b']);
});

test('exclusions apply to their album without suppressing an included occurrence elsewhere', () => {
  const first = scan('first', ['a', 'b'], ['a', 'unknown']);
  const second = scan('second', ['a', 'c']);
  assert.deepEqual(selectedTrackIds([first, second]), ['b', 'a', 'c']);
  second.excludedTrackIds = ['a'];
  assert.deepEqual(selectedTrackIds([first, second]), ['b', 'c']);
});

test('ignores unconfirmed matches and absent albums, and permits excluding every track', () => {
  const review = scan('review', ['unconfirmed']);
  review.status = 'review';
  const missing = scan('missing', ['absent']);
  missing.album = null;
  const excluded = scan('excluded', ['a', 'b'], ['a', 'b']);
  assert.deepEqual(selectedTrackIds([review, missing, excluded]), []);
});

function trackIdsUpTo(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `t${index}`);
}

test('an empty photo draft has nothing to make', () => {
  assert.deepEqual(scannedDraft([]), {
    trackIds: [],
    hasDraft: false,
    ready: false,
    tally: 0,
    help: 'Add album photos to start your mix.',
  });
});

test('a photo still under review keeps the draft from being ready', () => {
  const review = scan('review', ['b']);
  review.status = 'review';
  const draft = scannedDraft([scan('confirmed', ['a']), review]);
  assert.equal(draft.hasDraft, true);
  assert.equal(draft.ready, false);
  assert.equal(draft.tally, 1);
  assert.equal(draft.help, 'Review every album before creating your playlist.');
});

test('confirmed albums are counted and ready to make', () => {
  const draft = scannedDraft([scan('first', ['a', 'b']), scan('second', ['c'])]);
  assert.deepEqual(draft.trackIds, ['a', 'b', 'c']);
  assert.equal(draft.ready, true);
  assert.equal(draft.tally, 2);
  assert.equal(draft.help, 'Your albums, in your order. Ready when you are.');
});

test('confirmed albums with no tracks chosen are not ready', () => {
  const draft = scannedDraft([scan('excluded', ['a', 'b'], ['a', 'b'])]);
  assert.equal(draft.hasDraft, true);
  assert.equal(draft.ready, false);
  assert.equal(draft.help, 'Choose at least one track from your albums to create a playlist.');
});

test('a draft over the track limit is not ready, and one at the limit is', () => {
  const over = scannedDraft([scan('long', trackIdsUpTo(maxPlaylistTracks + 1))]);
  assert.equal(over.ready, false);

  assert.equal(
    over.help,
    'Choose 500 tracks or fewer. Open an album’s track list to deselect songs.',
  );

  assert.equal(scannedDraft([scan('full', trackIdsUpTo(maxPlaylistTracks))]).ready, true);
});

test('existing scans without exclusions include their canonical tracks', () => {
  const item = scan('existing', ['a', 'b']);
  delete item.excludedTrackIds;
  assert.deepEqual(selectedTrackIds([item]), ['a', 'b']);
});

function song(id: string, trackId: string | null): DraftSong {
  const proposal = { artist: 'Test artist', title: id };
  if (!trackId) return { id, proposal, status: 'not_found', track: null };
  const track = { id: trackId, title: id, artist: 'Test artist', durationMs: null, url: null };

  return { id, proposal, status: 'found', track };
}

test('described songs keep their order, skip songs not found and include a track only once', () => {
  const songs = [song('one', 'b'), song('missing', null), song('two', 'a'), song('again', 'b')];
  assert.deepEqual(describedTrackIds(songs), ['b', 'a']);
  assert.deepEqual(describedTrackIds([]), []);
});

test('a song is repeated when an earlier song already has its track', () => {
  const songs = [song('one', 'b'), song('missing', null), song('two', 'a'), song('again', 'b')];
  assert.deepEqual(repeatedSongIds(songs), new Set(['again']));
  assert.deepEqual(repeatedSongIds([song('one', 'a'), song('two', 'b')]), new Set());
});

test('an empty described draft has nothing to make', () => {
  assert.deepEqual(describedDraft([], [], false), {
    trackIds: [],
    hasDraft: false,
    ready: false,
    tally: 0,
    help: 'Describe what you want to hear to get song suggestions.',
    repeated: new Set(),
  });
});

test('missed suggestions alone still make a draft to review', () => {
  const draft = describedDraft([], [song('missed', null)], false);
  assert.equal(draft.hasDraft, true);
  assert.equal(draft.ready, false);
  assert.equal(draft.help, 'Search for a missed suggestion, or describe it differently.');
});

test('a draft is not ready while new suggestions are coming', () => {
  const songs = [song('one', 'a')];
  const describing = describedDraft(songs, [], true);
  assert.equal(describing.ready, false);
  assert.equal(describing.help, 'Picking songs for your description…');
  const described = describedDraft(songs, [], false);
  assert.equal(described.ready, true);
  assert.equal(described.help, 'Your songs, in this order. Ready when you are.');
});

test('songs without a track and repeated tracks are both counted to fix', () => {
  const songs = [song('one', 'a'), song('missing', null), song('again', 'a')];
  const draft = describedDraft(songs, [], false);
  assert.equal(draft.tally, 2);
  assert.deepEqual(draft.repeated, new Set(['again']));
  assert.equal(draft.ready, false);
  assert.equal(draft.help, 'Search for or remove the 2 marked songs.');

  assert.equal(
    describedDraft([song('one', 'a'), song('missing', null)], [], false).help,
    'Search for or remove the marked song.',
  );
});
