/**
 * Jellyfin adapter.
 *
 * Jellyfin issues a long-lived access token at login. The password is used
 * once and discarded, and the token is sealed and stored. Quick Connect ends
 * at the same token without a password.
 */
import { levelled, levelledMany } from '../analysis/results.ts';
import { upstreamFor } from '../config';
import {
	UpstreamError,
	assertSafeId,
	forwardRequestHeaders,
	mapLimited,
	readJson,
	upstreamFetch,
	upstreamUrl
} from './http';

/**
 * An id as a path segment. `encodeURIComponent` leaves `..` intact, which
 * `new URL()` resolves upward, so every interpolation also goes through the
 * guard.
 */
const seg = (id: string) => encodeURIComponent(assertSafeId(id));

/**
 * A genre id for the `GenreIds` query parameter, which Jellyfin reads as a
 * comma-separated list. Held to the GUID shape the server issues, so one
 * request cannot widen itself to several genres.
 */
function genreIdOf(id: string): string {
	if (!/^[0-9a-fA-F-]{32,36}$/.test(id)) throw new UpstreamError('Not found', 404, 'not_found');
	return id;
}
import type {
	MediaBackend,
	PlaybackReport,
	QuickConnect,
	StoredCredential,
	StreamRequest,
	UpstreamResponse
} from './types';
import type {
	Album,
	AlbumDetail,
	AlbumQuery,
	Artist,
	ArtistDetail,
	AudioQuality,
	ExternalLink,
	Folder,
	FolderRef,
	Genre,
	Playlist,
	PlaylistDetail,
	LyricLine,
	Lyrics,
	SearchResults,
	Song,
	StarKind
} from '#lib/types.ts';
import { randomUUID } from 'node:crypto';
import { APP_VERSION } from '../version';
import { zipStream, type ZipStreamEntry } from '../zipstream';

const CLIENT = 'Heddohon';
// From `package.json`. As a literal it had to be bumped by hand each release.
const CLIENT_VERSION = APP_VERSION;

/** Fields Jellyfin only returns when explicitly asked for. */
const ITEM_FIELDS = 'Genres,DateCreated,ChildCount,ParentId,PrimaryImageAspectRatio';
const SONG_FIELDS = `${ITEM_FIELDS},MediaSources`;

/** The parts of a user's `Policy` beyond playing, in words for an administrator (`accountRights`). */
const JELLYFIN_EXTRA_RIGHTS: readonly (readonly [string, string])[] = [
	['EnableContentDeletion', 'delete media'],
	['EnableContentDownloading', 'download'],
	['EnableRemoteControlOfOtherUsers', 'control other users\' players'],
	['EnableSharedDeviceControl', 'control shared devices'],
	['EnablePublicSharing', 'share'],
	['EnableCollectionManagement', 'manage collections'],
	['EnableSubtitleManagement', 'manage subtitles'],
	['EnableLyricManagement', 'manage lyrics'],
	['EnableLiveTvManagement', 'manage live TV']
];

function creds(cred: StoredCredential) {
	if (cred.kind !== 'jellyfin') throw new Error('Wrong credential kind for the Jellyfin backend');
	return cred;
}

/**
 * An item, refused as not found unless it is a `type`.
 *
 * Read on its own, before anything that lists by it. The lists take the id as
 * `ParentId`, `AlbumArtistIds` or `ArtistIds`, and Jellyfin answers any id it
 * can resolve: an album link made with a library's id listed every track in
 * the library. An id its list binder drops as malformed leaves the list
 * unfiltered, so `{"source":"artist","id":"x"}` read every album. Run in
 * parallel, the listing still ran after the item lookup had failed.
 */
async function itemOf(cred: StoredCredential, id: string, type: string): Promise<JellyfinItem> {
	const item = await call<JellyfinItem>(cred, `/Items/${seg(id)}`, { userId: creds(cred).userId, Fields: ITEM_FIELDS });
	if (item.Type !== type) throw new UpstreamError('Not found', 404, 'not_found');
	return item;
}

/**
 * Jellyfin identifies clients through this header. The device id is generated
 * per account at login and kept with the credential, so the server sees one
 * device and not a new one per request.
 */
function authHeader(deviceId: string, token?: string): string {
	const parts = [
		`Client="${CLIENT}"`,
		`Device="${CLIENT}"`,
		`DeviceId="${deviceId}"`,
		`Version="${CLIENT_VERSION}"`
	];
	if (token) parts.push(`Token="${token}"`);
	return `MediaBrowser ${parts.join(', ')}`;
}

function headersFor(cred: StoredCredential): Record<string, string> {
	const { token, deviceId } = creds(cred);
	return {
		authorization: authHeader(deviceId, token),
		accept: 'application/json'
	};
}

function base(): string {
	return upstreamFor('jellyfin').url;
}

/**
 * The container each transcoded codec is delivered in. Opus in Ogg and AAC in
 * ADTS are what Jellyfin produces for these and what browsers decode.
 */
const TRANSCODE_CONTAINERS: Record<'mp3' | 'opus' | 'aac', string> = {
	mp3: 'mp3',
	opus: 'ogg',
	aac: 'aac'
};

/**
 * Throws for an answer that is not a success. 403 is a token that works and a
 * request it may not make: Jellyfin 12.1.0 answers it to a change to another
 * user's playlist. It ends no session (`forbidden` on `UpstreamError`).
 */
function refused(response: Response): void {
	if (response.ok) return;
	if (response.status === 403) throw new UpstreamError('Not allowed', 403, 'forbidden');
	if (response.status === 404) throw new UpstreamError('Not found', 404, 'not_found');
	throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);
}

async function call<T>(
	cred: StoredCredential,
	path: string,
	params: Record<string, string | number | undefined> = {}
): Promise<T> {
	const response = await upstreamFetch(upstreamUrl(base(), path, params), {
		headers: headersFor(cred)
	});
	if (response.status === 401) {
		throw new UpstreamError('The Jellyfin session has expired. Please sign in again.', 401, 'auth');
	}
	refused(response);
	if (response.status === 204) return undefined as T;
	try {
		return (await readJson(response)) as T;
	} catch (err) {
		if (err instanceof UpstreamError) throw err;
		throw new UpstreamError('Jellyfin returned a response that was not JSON', 502, 'protocol');
	}
}

async function post(
	cred: StoredCredential,
	path: string,
	body?: unknown,
	params: Record<string, string | number | undefined> = {},
	method: 'POST' | 'DELETE' = 'POST'
): Promise<void> {
	const response = await upstreamFetch(upstreamUrl(base(), path, params), {
		method,
		headers: { ...headersFor(cred), 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (response.status === 401) {
		throw new UpstreamError('The Jellyfin session has expired. Please sign in again.', 401, 'auth');
	}
	refused(response);
	// Drain so the connection can be reused.
	await response.arrayBuffer().catch(() => undefined);
}

interface JellyfinItem {
	Id: string;
	Name?: string;
	/** Jellyfin's sort title, used by its own lists and smart playlist sorts. */
	SortName?: string;
	AlbumId?: string;
	Album?: string;
	AlbumArtist?: string;
	AlbumArtists?: { Id: string; Name: string }[];
	ArtistItems?: { Id: string; Name: string }[];
	Artists?: string[];
	RunTimeTicks?: number;
	IndexNumber?: number;
	ParentIndexNumber?: number;
	ProductionYear?: number;
	Genres?: string[];
	ImageTags?: Record<string, string>;
	AlbumPrimaryImageTag?: string;
	UserData?: { IsFavorite?: boolean; PlayCount?: number; PlaybackPositionTicks?: number; LastPlayedDate?: string };
	ChildCount?: number;
	DateCreated?: string;
	Overview?: string;
	/** With `Fields=ExternalUrls`: pages elsewhere, built from the provider ids. */
	ExternalUrls?: { Name?: string; Url?: string }[];
	/** On genres, with `Fields=ItemCounts`. */
	AlbumCount?: number;
	SongCount?: number;
	/** Track loudness correction in dB, from Jellyfin 10.9's normalisation scan. */
	NormalizationGain?: number;
	MediaSources?: JellyfinMediaSource[];
	Type?: string;
	IsFolder?: boolean;
	/** On a library from `/UserViews`: `music`, `movies` and so on. */
	CollectionType?: string;
	/** Present only on /Playlists/{id}/Items — identifies the entry, not the song. */
	PlaylistItemId?: string;
}

interface JellyfinMediaSource {
	Container?: string;
	Size?: number;
	Bitrate?: number;
	MediaStreams?: {
		Type?: string;
		Codec?: string;
		BitDepth?: number;
		SampleRate?: number;
		Channels?: number;
		BitRate?: number;
	}[];
}

/** Jellyfin measures time in 100-nanosecond ticks. */
const TICKS_PER_SECOND = 10_000_000;

function ticksToSeconds(ticks: number | undefined): number {
	return ticks ? Math.round(ticks / TICKS_PER_SECOND) : 0;
}

const LOSSLESS = new Set(['flac', 'alac', 'wav', 'aiff', 'ape', 'wavpack', 'dsd', 'pcm', 'truehd']);

function quality(item: JellyfinItem): AudioQuality {
	const source = item.MediaSources?.[0];
	const audio = source?.MediaStreams?.find((s) => s.Type === 'Audio');
	const format = (source?.Container ?? audio?.Codec ?? null)?.toLowerCase() ?? null;
	const codec = (audio?.Codec ?? format ?? '').toLowerCase();
	const lossless = LOSSLESS.has(codec) || LOSSLESS.has(format ?? '');
	const bitDepth = audio?.BitDepth ?? null;
	const sampleRateHz = audio?.SampleRate ?? null;
	const bitrate = audio?.BitRate ?? source?.Bitrate ?? null;
	return {
		format,
		// Jellyfin reports bits per second; the UI works in kbps.
		bitrateKbps: bitrate ? Math.round(bitrate / 1000) : null,
		bitDepth,
		sampleRateHz,
		channels: audio?.Channels ?? null,
		sizeBytes: source?.Size ?? null,
		lossless,
		highResolution: lossless && ((bitDepth ?? 16) > 16 || (sampleRateHz ?? 44100) > 48000)
	};
}

/**
 * Jellyfin's cover art belongs to an item id, not to an art id of its own. The
 * portable cover handle is `itemId`, optionally with an image tag.
 */
function coverHandle(item: JellyfinItem): string | null {
	if (item.ImageTags?.Primary) return `${item.Id}:${item.ImageTags.Primary}`;
	if (item.AlbumPrimaryImageTag && item.AlbumId) return `${item.AlbumId}:${item.AlbumPrimaryImageTag}`;
	if (item.AlbumId) return item.AlbumId;
	return item.Id;
}

function toBaseSong(item: JellyfinItem): Song {
	const artist = item.ArtistItems?.[0] ?? item.AlbumArtists?.[0];
	const created = item.DateCreated ? Date.parse(item.DateCreated) : NaN;
	const played = item.UserData?.LastPlayedDate ? Date.parse(item.UserData.LastPlayedDate) : NaN;
	return {
		id: item.Id,
		title: item.Name ?? 'Unknown title',
		sortName: typeof item.SortName === 'string' && item.SortName ? item.SortName : null,
		albumId: item.AlbumId ?? null,
		album: item.Album ?? null,
		artistId: artist?.Id ?? null,
		artist: item.Artists?.join(', ') ?? artist?.Name ?? null,
		albumArtist: item.AlbumArtist ?? null,
		duration: ticksToSeconds(item.RunTimeTicks),
		track: item.IndexNumber ?? null,
		disc: item.ParentIndexNumber ?? null,
		year: item.ProductionYear ?? null,
		genre: item.Genres?.[0] ?? null,
		coverArt: coverHandle(item),
		starred: Boolean(item.UserData?.IsFavorite),
		// Jellyfin records that an item is a favourite and not when, so the
		// favourites page offers no "recently starred" order here.
		starredAt: null,
		playCount: item.UserData?.PlayCount ?? null,
		rating: null,
		createdAt: Number.isFinite(created) ? created : null,
		lastPlayedAt: Number.isFinite(played) ? played : null,
		quality: quality(item),
		// Jellyfin 10.9 and later report one correction per track against its own
		// loudness target, and no peak.
		replayGain:
			typeof item.NormalizationGain === 'number'
				? { trackGain: item.NormalizationGain, albumGain: null, trackPeak: null, albumPeak: null }
				: null
	};
}

/** One song, levelled on its own. */
function toSong(item: JellyfinItem): Song {
	return levelled('jellyfin', toBaseSong(item));
}

/** A list of songs, with one batched loudness lookup. */
function toSongs(items: JellyfinItem[]): Song[] {
	return levelledMany('jellyfin', items.map(toBaseSong));
}

function toAlbum(item: JellyfinItem): Album {
	const artist = item.AlbumArtists?.[0] ?? item.ArtistItems?.[0];
	const created = item.DateCreated ? Date.parse(item.DateCreated) : NaN;
	return {
		id: item.Id,
		name: item.Name ?? 'Unknown album',
		artistId: artist?.Id ?? null,
		artist: item.AlbumArtist ?? artist?.Name ?? null,
		year: item.ProductionYear ?? null,
		genre: item.Genres?.[0] ?? null,
		songCount: item.ChildCount ?? null,
		duration: ticksToSeconds(item.RunTimeTicks) || null,
		coverArt: coverHandle(item),
		starred: Boolean(item.UserData?.IsFavorite),
		starredAt: null,
		rating: null,
		createdAt: Number.isFinite(created) ? created : null
	};
}

function toArtist(item: JellyfinItem): Artist {
	return {
		id: item.Id,
		name: item.Name ?? 'Unknown artist',
		albumCount: item.ChildCount ?? null,
		coverArt: coverHandle(item),
		starred: Boolean(item.UserData?.IsFavorite),
		starredAt: null
	};
}

function toPlaylist(item: JellyfinItem, access: PlaylistAccess): Playlist {
	const created = item.DateCreated ? Date.parse(item.DateCreated) : NaN;
	// Jellyfin reports no modification time for playlists, so the two dates are
	// the same.
	return {
		id: item.Id,
		name: item.Name ?? 'Untitled playlist',
		comment: item.Overview ?? null,
		songCount: item.ChildCount ?? null,
		duration: ticksToSeconds(item.RunTimeTicks) || null,
		coverArt: coverHandle(item),
		owner: null,
		...access,
		// Jellyfin fills no playlist itself.
		tracksEditable: access.editable,
		createdAt: Number.isFinite(created) ? created : null,
		changedAt: Number.isFinite(created) ? created : null
	};
}

type PlaylistAccess = Pick<Playlist, 'editable' | 'isPublic'>;

/**
 * Whether a playlist is this account's, and whether it is public, which
 * Jellyfin's listing does not say. Measured on Jellyfin 12.1.0:
 * `/Playlists/{id}/Users` answers the owner with the playlist's shares and
 * any other user with 403, and `/Playlists/{id}` holds `OpenAccess`, which a
 * new playlist has set. Each took 26ms on the test rig.
 *
 * Another user's playlist is listed only when it is public: an administrator
 * is not shown a private one. A server from before playlists could be shared
 * (10.9) answers 404 to the first; its playlists are each its user's own.
 */
async function playlistAccess(cred: StoredCredential, id: string): Promise<PlaylistAccess> {
	const key = accessKey(cred, id);
	const held = accessHeld.get(key);
	if (held && held.until > Date.now()) return held.access;
	let access: PlaylistAccess;
	try {
		await call(cred, `/Playlists/${seg(id)}/Users`);
		const detail = await call<{ OpenAccess?: boolean } | undefined>(cred, `/Playlists/${seg(id)}`);
		access = { editable: true, isPublic: detail?.OpenAccess === true };
	} catch (err) {
		if (!(err instanceof UpstreamError)) throw err;
		if (err.kind === 'forbidden') access = { editable: false, isPublic: true };
		else if (err.kind === 'not_found') access = { editable: true, isPublic: false };
		else throw err;
	}
	accessHeld.delete(key);
	// The oldest goes first: a Map keeps the order its keys were set in.
	if (accessHeld.size >= MAX_ACCESS_HELD) accessHeld.delete(accessHeld.keys().next().value!);
	accessHeld.set(key, { access, until: Date.now() + ACCESS_HELD_MS });
	return access;
}

/*
 * `playlistAccess` answers, by user and playlist, held for ten minutes. The
 * listing asks for every playlist each time the add-to-playlist picker opens,
 * two calls for each of the user's own. Whose a playlist is does not change.
 * Whether it is public changes here (`setPlaylistPublic`, which drops the
 * entry) or in Jellyfin's own apps, which shows here up to ten minutes late.
 * Two booleans an entry, and nothing of the credential: the key is the user
 * id.
 */
const ACCESS_HELD_MS = 10 * 60 * 1000;
const MAX_ACCESS_HELD = 5000;
const accessHeld = new Map<string, { access: PlaylistAccess; until: number }>();
const accessKey = (cred: StoredCredential, id: string) => `${creds(cred).userId}\u0000${id}`;

interface ItemsResponse {
	Items?: JellyfinItem[];
	TotalRecordCount?: number;
}

/**
 * The server's own folders above every library, which `/Items/{id}/Ancestors`
 * ends with. The trail stops below them.
 */
const SERVER_ROOTS = new Set(['UserRootFolder', 'AggregateFolder']);

/** A folder as a link. Only a folder with a picture of its own has a cover. */
function toFolderRef(item: JellyfinItem): FolderRef {
	return {
		id: item.Id,
		name: item.Name ?? 'Untitled folder',
		coverArt: item.ImageTags?.Primary ? coverHandle(item) : null
	};
}

/**
 * What a folder holds on disk: folders (a folder of tracks is its album) and
 * tracks. A video or a book in a mixed library is left out.
 */
async function folderContents(cred: StoredCredential, parentId: string): Promise<Pick<Folder, 'folders' | 'songs'>> {
	const body = await call<ItemsResponse>(cred, '/Items', {
		userId: creds(cred).userId,
		ParentId: parentId,
		Fields: SONG_FIELDS,
		SortBy: 'ParentIndexNumber,IndexNumber,SortName',
		SortOrder: 'Ascending'
	});
	const items = body.Items ?? [];
	return {
		folders: items
			.filter((item) => item.IsFolder === true)
			.map(toFolderRef)
			.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
		songs: toSongs(items.filter((item) => item.IsFolder !== true && item.Type === 'Audio'))
	};
}

const SORT_BY: Record<Exclude<AlbumQuery['sort'], PlayedSort>, { sortBy: string; sortOrder: string }> = {
	recentlyAdded: { sortBy: 'DateCreated,SortName', sortOrder: 'Descending' },
	alphabetical: { sortBy: 'SortName', sortOrder: 'Ascending' },
	byArtist: { sortBy: 'AlbumArtist,SortName', sortOrder: 'Ascending' },
	byYear: { sortBy: 'ProductionYear,SortName', sortOrder: 'Descending' },
	random: { sortBy: 'Random', sortOrder: 'Ascending' },
	starred: { sortBy: 'SortName', sortOrder: 'Ascending' }
};

type PlayedSort = 'recentlyPlayed' | 'mostPlayed';

/**
 * Played songs read to rank albums by play: enough for the home page and the
 * first pages of either sort. An album whose songs all fall outside them is
 * left off the end.
 */
const PLAYED_SONGS_READ = 2000;

/** Songs a page of `getPlayedSongs` reads. */
const PLAYED_PAGE = 1000;

/** Ids in one playlist write, added or removed: the ids go in the query string. */
const PLAYLIST_WRITE_CHUNK = 100;

/**
 * Album ids in order of the latest play of any of their songs, or of the plays
 * of all their songs added up, most first.
 *
 * Jellyfin keeps plays on songs only: on a server with 529 songs played, 0 of
 * 1924 albums had a play count or date. Sorted by `DatePlayed` or `PlayCount`
 * every album tied and the list came back in name order, so the order is
 * worked out here from the songs.
 */
async function playedAlbumIds(cred: StoredCredential, sort: PlayedSort): Promise<string[]> {
	const body = await call<ItemsResponse>(cred, '/Items', {
		userId: creds(cred).userId,
		IncludeItemTypes: 'Audio',
		Recursive: 'true',
		Filters: 'IsPlayed',
		SortBy: sort === 'recentlyPlayed' ? 'DatePlayed' : 'PlayCount',
		SortOrder: 'Descending',
		EnableImages: 'false',
		Limit: PLAYED_SONGS_READ
	});
	const albums = new Map<string, { plays: number; last: number }>();
	for (const song of body.Items ?? []) {
		if (!song.AlbumId) continue;
		const last = Date.parse(song.UserData?.LastPlayedDate ?? '');
		const album = albums.get(song.AlbumId) ?? { plays: 0, last: 0 };
		album.plays += song.UserData?.PlayCount ?? 0;
		album.last = Math.max(album.last, Number.isFinite(last) ? last : 0);
		albums.set(song.AlbumId, album);
	}
	const ranked = [...albums];
	ranked.sort(([, a], [, b]) =>
		sort === 'recentlyPlayed' ? b.last - a.last : b.plays - a.plays || b.last - a.last
	);
	return ranked.map(([id]) => id);
}

/**
 * Reads an `AuthenticationResult` into what gets stored. `AuthenticateByName`
 * and `AuthenticateWithQuickConnect` both return this shape.
 */
async function loginResult(
	response: Response,
	deviceId: string,
	fallbackUsername: string
): Promise<{ credential: StoredCredential; remoteUserId: string }> {
	const payload = (await readJson(response).catch(() => null)) as {
		AccessToken?: string;
		User?: { Id?: string; Name?: string };
	} | null;
	if (!payload?.AccessToken || !payload.User?.Id) {
		throw new UpstreamError('Jellyfin did not return an access token', 502, 'protocol');
	}
	// The account row is keyed on this name, so an empty one is refused.
	const username = payload.User.Name || fallbackUsername;
	if (!username) {
		throw new UpstreamError('Jellyfin did not name the signed-in user', 502, 'protocol');
	}

	return {
		credential: {
			kind: 'jellyfin',
			username,
			token: payload.AccessToken,
			userId: payload.User.Id,
			deviceId
		},
		remoteUserId: payload.User.Id
	};
}

/**
 * How long a Quick Connect availability answer is reused. The sign-in page
 * asks on every render and needs no sign-in, so asking the music server each
 * time would let a visitor drive requests at it by reloading.
 */
const QUICK_CONNECT_CACHE_MS = 60_000;
const QUICK_CONNECT_PROBE_MS = 3_000;
let quickConnectCache: { enabled: boolean; at: number } | null = null;
let quickConnectProbe: Promise<boolean> | null = null;

async function probeQuickConnect(): Promise<boolean> {
	let enabled = false;
	try {
		// The sign-in page waits on this answer, and the shared upstream timeout
		// is 20 seconds by default.
		const response = await upstreamFetch(upstreamUrl(base(), '/QuickConnect/Enabled'), {
			headers: { accept: 'application/json' },
			signal: AbortSignal.timeout(QUICK_CONNECT_PROBE_MS)
		});
		enabled = response.ok && (await readJson(response).catch(() => false)) === true;
	} catch {
		// An unreachable server offers nothing. The failure is cached too, so a
		// server that is down is not asked on every render.
	}
	quickConnectCache = { enabled, at: Date.now() };
	return enabled;
}

/**
 * Jellyfin's Quick Connect, against the 10.10 API.
 *
 * The anonymous calls carry the same `MediaBrowser` header as a password
 * sign-in, without a token. Jellyfin records the device named in it when the
 * request starts and issues the token to that device, so one device id goes
 * through every step.
 */
const quickConnect: QuickConnect = {
	async enabled() {
		const cached = quickConnectCache;
		if (cached && Date.now() - cached.at < QUICK_CONNECT_CACHE_MS) return cached.enabled;
		// Renders that arrive while a probe is out wait for it.
		quickConnectProbe ??= probeQuickConnect().finally(() => {
			quickConnectProbe = null;
		});
		return quickConnectProbe;
	},

	async initiate(deviceId) {
		const response = await upstreamFetch(upstreamUrl(base(), '/QuickConnect/Initiate'), {
			method: 'POST',
			headers: { authorization: authHeader(deviceId), accept: 'application/json' }
		});
		// 401 is Jellyfin saying Quick Connect is off. The cached answer is
		// dropped, so the next render stops offering it.
		if (response.status === 401) {
			quickConnectCache = null;
			throw new UpstreamError('Quick Connect is turned off on this server', 401, 'unavailable');
		}
		if (!response.ok) throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);

		const payload = (await readJson(response).catch(() => null)) as {
			Secret?: string;
			Code?: string;
		} | null;
		if (!payload?.Secret || !payload.Code) {
			throw new UpstreamError('Jellyfin did not return a Quick Connect code', 502, 'protocol');
		}
		return { secret: payload.Secret, code: payload.Code };
	},

	async state(secret, deviceId) {
		const response = await upstreamFetch(upstreamUrl(base(), '/QuickConnect/Connect', { secret }), {
			headers: { authorization: authHeader(deviceId), accept: 'application/json' }
		});
		// 404 is an unknown secret, which an expired one becomes. 401 is Quick
		// Connect turned off since the request started.
		if (response.status === 404 || response.status === 401) return 'expired';
		if (!response.ok) throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);

		const payload = (await readJson(response).catch(() => null)) as { Authenticated?: boolean } | null;
		if (!payload) {
			throw new UpstreamError('Jellyfin returned a response that was not JSON', 502, 'protocol');
		}
		return payload.Authenticated === true ? 'authorized' : 'waiting';
	},

	async authenticate(secret, deviceId) {
		const response = await upstreamFetch(upstreamUrl(base(), '/Users/AuthenticateWithQuickConnect'), {
			method: 'POST',
			headers: {
				authorization: authHeader(deviceId),
				'content-type': 'application/json',
				accept: 'application/json'
			},
			body: JSON.stringify({ Secret: secret })
		});
		// Jellyfin refuses an unknown, expired or unapproved secret with a 4xx.
		// None of those is a wrong password, so none is `auth`.
		if (response.status >= 400 && response.status < 500) {
			throw new UpstreamError('The Quick Connect request is no longer valid', 400, 'protocol');
		}
		if (!response.ok) throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);

		// Nobody typed a name on this route, so there is no fallback for it.
		return loginResult(response, deviceId, '');
	}
};

async function accountRights(cred: StoredCredential) {
	const user = await call<{ Policy?: Record<string, unknown> }>(cred, `/Users/${seg(creds(cred).userId)}`);
	const policy = user?.Policy ?? {};
	const flag = (name: string) => (typeof policy[name] === 'boolean' ? (policy[name] as boolean) : null);
	return {
		admin: flag('IsAdministrator'),
		stream: flag('EnableMediaPlayback'),
		extra: JELLYFIN_EXTRA_RIGHTS.filter(([right]) => policy[right] === true).map(([, words]) => words)
	};
}

async function albumDetailOf(cred: StoredCredential, id: string): Promise<AlbumDetail> {
	const { userId } = creds(cred);
	const album = await itemOf(cred, id, 'MusicAlbum');
	const tracks = await call<ItemsResponse>(cred, '/Items', {
		userId,
		ParentId: id,
		IncludeItemTypes: 'Audio',
		Recursive: 'true',
		Fields: SONG_FIELDS,
		SortBy: 'ParentIndexNumber,IndexNumber,SortName',
		SortOrder: 'Ascending'
	});
	return { ...toAlbum(album), songs: toSongs(tracks.Items ?? []) };
}

async function streamOf(
	cred: StoredCredential,
	songId: string,
	req: StreamRequest,
	transcode?: { codec: 'mp3' | 'opus' | 'aac'; bitrateKbps: number } | null
): Promise<UpstreamResponse> {
	// `static=true` asks Jellyfin for the file on disk: no remuxing,
	// transcoding or sample-rate conversion.
	//
	// Transcoding goes through `/universal`, which takes a codec and a
	// ceiling and is what Jellyfin's own clients use. `stream` with
	// `static=false` expects a profile negotiated through PlaybackInfo first.
	// The container is named with the codec: left to Jellyfin, the pairing it
	// picks is not always one a browser plays.
	const { userId, deviceId } = creds(cred);
	const url = transcode
		? upstreamUrl(base(), `/Audio/${seg(songId)}/universal`, {
				UserId: userId,
				DeviceId: deviceId,
				AudioCodec: transcode.codec,
				Container: TRANSCODE_CONTAINERS[transcode.codec],
				TranscodingContainer: TRANSCODE_CONTAINERS[transcode.codec],
				TranscodingProtocol: 'http',
				MaxStreamingBitrate: transcode.bitrateKbps * 1000
			})
		: upstreamUrl(base(), `/Audio/${seg(songId)}/stream`, {
				static: 'true'
			});
	const response = await upstreamFetch(url, {
		method: req.method ?? 'GET',
		headers: { ...headersFor(cred), ...forwardRequestHeaders(req) },
		signal: req.signal
	});
	return { status: response.status, headers: response.headers, body: response.body };
}

/**
 * A name inside an album ZIP, cleaned as `attachment` cleans a download's
 * name: path separators, the characters Windows refuses, quotes and control
 * characters go, and a long one is cut. `fallback` stands in for nothing left.
 */
function zipPart(value: string, fallback: string): string {
	return value.replace(/[\\/:*?"<>|\p{C}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 150) || fallback;
}

/**
 * The album's files as ZIP entries, in the album's own order. Jellyfin's
 * `/Items/{id}/Download` sends one file (`PhysicalFile`), not an archive, so
 * the archive is stored here from each track's original stream. Names are a
 * folder for the album and a numbered track inside it, with a suffix when two
 * tracks clean down to the same name.
 */
function albumArchiveEntries(cred: StoredCredential, album: AlbumDetail, signal?: AbortSignal): ZipStreamEntry[] {
	const folder = zipPart([album.artist, album.name].filter(Boolean).join(' - ') || album.name, 'Album');
	const used = new Map<string, number>();
	return album.songs.map((song) => {
		const ext = /^[a-z0-9]{1,5}$/.test((song.quality.format ?? '').toLowerCase())
			? (song.quality.format ?? '').toLowerCase()
			: 'audio';
		const disc = song.disc && song.disc > 1 ? `${song.disc}-` : '';
		const number = song.track ? `${String(song.track).padStart(2, '0')} ` : '';
		const title = zipPart(song.title, 'Track');
		let name = `${folder}/${disc}${number}${title}.${ext}`;
		const count = used.get(name) ?? 0;
		used.set(name, count + 1);
		if (count > 0) name = `${folder}/${disc}${number}${title} (${count + 1}).${ext}`;
		return {
			name,
			open: async () => {
				const response = await streamOf(cred, song.id, { method: 'GET', signal }, null);
				if (response.status === 401) {
					await response.body?.cancel().catch(() => undefined);
					throw new UpstreamError('The Jellyfin session has expired. Please sign in again.', 401, 'auth');
				}
				if (response.status === 403) {
					await response.body?.cancel().catch(() => undefined);
					throw new UpstreamError('Not allowed', 403, 'forbidden');
				}
				if (response.status === 404) {
					await response.body?.cancel().catch(() => undefined);
					throw new UpstreamError('Not found', 404, 'not_found');
				}
				if (response.status < 200 || response.status >= 300) {
					await response.body?.cancel().catch(() => undefined);
					throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);
				}
				return response.body;
			}
		};
	});
}

export const jellyfinBackend: MediaBackend = {
	kind: 'jellyfin',

	async login(username, password) {
		const deviceId = randomUUID();
		const response = await upstreamFetch(upstreamUrl(base(), '/Users/AuthenticateByName'), {
			method: 'POST',
			headers: {
				authorization: authHeader(deviceId),
				'content-type': 'application/json',
				accept: 'application/json'
			},
			body: JSON.stringify({ Username: username, Pw: password })
		});

		if (response.status === 401) {
			throw new UpstreamError('Invalid username or password', 401, 'auth');
		}
		if (!response.ok) {
			throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);
		}

		return loginResult(response, deviceId, username);
	},

	quickConnect,

	/**
	 * Jellyfin states this on the user record, so reading it costs one request
	 * and no special permission.
	 */
	async checkCredential(cred) {
		await call(cred, `/Users/${seg(creds(cred).userId)}`);
	},

	async isAdmin(cred) {
		try {
			const user = await call<{ Policy?: { IsAdministrator?: boolean } }>(
				cred,
				`/Users/${seg(creds(cred).userId)}`
			);
			const role = user?.Policy?.IsAdministrator;
			return typeof role === 'boolean' ? role : null;
		} catch {
			return null;
		}
	},

	accountRights,

	async getAlbums(cred, query) {
		const { userId } = creds(cred);
		if (query.sort === 'recentlyPlayed' || query.sort === 'mostPlayed') {
			const ids = (await playedAlbumIds(cred, query.sort)).slice(query.offset, query.offset + query.limit);
			if (ids.length === 0) return [];
			const body = await call<ItemsResponse>(cred, '/Items', { userId, Ids: ids.join(','), Fields: ITEM_FIELDS });
			const byId = new Map((body.Items ?? []).map((item) => [item.Id, item]));
			return ids.flatMap((id) => {
				const item = byId.get(id);
				return item ? [toAlbum(item)] : [];
			});
		}
		const sort = SORT_BY[query.sort];
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			IncludeItemTypes: 'MusicAlbum',
			Recursive: 'true',
			Fields: ITEM_FIELDS,
			SortBy: sort.sortBy,
			SortOrder: sort.sortOrder,
			Limit: query.limit,
			StartIndex: query.offset,
			Filters: query.sort === 'starred' ? 'IsFavorite' : undefined
		});
		return (body.Items ?? []).map(toAlbum);
	},

	async getGenres(cred): Promise<Genre[]> {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, '/MusicGenres', {
			userId,
			SortBy: 'SortName',
			SortOrder: 'Ascending',
			Fields: 'ItemCounts',
			Recursive: 'true'
		});
		return (body.Items ?? [])
			.filter((item) => item.Id && item.Name && (item.AlbumCount ?? 1) > 0)
			.map((item) => ({
				id: item.Id,
				name: item.Name ?? '',
				albumCount: item.AlbumCount ?? null,
				songCount: item.SongCount ?? null
			}));
	},

	async getGenreAlbums(cred, genreId, limit, offset) {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			GenreIds: genreIdOf(genreId),
			IncludeItemTypes: 'MusicAlbum',
			Recursive: 'true',
			Fields: ITEM_FIELDS,
			SortBy: 'SortName',
			SortOrder: 'Ascending',
			Limit: limit,
			StartIndex: offset
		});
		return (body.Items ?? []).map(toAlbum);
	},

	async getGenreSongs(cred, genreId, limit) {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			GenreIds: genreIdOf(genreId),
			IncludeItemTypes: 'Audio',
			Recursive: 'true',
			Fields: SONG_FIELDS,
			SortBy: 'Random',
			Limit: Math.min(limit, 500)
		});
		return toSongs(body.Items ?? []);
	},

	async getInstantMix(cred, kind, id, limit) {
		// One endpoint for a song, an album or an artist. Whether a song's mix
		// begins with the song is not documented, so it is put first here, as on
		// Subsonic.
		const { userId } = creds(cred);
		const [mix, seed] = await Promise.all([
			call<ItemsResponse>(cred, `/Items/${seg(id)}/InstantMix`, {
				UserId: userId,
				Limit: Math.min(limit, 500),
				Fields: SONG_FIELDS
			}),
			kind === 'song'
				? call<ItemsResponse>(cred, '/Items', { userId, Ids: id, Limit: 1, Fields: SONG_FIELDS }).then(
						// The seed is queued first, so it has to be a track.
						(body) => (body.Items?.[0]?.Type === 'Audio' ? body.Items[0] : null)
					)
				: Promise.resolve(null)
		]);
		// Tracks only: the endpoint answers with items, and only a track can be queued.
		const songs = toSongs((mix.Items ?? []).filter((item) => !item.Type || item.Type === 'Audio'));
		if (songs.length === 0) return [];
		return seed ? [toSong(seed), ...songs.filter((song) => song.id !== seed.Id)] : songs;
	},

	getAlbum: albumDetailOf,

	/**
	 * Every album artist, from two `/Items` queries instead of
	 * `/Artists/AlbumArtists`.
	 *
	 * On Jellyfin 12.1.0 with 5000 album artists, each warmed and run five
	 * times, `/Artists/AlbumArtists` took 9.8 to 11.2s per request whatever
	 * `Limit` was, so paging it would pay that per page. `/Items` answered
	 * every `MusicArtist` in 0.28s and every `MusicAlbum` in 0.30 to 0.33s.
	 *
	 * The artist query also returns artists that only appear on tracks (23 in
	 * that measurement). They are removed by keeping the artists some album
	 * names as an album artist, and the same pass counts each one's albums,
	 * which Jellyfin does not report on an artist.
	 *
	 * A single request with `Limit: 2000` left every album artist after the
	 * 2000th by sort name off the artists page.
	 */
	async getArtists(cred) {
		const { userId } = creds(cred);
		const [artists, albums] = await Promise.all([
			call<ItemsResponse>(cred, '/Items', {
				userId,
				IncludeItemTypes: 'MusicArtist',
				Recursive: 'true',
				Fields: ITEM_FIELDS,
				SortBy: 'SortName',
				SortOrder: 'Ascending',
				EnableTotalRecordCount: 'false'
			}),
			call<ItemsResponse>(cred, '/Items', {
				userId,
				IncludeItemTypes: 'MusicAlbum',
				Recursive: 'true',
				EnableImages: 'false',
				EnableUserData: 'false',
				EnableTotalRecordCount: 'false'
			})
		]);

		const albumCounts = new Map<string, number>();
		for (const album of albums.Items ?? []) {
			for (const artist of album.AlbumArtists ?? []) {
				albumCounts.set(artist.Id, (albumCounts.get(artist.Id) ?? 0) + 1);
			}
		}
		return (artists.Items ?? [])
			.filter((item) => albumCounts.has(item.Id))
			.map((item) => ({ ...toArtist(item), albumCount: albumCounts.get(item.Id) ?? null }));
	},

	async getArtist(cred, id): Promise<ArtistDetail> {
		const { userId } = creds(cred);
		const artist = await itemOf(cred, id, 'MusicArtist');
		const [albums, top] = await Promise.all([
			call<ItemsResponse>(cred, '/Items', {
				userId,
				AlbumArtistIds: id,
				IncludeItemTypes: 'MusicAlbum',
				Recursive: 'true',
				Fields: ITEM_FIELDS,
				SortBy: 'ProductionYear,SortName',
				SortOrder: 'Descending'
			}),
			call<ItemsResponse>(cred, '/Items', {
				userId,
				ArtistIds: id,
				IncludeItemTypes: 'Audio',
				Recursive: 'true',
				Fields: SONG_FIELDS,
				SortBy: 'PlayCount',
				SortOrder: 'Descending',
				Limit: 10
			})
		]);
		return {
			...toArtist(artist),
			albums: (albums.Items ?? []).map(toAlbum),
			biography: artist.Overview?.trim() || null,
			topSongs: toSongs(top.Items ?? [])
		};
	},

	/**
	 * The albums of the tracks the artist is on (`ArtistIds` on `Audio` names
	 * every artist of a track), less those the artist is an album artist of,
	 * read in one more request by id. Up to 1000 tracks.
	 */
	async getAppearsOn(cred, artistId): Promise<Album[]> {
		const { userId } = creds(cred);
		const tracks = await call<ItemsResponse>(cred, '/Items', {
			userId,
			ArtistIds: artistId,
			IncludeItemTypes: 'Audio',
			Recursive: 'true',
			Fields: 'AlbumId',
			EnableImages: 'false',
			EnableUserData: 'false',
			Limit: 1000
		});
		const ids = [...new Set((tracks.Items ?? []).map((track) => track.AlbumId).filter((id): id is string => Boolean(id)))];
		if (ids.length === 0) return [];
		// A hundred ids to a request, which keeps the address under 4KB.
		const chunks = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, i * 100 + 100));
		const pages = await Promise.all(
			chunks.map((chunk) => call<ItemsResponse>(cred, '/Items', { userId, Ids: chunk.join(','), Fields: ITEM_FIELDS }))
		);
		return pages
			.flatMap((page) => page.Items ?? [])
			.filter((album) => album.Type === 'MusicAlbum' && !album.AlbumArtists?.some((artist) => artist.Id === artistId))
			.map(toAlbum);
	},

	async getArtistAlbums(cred, artistId): Promise<Album[]> {
		const { userId } = creds(cred);
		await itemOf(cred, artistId, 'MusicArtist');
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			AlbumArtistIds: artistId,
			IncludeItemTypes: 'MusicAlbum',
			Recursive: 'true',
			Fields: ITEM_FIELDS,
			SortBy: 'ProductionYear,SortName',
			SortOrder: 'Descending'
		});
		return (body.Items ?? []).map(toAlbum);
	},

	async getSimilarArtists(cred, artistId, limit): Promise<Artist[]> {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, `/Artists/${seg(artistId)}/Similar`, {
			userId,
			Fields: ITEM_FIELDS,
			limit
		});
		return (body.Items ?? []).map(toArtist);
	},

	async getExternalLinks(cred, kind, id): Promise<ExternalLink[]> {
		const item = await call<JellyfinItem>(cred, `/Items/${seg(id)}`, { userId: creds(cred).userId, Fields: 'ExternalUrls' });
		if (item.Type !== (kind === 'album' ? 'MusicAlbum' : 'MusicArtist')) throw new UpstreamError('Not found', 404, 'not_found');
		// Named "MusicBrainz Album", "TheAudioDb Artist": the page already says
		// which, so the last word goes. "MusicBrainz Release Group" keeps its own.
		return (item.ExternalUrls ?? []).flatMap(({ Name, Url }) =>
			Name && Url ? [{ label: Name.replace(/ (Album|Artist)$/, ''), url: Url }] : []
		);
	},

	async getSimilarAlbums(cred, albumId, artistId, limit): Promise<Album[]> {
		// Jellyfin computes this from its own metadata (genres, tags, people) and
		// needs no external service.
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, `/Albums/${seg(albumId)}/Similar`, {
			userId,
			Fields: ITEM_FIELDS,
			// The album page shows the artist's own catalogue above the shelf.
			excludeArtistIds: artistId ?? undefined,
			limit
		});
		// The seed album comes back in its own similar list. The exclusion above
		// is a query parameter a server may ignore, so it is checked again here.
		return (body.Items ?? [])
			.filter((item) => item.Id !== albumId)
			.map(toAlbum)
			.filter((album) => artistId === null || album.artistId !== artistId);
	},

	async getFolder(cred, id): Promise<Folder> {
		const { userId } = creds(cred);
		if (id === null) {
			const views = await call<ItemsResponse>(cred, '/UserViews', { userId });
			const libraries = (views.Items ?? []).filter((view) => view.CollectionType === 'music');
			// With one library, a level holding only it is a press that goes nowhere.
			if (libraries.length === 1) {
				return { id: null, name: 'Folders', parents: [], ...(await folderContents(cred, libraries[0].Id)) };
			}
			return { id: null, name: 'Folders', parents: [], folders: libraries.map(toFolderRef), songs: [] };
		}

		// Read first and alone, as in `itemOf`: `ParentId` with an id Jellyfin
		// cannot resolve leaves the listing unfiltered.
		const folder = await call<JellyfinItem>(cred, `/Items/${seg(id)}`, { userId });
		if (folder.IsFolder !== true) throw new UpstreamError('Not found', 404, 'not_found');
		const [contents, ancestors] = await Promise.all([
			folderContents(cred, id),
			// Nearest first. The trail is a convenience, and its failure is not the folder's.
			call<JellyfinItem[]>(cred, `/Items/${seg(id)}/Ancestors`, { userId }).catch(() => [])
		]);
		const parents = (Array.isArray(ancestors) ? ancestors : [])
			.filter((item) => !SERVER_ROOTS.has(item.Type ?? ''))
			.map(toFolderRef)
			.reverse();
		return { id, name: folder.Name ?? 'Untitled folder', parents, ...contents };
	},

	async getPlaylists(cred) {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			IncludeItemTypes: 'Playlist',
			Recursive: 'true',
			Fields: ITEM_FIELDS,
			SortBy: 'SortName',
			SortOrder: 'Ascending'
		});
		// Jellyfin playlists can hold video too; the music player only shows audio ones.
		const items = body.Items ?? [];
		const access = await mapLimited(items, (item) => playlistAccess(cred, item.Id));
		return items.map((item, i) => toPlaylist(item, access[i]));
	},

	async getPlaylist(cred, id): Promise<PlaylistDetail> {
		const { userId } = creds(cred);
		const [playlist, items, access] = await Promise.all([
			itemOf(cred, id, 'Playlist'),
			call<ItemsResponse>(cred, `/Playlists/${seg(id)}/Items`, {
				userId,
				Fields: SONG_FIELDS
			}),
			playlistAccess(cred, id)
		]);
		return { ...toPlaylist(playlist, access), songs: toSongs(items.Items ?? []) };
	},

	async getSongs(cred, ids) {
		if (ids.length === 0) return [];
		const { userId } = creds(cred);
		// `Limit` bounds what Jellyfin reads when it drops ids it cannot parse,
		// which leaves the list unfiltered. Only tracks are songs.
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			Ids: ids.join(','),
			Limit: ids.length,
			Fields: SONG_FIELDS
		});
		const byId = new Map(
			toSongs((body.Items ?? []).filter((item) => item.Type === 'Audio')).map((song) => [song.id, song])
		);
		// Preserve the caller's ordering — queue restoration depends on it.
		return ids.map((id) => byId.get(id)).filter((song): song is Song => song !== undefined);
	},

	async getRandomSongs(cred, limit) {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			IncludeItemTypes: 'Audio',
			Recursive: 'true',
			Fields: SONG_FIELDS,
			SortBy: 'Random',
			Limit: limit
		});
		return toSongs(body.Items ?? []);
	},

	/**
	 * Every favourite, of each kind.
	 *
	 * A limit of 200 of each left the rest off the favourites page and out of
	 * "play favourites". On Jellyfin 12.1.0, 2500 favourite songs took 2.2s and
	 * 5.5MB uncapped, 1.5s without `MediaSources`, which the track list's
	 * quality badge reads. The result is held for 30 seconds per account
	 * (`listings.ts`), and the home page streams its eight.
	 */
	async getStarred(cred): Promise<SearchResults> {
		const { userId } = creds(cred);
		const fetchFavourites = (types: string, fields: string) =>
			call<ItemsResponse>(cred, '/Items', {
				userId,
				IncludeItemTypes: types,
				Recursive: 'true',
				Filters: 'IsFavorite',
				Fields: fields,
				SortBy: 'SortName',
				EnableTotalRecordCount: 'false'
			});
		const [songs, albums, artists] = await Promise.all([
			fetchFavourites('Audio', SONG_FIELDS),
			fetchFavourites('MusicAlbum', ITEM_FIELDS),
			fetchFavourites('MusicArtist', ITEM_FIELDS)
		]);
		return {
			songs: toSongs(songs.Items ?? []),
			albums: (albums.Items ?? []).map(toAlbum),
			artists: (artists.Items ?? []).map(toArtist)
		};
	},

	async search(cred, query, limit): Promise<SearchResults> {
		const { userId } = creds(cred);
		const search = (types: string, fields: string) =>
			call<ItemsResponse>(cred, '/Items', {
				userId,
				searchTerm: query,
				IncludeItemTypes: types,
				Recursive: 'true',
				Fields: fields,
				Limit: limit
			});
		const [songs, albums, artists] = await Promise.all([
			search('Audio', SONG_FIELDS),
			search('MusicAlbum', ITEM_FIELDS),
			search('MusicArtist', ITEM_FIELDS)
		]);
		return {
			songs: toSongs(songs.Items ?? []),
			albums: (albums.Items ?? []).map(toAlbum),
			artists: (artists.Items ?? []).map(toArtist)
		};
	},

	async searchSongs(cred, query, limit) {
		const { userId } = creds(cred);
		const body = await call<ItemsResponse>(cred, '/Items', {
			userId,
			searchTerm: query,
			IncludeItemTypes: 'Audio',
			Recursive: 'true',
			Fields: SONG_FIELDS,
			Limit: limit
		});
		return toSongs(body.Items ?? []);
	},

	async getPlaylistPaths(cred, id) {
		const { userId } = creds(cred);
		const items = await call<ItemsResponse>(cred, `/Playlists/${seg(id)}/Items`, { userId, Fields: 'Path' });
		return (items.Items ?? []).map((item) => {
			const path = (item as { Path?: unknown }).Path;
			return typeof path === 'string' && path ? path : null;
		});
	},

	async setStarred(cred, id, _kind: StarKind, starred) {
		const { userId } = creds(cred);
		await post(
			cred,
			`/Users/${seg(userId)}/FavoriteItems/${seg(id)}`,
			undefined,
			{},
			starred ? 'POST' : 'DELETE'
		);
	},

	async getLyrics(cred, song): Promise<Lyrics | null> {
		// Jellyfin returns ticks (100 nanoseconds) and omits Start for unsynced
		// lyrics.
		const body = await call<{
			Lyrics?: { Start?: number; Text?: string }[];
			Metadata?: { Artist?: string; Title?: string };
		}>(cred, `/Audio/${seg(song.id)}/Lyrics`).catch(() => null);

		const raw = body?.Lyrics ?? [];
		if (raw.length === 0) return null;

		const lines: LyricLine[] = raw.map((line) => ({
			timeMs: typeof line.Start === 'number' ? Math.round(line.Start / 10_000) : null,
			text: line.Text ?? ''
		}));

		return {
			synced: lines.every((line) => line.timeMs !== null),
			lines,
			artist: body?.Metadata?.Artist ?? song.artist,
			title: body?.Metadata?.Title ?? song.title
		};
	},

	async createPlaylist(cred, name, songIds) {
		const { userId } = creds(cred);
		const response = await upstreamFetch(upstreamUrl(base(), '/Playlists'), {
			method: 'POST',
			headers: { ...headersFor(cred), 'content-type': 'application/json' },
			body: JSON.stringify({ Name: name, Ids: songIds, UserId: userId, MediaType: 'Audio' })
		});
		if (!response.ok) throw new UpstreamError(`Jellyfin returned HTTP ${response.status}`, 502);
		const payload = (await readJson(response).catch(() => null)) as { Id?: string } | null;
		if (!payload?.Id) {
			throw new UpstreamError('Jellyfin did not return the new playlist', 502, 'protocol');
		}
		return payload.Id;
	},

	async setPlaylistPublic(cred, id, isPublic) {
		await post(cred, `/Playlists/${seg(id)}`, { IsPublic: isPublic });
		accessHeld.delete(accessKey(cred, id));
	},

	async renamePlaylist(cred, id, name) {
		await post(cred, `/Playlists/${seg(id)}`, { Name: name });
	},

	async addToPlaylist(cred, id, songIds) {
		if (songIds.length === 0) return;
		const { userId } = creds(cred);
		await post(cred, `/Playlists/${seg(id)}/Items`, undefined, {
			ids: songIds.join(','),
			userId
		});
	},

	async movePlaylistEntry(cred, id, { from, to, songId, count }) {
		// Jellyfin moves an entry in place by its per-entry id, which exists only
		// on the listing. Read again, and refused if the playlist is not what the
		// page showed, as on Subsonic.
		const { userId } = creds(cred);
		const items = await call<ItemsResponse>(cred, `/Playlists/${seg(id)}/Items`, { userId });
		const entries = items.Items ?? [];
		const entry = entries[from];
		if (entries.length !== count || entry?.Id !== songId || !entry.PlaylistItemId || to < 0 || to >= entries.length) {
			throw new UpstreamError('The playlist changed since it was loaded', 409, 'conflict');
		}
		await post(cred, `/Playlists/${seg(id)}/Items/${seg(entry.PlaylistItemId)}/Move/${to}`);
	},

	async replacePlaylistSongs(cred, id, songIds) {
		const { userId } = creds(cred);
		const items = await call<ItemsResponse>(cred, `/Playlists/${seg(id)}/Items`, { userId });
		const entryIds = (items.Items ?? [])
			.map((item) => item.PlaylistItemId)
			.filter((entryId): entryId is string => typeof entryId === 'string');
		// Added first: a failure part-way leaves the old entries beside some
		// new ones, where removing first would leave an empty playlist. Each
		// attempt reads the entry ids again, so a retried rewrite converges.
		// Both calls take their ids in the query string; a Jellyfin id is 32
		// hex characters, so 100 of them are about 3.3 KB of address.
		for (let at = 0; at < songIds.length; at += PLAYLIST_WRITE_CHUNK) {
			await post(cred, `/Playlists/${seg(id)}/Items`, undefined, {
				ids: songIds.slice(at, at + PLAYLIST_WRITE_CHUNK).join(','),
				userId
			});
		}
		for (let at = 0; at < entryIds.length; at += PLAYLIST_WRITE_CHUNK) {
			await post(
				cred,
				`/Playlists/${seg(id)}/Items`,
				undefined,
				{ entryIds: entryIds.slice(at, at + PLAYLIST_WRITE_CHUNK).join(',') },
				'DELETE'
			);
		}
	},

	async removeFromPlaylist(cred, id, indices) {
		if (indices.length === 0) return;
		const { userId } = creds(cred);

		// Jellyfin removes by a per-entry id that exists only on the playlist
		// listing, so the caller's indices are resolved against a fresh read.
		const items = await call<ItemsResponse>(cred, `/Playlists/${seg(id)}/Items`, {
			userId
		});
		const entries = items.Items ?? [];
		const entryIds = indices
			.map((index) => entries[index]?.PlaylistItemId)
			.filter((entryId): entryId is string => typeof entryId === 'string');

		if (entryIds.length === 0) {
			throw new UpstreamError('Those playlist entries no longer exist', 404, 'not_found');
		}

		await post(
			cred,
			`/Playlists/${seg(id)}/Items`,
			undefined,
			{ entryIds: entryIds.join(',') },
			'DELETE'
		);
	},

	async deletePlaylist(cred, id) {
		/*
		 * Jellyfin has no playlist-scoped delete: `DELETE /Items/{id}` removes
		 * whatever the id is. Given an album or a track id, which comes off the
		 * wire, it would delete that from the library, files included, for every
		 * user of the server. Subsonic's `deletePlaylist.view` cannot do this, so
		 * the check is here and not in the route.
		 */
		const item = await call<JellyfinItem>(cred, `/Items/${seg(id)}`, {
			userId: creds(cred).userId
		});
		if (item?.Type !== 'Playlist') {
			throw new UpstreamError('That is not a playlist.', 400, 'protocol');
		}
		await post(cred, `/Items/${seg(id)}`, undefined, {}, 'DELETE');
	},

	async reportPlayback(cred, report: PlaybackReport) {
		const { userId } = creds(cred);
		const positionTicks = Math.round(report.position * TICKS_PER_SECOND);
		const payload = {
			ItemId: report.songId,
			PositionTicks: positionTicks,
			IsPaused: false,
			PlayMethod: 'DirectPlay',
			UserId: userId
		};
		const path =
			report.event === 'start'
				? '/Sessions/Playing'
				: report.event === 'progress'
					? '/Sessions/Playing/Progress'
					: '/Sessions/Playing/Stopped';
		await post(cred, path, payload);
	},

	async forEachSong(cred, onPage) {
		const { userId } = creds(cred);
		// Sorted, so a page boundary does not move while the listing is read.
		for (let start = 0; ; start += PLAYED_PAGE) {
			const body = await call<ItemsResponse>(cred, '/Items', {
				userId,
				IncludeItemTypes: 'Audio',
				Recursive: 'true',
				SortBy: 'SortName',
				SortOrder: 'Ascending',
				Fields: SONG_FIELDS,
				StartIndex: start,
				Limit: PLAYED_PAGE
			});
			const items = body.Items ?? [];
			onPage(toSongs(items.filter((item) => item.Type === 'Audio')));
			if (items.length < PLAYED_PAGE) return;
		}
	},

	async getPlayedSongs(cred) {
		const { userId } = creds(cred);
		const played: { song: Song; playedAt: number }[] = [];
		// A page at a time, to the end: the whole set is what the import wants.
		for (let start = 0; ; start += PLAYED_PAGE) {
			const body = await call<ItemsResponse>(cred, '/Items', {
				userId,
				IncludeItemTypes: 'Audio',
				Recursive: 'true',
				Filters: 'IsPlayed',
				SortBy: 'DatePlayed',
				SortOrder: 'Descending',
				Fields: SONG_FIELDS,
				StartIndex: start,
				Limit: PLAYED_PAGE
			});
			const items = body.Items ?? [];
			const found: { item: JellyfinItem; at: number }[] = [];
			for (const item of items) {
				const at = Date.parse(item.UserData?.LastPlayedDate ?? '');
				if (item.Type === 'Audio' && Number.isFinite(at)) found.push({ item, at });
			}
			toSongs(found.map((entry) => entry.item)).forEach((song, i) => played.push({ song, playedAt: found[i].at }));
			if (items.length < PLAYED_PAGE) return played;
		}
	},

	async openStream(cred, songId, req: StreamRequest, transcode): Promise<UpstreamResponse> {
		return streamOf(cred, songId, req, transcode);
	},

	async openAlbumArchive(cred, albumId, req: StreamRequest): Promise<UpstreamResponse> {
		/*
		 * Jellyfin's own download endpoint sends one file, not an album archive:
		 * `GetDownload` returns `PhysicalFile(item.Path)` and `MusicAlbum` has
		 * `CanDownload()` false. So the ZIP is made here from each track's
		 * original stream, stored and relayed as it is read. The account's
		 * `EnableContentDownloading` permission is checked here as Navidrome's
		 * `downloadRole` is by its `download` call.
		 */
		const rights = await accountRights(cred);
		// A server that does not say is let through, as `downloads.ts` offers its
		// button; one that answers a policy must allow downloading.
		if ((rights.admin !== null || rights.stream !== null) && !rights.extra.includes('download')) {
			throw new UpstreamError('Not allowed', 403, 'forbidden');
		}
		const album = await albumDetailOf(cred, albumId);
		const headers = new Headers({ 'content-type': 'application/zip' });
		return {
			status: 200,
			headers,
			body: req.method === 'HEAD' ? null : zipStream(albumArchiveEntries(cred, album, req.signal))
		};
	},

	async openCover(cred, coverId, size, req): Promise<UpstreamResponse> {
		const [itemId, tag] = coverId.split(':');
		const url = upstreamUrl(base(), `/Items/${seg(itemId)}/Images/Primary`, {
			maxWidth: size,
			maxHeight: size,
			quality: 90,
			tag: tag || undefined
		});
		const response = await upstreamFetch(url, {
			method: req.method ?? 'GET',
			headers: { ...headersFor(cred), ...forwardRequestHeaders(req) },
			signal: req.signal
		});
		return { status: response.status, headers: response.headers, body: response.body };
	}
};
