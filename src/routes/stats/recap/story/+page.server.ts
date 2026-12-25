import type { PageServerLoad } from './$types';
import { listeningStats } from '#lib/server/history.ts';
import { storyOf } from '#lib/server/story.ts';
import { recapRange } from '#lib/recap-range.ts';
import type { StorySong } from '#lib/story-facts.ts';

/**
 * A recap told as a story: full-screen slides of the same period as the
 * recap page (`recap-range.ts`), each with a song from it playing under it.
 * Read from this server's database alone.
 */
export const load: PageServerLoad = async ({ locals, url }) => {
	const accountId = locals.session!.account.id;
	const now = Date.now();
	const range = recapRange(url.searchParams, now);
	const [stats, story] = await Promise.all([listeningStats(accountId, range.from, range.before, range.to), storyOf(accountId, range.from, range.to)]);

	// Only the songs a slide plays: the top five artists', the first new
	// artist's, each comeback's and the longest session's artist's, by the key
	// the stats group artists by.
	const keys = [
		...(story.session?.artistKey ? [story.session.artistKey] : []),
		...stats.topArtists.slice(0, 5).map((artist) => artist.id ?? artist.name),
		...stats.newArtists.slice(0, 1).map((artist) => artist.id ?? artist.name),
		...story.comebacks.map((artist) => artist.key)
	];
	const songs: Record<string, StorySong> = {};
	for (const key of keys) if (story.songs[key]) songs[key] = story.songs[key];

	return {
		kind: range.kind,
		year: range.year,
		month: range.month,
		from: range.from,
		to: range.to,
		query: range.query,
		stats,
		session: story.session,
		sessionCount: story.sessionCount,
		sessionAverageSeconds: story.sessionAverageSeconds,
		repeat: story.repeat,
		comebacks: story.comebacks,
		loop: story.loop,
		album: story.album,
		repeats: story.repeats,
		opening: story.opening,
		closing: story.closing,
		songs,
		now
	};
};
