/**
 * What a recap's story tells beyond the totals (`lib/story-facts.ts`): the
 * longest session and every session, the song on repeat, back-to-back loops,
 * deep albums, repeats, bookends, comebacks, and each artist's song.
 *
 *   node --test tests/e2e/story-facts.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const typescript = Boolean(process.features.typescript);
const skip = typescript ? false : `Node ${process.version} does not strip TypeScript types (22.18 and later do)`;
const { storyFacts, comebacks, SESSION_GAP_MS } = typescript ? await import('../../src/lib/story-facts.ts') : {};

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const T = Date.UTC(2026, 6, 11, 12);

/** A play of `song` by `artist` at `at`, three minutes long, on `album` unless given none. */
const play = (song, artist, at, duration = 180, albumId = null) => ({
	songId: song,
	playedAt: at,
	title: `Title ${song}`,
	artist: `Name ${artist}`,
	artistId: artist,
	album: albumId ? `Album ${albumId}` : null,
	albumId,
	coverArt: null,
	duration
});

describe('the story of a period', { skip }, () => {
	test('names the longest run of plays with no gap past the limit, and its artist', () => {
		const plays = [
			// Three plays back to back: 9 minutes.
			play('a', 'x', T),
			play('b', 'x', T + 3 * MINUTE_MS),
			play('c', 'y', T + 6 * MINUTE_MS),
			// A gap past the limit, then four plays with gaps just inside it: 12 minutes of music.
			play('a', 'y', T + 9 * MINUTE_MS + SESSION_GAP_MS + MINUTE_MS),
			...[1, 2, 3].map((n) => play('d', 'y', T + 9 * MINUTE_MS + SESSION_GAP_MS + MINUTE_MS + n * (3 * MINUTE_MS + SESSION_GAP_MS)))
		];
		const { session } = storyFacts(plays);
		assert.equal(session.plays, 4);
		assert.equal(session.seconds, 4 * 180);
		assert.equal(session.from, plays[3].playedAt);
		assert.equal(session.artist, 'Name y');
		assert.equal(session.artistKey, 'y');
	});

	test('has no session or song on repeat under three plays, and counts both sessions', () => {
		const facts = storyFacts([play('a', 'x', T), play('a', 'x', T + 3 * MINUTE_MS)]);
		assert.equal(facts.session, null);
		assert.equal(facts.repeat, null);
		assert.equal(facts.sessionCount, 1);
		assert.equal(facts.sessionAverageSeconds, 360);
		assert.equal(facts.loop, null);
		assert.deepEqual(storyFacts([]), {
			session: null,
			sessionCount: 0,
			sessionAverageSeconds: 0,
			repeat: null,
			loop: null,
			album: null,
			repeats: null,
			opening: null,
			closing: null,
			songs: {}
		});
	});

	test('names a song played three times in a row in one session, and not across a break', () => {
		const plays = [
			play('loop', 'x', T),
			play('loop', 'x', T + 3 * MINUTE_MS),
			play('loop', 'x', T + 6 * MINUTE_MS),
			// A gap starts another session, so this is not a run of four.
			play('loop', 'x', T + 9 * MINUTE_MS + SESSION_GAP_MS + MINUTE_MS)
		];
		const { loop, sessionCount, session, sessionAverageSeconds } = storyFacts(plays);
		assert.equal(loop.id, 'loop');
		assert.equal(loop.plays, 3);
		assert.equal(loop.from, T);
		assert.equal(sessionCount, 2);
		assert.equal(session.plays, 3);
		// 9 minutes over the first session and 3 over the second.
		assert.equal(sessionAverageSeconds, 360);
	});

	test('finds the album with the most different songs, repeats, and the first and last plays', () => {
		const plays = [
			play('one', 'x', T, 180, 'al1'),
			play('two', 'x', T + 4 * MINUTE_MS, 180, 'al1'),
			play('three', 'x', T + 8 * MINUTE_MS, 180, 'al2'),
			play('one', 'x', T + 12 * MINUTE_MS, 180, 'al1')
		];
		const { album, repeats, opening, closing } = storyFacts(plays);
		assert.equal(album.id, 'al1');
		assert.equal(album.name, 'Album al1');
		assert.equal(album.tracks, 2);
		assert.equal(album.plays, 3);
		assert.deepEqual(repeats, { repeatedPlays: 1, share: 0.25, once: 2 });
		assert.equal(opening.id, 'one');
		assert.equal(opening.playedAt, T);
		assert.equal(closing.id, 'one');
		assert.equal(closing.playedAt, T + 12 * MINUTE_MS);
	});

	test("finds the song played most in one day, and each artist's most played song", () => {
		const plays = [
			...[0, 1, 2, 3].map((n) => play('loop', 'x', T + n * DAY_MS)),
			...[0, 1, 2].map((n) => play('loop', 'x', T + 2 * DAY_MS + (n + 1) * 10 * MINUTE_MS)),
			...[0, 1].map((n) => play('other', 'x', T + 5 * DAY_MS + n * 4 * MINUTE_MS)),
			play('solo', 'z', T + 6 * DAY_MS)
		];
		const { repeat, songs } = storyFacts(plays);
		assert.equal(repeat.id, 'loop');
		assert.equal(repeat.plays, 4, 'the plays of its busiest day, not of the period');
		assert.equal(repeat.day, Date.UTC(2026, 6, 13));
		assert.equal(songs.x.id, 'loop');
		assert.equal(songs.z.id, 'solo');
	});

	test('calls an artist back after a year away, and one never played before new and not back', () => {
		const from = Date.UTC(2026, 0, 1);
		const inPeriod = [
			{ key: 'gone', name: 'Gone', id: 'gone', coverArt: null, first: from + DAY_MS, plays: 3 },
			{ key: 'recent', name: 'Recent', id: 'recent', coverArt: null, first: from + DAY_MS, plays: 9 },
			{ key: 'fresh', name: 'Fresh', id: 'fresh', coverArt: null, first: from + DAY_MS, plays: 5 }
		];
		const last = new Map([
			['gone', from - 500 * DAY_MS],
			['recent', from - 200 * DAY_MS]
		]);
		const back = comebacks(inPeriod, last);
		assert.deepEqual(back.map((artist) => [artist.key, artist.away]), [['gone', 501]]);
	});
});
