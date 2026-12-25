/**
 * What a recap's story tells beyond the totals, worked out from the plays of
 * the period alone: the longest stretch without a break, the song played most
 * in one day, comebacks, bookends, repeats, the album heard most deeply, and
 * a song to play under the slides of an artist.
 *
 * Pure, so `tests/e2e/story-facts.test.mjs` runs it as it is;
 * `server/story.ts` reads the plays and hands them in.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/**
 * The longest silence inside one session: the next play starting more than
 * this after the last one ended starts another.
 */
export const SESSION_GAP_MS = 15 * MINUTE_MS;
/** A play whose length was not kept counts as this long. */
const ASSUMED_SECONDS = 180;
/** An artist is back after this long without a play. */
export const COMEBACK_MS = 365 * DAY_MS;
/** A back-to-back run of one song is worth naming at this many plays. */
const LOOP_PLAYS = 3;

export interface StoryPlay {
	songId: string;
	playedAt: number;
	title: string | null;
	artist: string | null;
	artistId: string | null;
	album: string | null;
	albumId: string | null;
	coverArt: string | null;
	duration: number | null;
}

export interface StorySong {
	id: string;
	title: string;
	artist: string | null;
	albumId: string | null;
	coverArt: string | null;
}

export interface StoryAlbum {
	id: string;
	name: string;
	artist: string | null;
	coverArt: string | null;
	/** Distinct songs from the album played in the period. */
	tracks: number;
	plays: number;
}

export interface StoryFacts {
	/** The longest run of plays with no gap over `SESSION_GAP_MS`, where it is three plays or more. */
	session: { from: number; to: number; plays: number; seconds: number; artist: string | null; artistKey: string | null } | null;
	/** Runs of plays with no gap over `SESSION_GAP_MS`, every length. */
	sessionCount: number;
	sessionAverageSeconds: number;
	/** The song played most within one UTC day, where it is three plays or more. */
	repeat: (StorySong & { day: number; plays: number }) | null;
	/** The longest run of one song played back to back inside a session. */
	loop: (StorySong & { plays: number; from: number }) | null;
	/** The album with the most different songs heard in the period, where it has two or more. */
	album: StoryAlbum | null;
	/** How many plays repeated a song already heard in the period, and how many songs were heard once. */
	repeats: { repeatedPlays: number; share: number; once: number } | null;
	/** The first and last plays of the period. */
	opening: (StorySong & { playedAt: number }) | null;
	closing: (StorySong & { playedAt: number }) | null;
	/** Each artist's most played song, by the key the stats group artists by. */
	songs: Record<string, StorySong>;
}

/** Artists are grouped by id where the server gave one, by name otherwise, as in `listeningStats`. */
export const artistKey = (play: { artistId: string | null; artist: string | null }) => play.artistId ?? play.artist ?? '';

const songOf = (play: StoryPlay): StorySong => ({
	id: play.songId,
	title: play.title ?? 'Unknown title',
	artist: play.artist,
	albumId: play.albumId,
	coverArt: play.coverArt
});

/** The facts, from the period's plays in the order they were played. */
export function storyFacts(plays: StoryPlay[]): StoryFacts {
	// The longest session, and every session's count and length.
	let session: StoryFacts['session'] = null;
	let sessionCount = 0;
	let sessionSeconds = 0;
	let loop: StoryFacts['loop'] = null;
	let loopPlays = 0;
	let loopFrom = 0;
	let start = 0;
	let seconds = 0;
	const close = (end: number) => {
		const run = plays.slice(start, end);
		if (run.length === 0) return;
		sessionCount++;
		sessionSeconds += seconds;
		if (run.length >= 3 && (session === null || seconds > session.seconds)) {
			const counts = new Map<string, { name: string; plays: number }>();
			for (const play of run) {
				const key = artistKey(play);
				if (!key || !play.artist) continue;
				const held = counts.get(key);
				if (held) held.plays++;
				else counts.set(key, { name: play.artist, plays: 1 });
			}
			let most: [string, { name: string; plays: number }] | null = null;
			for (const entry of counts) if (most === null || entry[1].plays > most[1].plays) most = entry;
			const last = run[run.length - 1];
			session = {
				from: run[0].playedAt,
				to: last.playedAt + (last.duration ?? ASSUMED_SECONDS) * 1000,
				plays: run.length,
				seconds,
				artist: most?.[1].name ?? null,
				artistKey: most?.[0] ?? null
			};
		}
	};
	plays.forEach((play, i) => {
		let broken = false;
		if (i > 0) {
			const before = plays[i - 1];
			const ended = before.playedAt + (before.duration ?? ASSUMED_SECONDS) * 1000;
			broken = play.playedAt - ended > SESSION_GAP_MS;
			if (broken) {
				close(i);
				start = i;
				seconds = 0;
			}
		}
		seconds += play.duration ?? ASSUMED_SECONDS;
		if (i === 0 || broken || plays[i - 1].songId !== play.songId) {
			loopPlays = 1;
			loopFrom = play.playedAt;
		} else {
			loopPlays++;
		}
		if (loopPlays >= LOOP_PLAYS && (loop === null || loopPlays > loop.plays)) {
			loop = { ...songOf(play), plays: loopPlays, from: loopFrom };
		}
	});
	if (plays.length > 0) close(plays.length);

	// The song on repeat, each artist's most played song, the album heard
	// most deeply, repeats, and each song's total.
	const daily = new Map<string, { play: StoryPlay; day: number; plays: number }>();
	const perArtist = new Map<string, Map<string, { play: StoryPlay; plays: number }>>();
	const perSong = new Map<string, number>();
	const albums = new Map<string, { album: StoryAlbum; songs: Set<string> }>();
	for (const play of plays) {
		const day = Math.floor(play.playedAt / DAY_MS) * DAY_MS;
		const at = `${day}\u0000${play.songId}`;
		const held = daily.get(at);
		if (held) held.plays++;
		else daily.set(at, { play, day, plays: 1 });

		perSong.set(play.songId, (perSong.get(play.songId) ?? 0) + 1);

		const key = artistKey(play);
		if (key) {
			const songs = perArtist.get(key) ?? new Map<string, { play: StoryPlay; plays: number }>();
			perArtist.set(key, songs);
			const song = songs.get(play.songId);
			if (song) song.plays++;
			else songs.set(play.songId, { play, plays: 1 });
		}

		if (play.albumId) {
			const album = albums.get(play.albumId) ?? {
				album: {
					id: play.albumId,
					name: 'Unknown album',
					artist: null,
					coverArt: null,
					tracks: 0,
					plays: 0
				},
				songs: new Set<string>()
			};
			albums.set(play.albumId, album);
			if (album.album.name === 'Unknown album' && play.album) album.album.name = play.album;
			album.songs.add(play.songId);
			album.album.plays++;
			if (album.album.artist === null && play.artist) album.album.artist = play.artist;
			if (album.album.coverArt === null && play.coverArt) album.album.coverArt = play.coverArt;
		}
	}
	let repeat: StoryFacts['repeat'] = null;
	for (const { play, day, plays: count } of daily.values()) {
		if (count >= 3 && (repeat === null || count > repeat.plays)) repeat = { ...songOf(play), day, plays: count };
	}
	let album: StoryFacts['album'] = null;
	for (const { album: held, songs: inAlbum } of albums.values()) {
		held.tracks = inAlbum.size;
		if (held.tracks < 2) continue;
		if (
			album === null ||
			held.tracks > album.tracks ||
			(held.tracks === album.tracks && held.plays > album.plays) ||
			(held.tracks === album.tracks && held.plays === album.plays && held.name.localeCompare(album.name) < 0)
		) {
			album = held;
		}
	}
	let once = 0;
	for (const count of perSong.values()) if (count === 1) once++;
	const repeatedPlays = plays.length - perSong.size;
	const repeats: StoryFacts['repeats'] = plays.length > 0 ? { repeatedPlays, share: repeatedPlays / plays.length, once } : null;
	const songs: Record<string, StorySong> = {};
	for (const [key, ranked] of perArtist) {
		let best: { play: StoryPlay; plays: number } | null = null;
		for (const entry of ranked.values()) if (best === null || entry.plays > best.plays) best = entry;
		if (best) songs[key] = songOf(best.play);
	}
	const opening = plays.length > 0 ? { ...songOf(plays[0]), playedAt: plays[0].playedAt } : null;
	const closing = plays.length > 0 ? { ...songOf(plays[plays.length - 1]), playedAt: plays[plays.length - 1].playedAt } : null;
	return {
		session,
		sessionCount,
		sessionAverageSeconds: sessionCount > 0 ? Math.round(sessionSeconds / sessionCount) : 0,
		repeat,
		loop,
		album,
		repeats,
		opening,
		closing,
		songs
	};
}

export interface Comeback {
	key: string;
	name: string;
	id: string | null;
	coverArt: string | null;
	/** Days between the last play before the period and the first in it. */
	away: number;
	plays: number;
}

/**
 * Artists played in the period whose play before it was a year or more
 * earlier, the longest away first. One never played before is new, not back.
 */
export function comebacks(
	inPeriod: { key: string; name: string; id: string | null; coverArt: string | null; first: number; plays: number }[],
	lastBefore: Map<string, number>,
	limit = 5
): Comeback[] {
	return inPeriod
		.flatMap((artist) => {
			const last = lastBefore.get(artist.key);
			if (last === undefined || artist.first - last < COMEBACK_MS) return [];
			return [{ key: artist.key, name: artist.name, id: artist.id, coverArt: artist.coverArt, away: Math.floor((artist.first - last) / DAY_MS), plays: artist.plays }];
		})
		.sort((a, b) => b.away - a.away || b.plays - a.plays)
		.slice(0, limit);
}
