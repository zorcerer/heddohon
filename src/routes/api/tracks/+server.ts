import { json, error } from '@sveltejs/kit';
import { config } from '#lib/server/config.ts';
import type { RequestHandler } from './$types';
import { backendFor, UpstreamError } from '#lib/server/backends/index.ts';
import { mapLimited } from '#lib/server/backends/http.ts';
import { remembered } from '#lib/server/listings.ts';
import { albumDetail, albumsByArtist, folderDetail } from '#lib/server/details.ts';
import { refusedCredential, type LibraryContext } from '#lib/server/library.ts';
import { dailyMixes } from '#lib/server/mixes.ts';
import { soundIndex } from '#lib/server/analysis/results.ts';
import { soundAlikeMix } from '#lib/server/analysis/similar.ts';
import type { MixSeed, Song } from '#lib/types.ts';

type Source = 'album' | 'playlist' | 'artist' | 'genre' | 'folder' | 'starred' | 'random' | 'mix' | 'sound' | 'daily';

const SOURCES: Source[] = ['album', 'playlist', 'artist', 'genre', 'folder', 'starred', 'random', 'mix', 'sound', 'daily'];

/**
 * Albums one play of an artist reads, one upstream call each. Navidrome's
 * "Various Artists" can hold thousands, and every account can find its id.
 * 200 albums is several days of music.
 */
const MAX_ARTIST_ALBUMS = 200;
const MIX_SEEDS: MixSeed[] = ['song', 'album', 'artist'];

/**
 * Resolves a container to its tracks in play order, so "play this album" is
 * one request and not a page navigation. Called from click handlers.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	const session = locals.session;
	if (!session) error(401, 'Not signed in');

	const body = (await request.json().catch(() => null)) as {
		source?: unknown;
		id?: unknown;
		limit?: unknown;
		part?: unknown;
		of?: unknown;
	} | null;

	const source = body?.source;
	if (!SOURCES.includes(source as Source)) {
		error(400, `source must be one of ${SOURCES.join(', ')}`);
	}
	const id = typeof body?.id === 'string' && body.id.length < 256 ? body.id : null;
	const needsId = ['album', 'playlist', 'artist', 'genre', 'mix', 'sound', 'daily'].includes(source as Source);
	if (needsId && !id) {
		error(400, 'id is required for this source');
	}

	const backend = backendFor(session.account.backend);
	const cred = session.credential;
	// The album and artist reads go through the page caches (`details.ts`), so
	// "Play" on a page that has just loaded does not read the album again.
	const ctx: LibraryContext = { backend, credential: cred, accountId: session.account.id };

	try {
		let songs: Song[];
		// Set when the answer is part of the whole and the caller should ask for the rest.
		let more: boolean | undefined;
		switch (source) {
			case 'album':
				songs = (await albumDetail(ctx, id!)).songs;
				break;
			case 'playlist':
				songs = (await backend.getPlaylist(cred, id!)).songs;
				break;
			case 'artist': {
				// Every album by the artist, in release order, flattened.
				// `getArtistAlbums`, not `getArtist`: the same album list without the
				// biography and top songs, which on Subsonic are `getArtistInfo2`
				// (answered by Navidrome from Last.fm) and `getTopSongs`.
				const artistAlbums = await albumsByArtist(ctx, id!);
				// `part` splits the answer into the first album and the rest, so
				// playing starts after one album lookup. On Subsonic each album is
				// its own call, eight at a time: an artist with 40 albums was five
				// rounds of upstream calls before the first note. `/api/tracks` is
				// asked twice, and the album list is read once for each.
				const part = body?.part === 'first' || body?.part === 'rest' ? body.part : null;
				const chosen = (
					part === 'first'
						? artistAlbums.slice(0, 1)
						: part === 'rest'
							? artistAlbums.slice(1)
							: artistAlbums
				).slice(0, MAX_ARTIST_ALBUMS);
				if (part === 'first') more = artistAlbums.length > 1;
				// Bounded: this is one upstream call per album. Read past the details
				// cache: one play of an artist with 300 albums filled it and dropped
				// every other page's entries, for this account and others.
				const albums = await mapLimited(
					chosen,
					(album) => backend.getAlbum(cred, album.id).catch(() => null),
					undefined,
					request.signal
				);
				songs = albums.flatMap((album) => album?.songs ?? []);
				break;
			}
			case 'folder':
				if (!config().folders) error(404, 'Not found');
				// The tracks in the folder itself. Folders below it are not read: the
				// top of a library holds every one, one call each.
				songs = (await folderDetail(ctx, id!)).songs;
				break;
			case 'genre':
				// A sample: a whole genre on a large library is thousands of tracks.
				songs = await backend.getGenreSongs(cred, id!, 200);
				break;
			case 'mix': {
				// What the mix is made from: a song, an album or an artist.
				const of = body?.of;
				if (!MIX_SEEDS.includes(of as MixSeed)) error(400, `of must be one of ${MIX_SEEDS.join(', ')}`);
				// 100 tracks, about five hours. A mix is ranked by likeness to its
				// seed, so its tail is the least like it.
				songs = await backend.getInstantMix(cred, of as MixSeed, id!, 100);
				break;
			}
			// Songs that sound like this one, from sound analysis (#323). Empty
			// where the server does not analyse or the song is not measured.
			case 'sound': {
				const index = config().analysis ? soundIndex(session.account.backend) : null;
				const [seed] = index?.has(id!) ? await backend.getSongs(cred, [id!]) : [];
				songs = index && seed?.id === id ? await soundAlikeMix(index, (ids) => backend.getSongs(cred, ids), seed) : [];
				break;
			}
			// Today's daily mix by its place, 1 to 3; see `mixes.ts`.
			case 'daily': {
				const mix = (await dailyMixes(ctx)).find((entry) => String(entry.n) === id);
				if (!mix) error(404, 'There is no such mix today');
				songs = mix.songs;
				break;
			}
			case 'starred':
				songs = (await remembered({ accountId: session.account.id, credential: cred }, 'starred', () => backend.getStarred(cred))).songs;
				break;
			default: {
				const limit = typeof body?.limit === 'number' ? Math.min(200, Math.max(1, body.limit)) : 50;
				songs = await backend.getRandomSongs(cred, limit);
			}
		}
		return json(more === undefined ? { songs } : { songs, more });
	} catch (err) {
		await refusedCredential(locals, err);
		if (err instanceof UpstreamError) error(err.status === 404 ? 404 : 502, err.message);
		throw err;
	}
};
