/**
 * The facts a recap's story adds to `listeningStats`, read from the history
 * table alone; the working out is in `lib/story-facts.ts`.
 */
import { store } from './db';
import { comebacks, storyFacts, type Comeback, type StoryFacts, type StoryPlay } from '#lib/story-facts.ts';

/**
 * The most plays of a period read. A year of a heavy listener is around
 * 20,000; past this the story is told from the first ones.
 */
const MAX_PLAYS = 200_000;

export interface Story extends StoryFacts {
	comebacks: Comeback[];
}

export async function storyOf(accountId: string, from: number, to: number): Promise<Story> {
	const database = await store();
	const artistKey = 'COALESCE(artist_id, artist)';
	const [rows, artists, earlier] = await Promise.all([
		database.all<{
			song_id: string;
			played_at: number;
			title: string | null;
			artist: string | null;
			artist_id: string | null;
			album: string | null;
			album_id: string | null;
			cover_art: string | null;
			duration: number | null;
		}>(
			`SELECT song_id, played_at, title, artist, artist_id, album, album_id, cover_art, duration FROM plays
			 WHERE account_id = ? AND played_at >= ? AND played_at < ? ORDER BY played_at LIMIT ${MAX_PLAYS}`,
			accountId,
			from,
			to
		),
		database.all<{ key: string; name: string; id: string | null; cover: string | null; first: number; plays: number }>(
			`SELECT ${artistKey} AS key, MAX(artist) AS name, MAX(artist_id) AS id, MAX(cover_art) AS cover,
			        MIN(played_at) AS first, COUNT(*) AS plays
			 FROM plays WHERE account_id = ? AND played_at >= ? AND played_at < ? AND artist IS NOT NULL
			 GROUP BY ${artistKey}`,
			accountId,
			from,
			to
		),
		database.all<{ key: string; last: number }>(
			`SELECT ${artistKey} AS key, MAX(played_at) AS last FROM plays
			 WHERE account_id = ? AND played_at < ? AND artist IS NOT NULL GROUP BY ${artistKey}`,
			accountId,
			from
		)
	]);
	const plays: StoryPlay[] = rows.map((row) => ({
		songId: row.song_id,
		playedAt: Number(row.played_at),
		title: row.title,
		artist: row.artist,
		artistId: row.artist_id,
		album: row.album,
		albumId: row.album_id,
		coverArt: row.cover_art,
		duration: row.duration === null ? null : Number(row.duration)
	}));
	return {
		...storyFacts(plays),
		comebacks: comebacks(
			artists.map((row) => ({ key: row.key, name: row.name, id: row.id, coverArt: row.cover, first: Number(row.first), plays: Number(row.plays) })),
			new Map(earlier.map((row) => [row.key, Number(row.last)]))
		)
	};
}
