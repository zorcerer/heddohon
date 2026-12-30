import type {
	Album,
	AlbumDetail,
	AlbumQuery,
	Artist,
	ArtistDetail,
	BackendKind,
	ExternalLink,
	Folder,
	Genre,
	Playlist,
	PlaylistDetail,
	Lyrics,
	SearchResults,
	Song,
	MixSeed,
	StarKind
} from '#lib/types.ts';
import type { LastfmStart, ScrobblerLinks, ScrobblerService } from './navidrome';

/**
 * The secret material for one account, stored sealed in the database.
 *
 * Subsonic hashes the password with a per-request salt, so the plaintext has
 * to be recoverable. Jellyfin issues an access token, which is kept, and the
 * password is discarded when login succeeds.
 */
export type StoredCredential =
	| {
			kind: 'subsonic';
			username: string;
			password: string;
			/**
			 * The libraries the account chose to browse (issue #365), by the music
			 * server's id; absent for all of them. Never stored with the credential:
			 * set on each request from the account's settings (`hooks.server.ts`).
			 */
			libraries?: string[];
	  }
	| { kind: 'jellyfin'; username: string; token: string; userId: string; deviceId: string };

export interface StreamRequest {
	/** Raw `Range` request header, forwarded verbatim so seeking works. */
	range?: string | null;
	/** Conditional request headers, forwarded so the browser cache stays useful. */
	ifNoneMatch?: string | null;
	ifModifiedSince?: string | null;
	method?: 'GET' | 'HEAD';
	signal?: AbortSignal;
	/** The body is read to its end here (`transcodes.ts`), so no estimated length is asked for. */
	whole?: boolean;
}

/**
 * What the music server is asked to produce instead of the file itself. Null,
 * the ordinary case, is the original bytes.
 */
export interface TranscodeRequest {
	codec: 'mp3' | 'opus' | 'aac';
	bitrateKbps: number;
}

export interface UpstreamResponse {
	status: number;
	headers: Headers;
	body: ReadableStream<Uint8Array> | null;
}

/** One entry of a playlist moved, and what the caller saw before moving it. */
/** A station as the music server lists it. `streamUrl` is whatever its administrator typed. */
export interface RadioStationSource {
	id: string;
	name: string;
	streamUrl: string;
	homePageUrl: string | null;
}

interface PlaylistMove {
	from: number;
	to: number;
	/** The song the caller saw at `from`. */
	songId: string;
	/** How many entries the caller saw. */
	count: number;
}

export interface PlaybackReport {
	songId: string;
	/** Seconds into the track. */
	position: number;
	event: 'start' | 'progress' | 'stop';
	/** Only meaningful for `stop`: whether the play should count as a scrobble. */
	completed?: boolean;
	/**
	 * Only meaningful for a completed `stop`: epoch millis the play is recorded
	 * at in the history here. Navidrome dates the scrobble with it, so the play
	 * its plugin reports back is known for the same one (`plugin.ts`).
	 */
	at?: number;
}

/**
 * Where a Quick Connect request stands upstream. `expired` covers every way
 * the secret stops being usable: the 10-minute window ran out, the server
 * restarted, or Quick Connect was turned off while it was pending.
 */
export type QuickConnectState = 'waiting' | 'authorized' | 'expired';

/**
 * Sign-in by a code the user approves from a device already signed in to the
 * music server. Only Jellyfin offers it, so the member is optional.
 *
 * `secret` is what the server exchanges for a token, so it is a credential
 * while the request is pending and stays on this server. The browser is shown
 * `code`. `deviceId` is chosen by the caller and must be the same on every
 * call for one request: the server issues the token to the device that asked.
 */
export interface QuickConnect {
	/** Whether the server has Quick Connect turned on. False on any failure. */
	enabled(): Promise<boolean>;
	initiate(deviceId: string): Promise<{ secret: string; code: string }>;
	state(secret: string, deviceId: string): Promise<QuickConnectState>;
	/** Exchanges an authorized secret for the same result `login` returns. */
	authenticate(
		secret: string,
		deviceId: string
	): Promise<{ credential: StoredCredential; remoteUserId: string | null }>;
}

/**
 * Linking the account to Last.fm and ListenBrainz on the music server, which
 * then scrobbles to them itself. Only Navidrome offers it, through its own
 * API, so the member is optional. On the Subsonic backend `status` answers
 * null for a server that is not Navidrome. See `backends/navidrome.ts`.
 */
interface Scrobblers {
	status(cred: StoredCredential): Promise<ScrobblerLinks | null>;
	/** False when ListenBrainz says the token is not valid. */
	linkListenBrainz(cred: StoredCredential, token: string): Promise<boolean>;
	unlink(cred: StoredCredential, service: ScrobblerService): Promise<void>;
	/** Null when the server has Last.fm turned off. */
	startLastfm(cred: StoredCredential): Promise<LastfmStart | null>;
	/** False when the music server refuses the token last.fm returned. */
	finishLastfm(linkToken: string, token: string): Promise<boolean>;
}

/**
 * Playlists the music server fills itself from rules, made and edited here by
 * their rules (`lib/smartrules.ts`). Only Navidrome has them, through its own
 * API, so the member is optional; on a Subsonic server that is not Navidrome
 * `ids` answers null. The rules are passed in Navidrome's format, already
 * checked. See `backends/navidrome.ts`.
 */
interface SmartPlaylists {
	/** The ids of the smart playlists the account can see, or null where the server has none. */
	ids(cred: StoredCredential): Promise<Set<string> | null>;
	/** One playlist's rules, and whether a file on the server defines them; null for one made by hand. */
	rules(cred: StoredCredential, id: string): Promise<{ criteria: Record<string, unknown>; fromFile: boolean } | null>;
	/** Makes a private smart playlist. Returns the new id. */
	create(cred: StoredCredential, name: string, criteria: Record<string, unknown>): Promise<string>;
	setRules(cred: StoredCredential, id: string, criteria: Record<string, unknown>): Promise<void>;
}

/**
 * What the music server says an account may do, read before the account is
 * taken as the one sound analysis reads the library with
 * (`analysis/account.ts`), which has to be an account that can do little.
 */
export interface AccountRights {
	/** Whether it administers the music server, or null where the server does not say. */
	admin: boolean | null;
	/** Whether it may play audio, or null where the server does not say. */
	stream: boolean | null;
	/** What it may do beyond listing and playing, in words for an administrator: "share", "delete media". */
	extra: string[];
}

/**
 * Everything the app can ask of a music server. Implementations are stateless:
 * the caller passes the opened credential on every call, so decrypted secrets
 * live for one request.
 */
export interface MediaBackend {
	readonly kind: BackendKind;

	/** Verifies the credentials upstream and returns what should be stored. */
	login(username: string, password: string): Promise<{ credential: StoredCredential; remoteUserId: string | null }>;

	/** Present only where the server supports Quick Connect. */
	readonly quickConnect?: QuickConnect;

	/** Present only where the server can link Last.fm and ListenBrainz. */
	readonly scrobblers?: Scrobblers;

	/** Present only where the server keeps smart playlists. */
	readonly smartPlaylists?: SmartPlaylists;

	/**
	 * Whether this account administers the music server, or null when the
	 * server does not say: a Subsonic server need not implement `getUser`, or
	 * may refuse it. Caching every cover (`coverfill.ts`), the switches under
	 * Settings and clearing another account's second factors (`twofactor.ts`)
	 * need `true`.
	 */
	isAdmin(cred: StoredCredential): Promise<boolean | null>;

	/**
	 * What the music server says the account may do. Unlike `isAdmin`, a
	 * failure to ask is thrown, not answered as "does not say": the caller
	 * refuses an account it could not check.
	 */
	accountRights(cred: StoredCredential): Promise<AccountRights>;

	/**
	 * Asks the music server whether a stored credential still signs in, for a
	 * sign-in with a passkey, which sends no password (`twofactor.ts`). Throws
	 * an `UpstreamError` of kind `auth` where it does not: the password changed,
	 * or the token was revoked.
	 */
	checkCredential(cred: StoredCredential): Promise<void>;

	getAlbums(cred: StoredCredential, query: AlbumQuery): Promise<Album[]>;
	getAlbum(cred: StoredCredential, id: string): Promise<AlbumDetail>;
	getArtists(cred: StoredCredential): Promise<Artist[]>;
	getArtist(cred: StoredCredential, id: string): Promise<ArtistDetail>;
	/**
	 * Every album credited to one artist, for the album page. `getArtist`
	 * returns these too, with a biography and top songs that cost a request
	 * each on Subsonic.
	 */
	getArtistAlbums(cred: StoredCredential, artistId: string): Promise<Album[]>;

	/**
	 * Albums the artist is on without being credited for them: a guest on one
	 * track, a song on a compilation. May include the artist's own albums,
	 * which the caller leaves out (`details.ts`): a plain Subsonic server does
	 * not say who an album is by from its tracks.
	 */
	getAppearsOn(cred: StoredCredential, artistId: string, artistName: string): Promise<Album[]>;

	/**
	 * Artists the music server suggests alongside this one. Subsonic servers
	 * read `similarArtist` from `getArtistInfo2`, which Navidrome fills from
	 * Last.fm and leaves empty without a Last.fm API key, so an empty array is
	 * a normal answer.
	 */
	getSimilarArtists(cred: StoredCredential, artistId: string, limit: number): Promise<Artist[]>;

	/**
	 * Albums to suggest alongside this one, without the album itself or
	 * anything else by `artistId`: the album page shows that catalogue in its
	 * own section.
	 *
	 * Subsonic has no album similarity: `getSimilarSongs2` takes an artist id
	 * and returns tracks, which are grouped into albums. Passing `artistId`
	 * saves the adapter a lookup. `like` is the album's genre and year, from
	 * which Subsonic fills a shelf the similar tracks leave short.
	 */
	getSimilarAlbums(
		cred: StoredCredential,
		albumId: string,
		artistId: string | null,
		limit: number,
		like?: { genre: string | null; year: number | null }
	): Promise<Album[]>;

	/**
	 * Up to `limit` songs the music server considers like a song, an album or
	 * an artist: an instant mix. Empty when it has none, which on Navidrome is
	 * everything unless an external agent (Last.fm and others) is configured.
	 * A song's mix starts with the song itself.
	 */
	getInstantMix(cred: StoredCredential, kind: MixSeed, id: string, limit: number): Promise<Song[]>;

	/**
	 * Pages about an album or an artist elsewhere, for the foot of its page.
	 * Subsonic: the MusicBrainz id and Last.fm address of `getAlbumInfo2` and
	 * `getArtistInfo2`, which Navidrome fills from the tags and its Last.fm
	 * agent. Jellyfin: the item's `ExternalUrls`, which it builds from its
	 * provider ids. Empty is a normal answer.
	 */
	getExternalLinks(cred: StoredCredential, kind: 'album' | 'artist', id: string): Promise<ExternalLink[]>;

	/** Every genre with at least one album, sorted by name. */
	getGenres(cred: StoredCredential): Promise<Genre[]>;
	/** Albums in one genre, by name, a page at a time. */
	getGenreAlbums(cred: StoredCredential, genreId: string, limit: number, offset: number): Promise<Album[]>;
	/** Up to `limit` songs from one genre in random order, for playing it. */
	getGenreSongs(cred: StoredCredential, genreId: string, limit: number): Promise<Song[]>;

	/**
	 * A folder of the library as it is on disk, or the top with `id` null. An
	 * id that is not a folder is `not_found`.
	 *
	 * Subsonic: `getMusicFolders` for the libraries, `getIndexes` for the first
	 * level of one, `getMusicDirectory` below that. Navidrome 0.55 and later
	 * answer from the folders on disk, earlier versions make up a tree of
	 * artists and albums. Jellyfin: the music libraries from `/UserViews`, then
	 * `/Items?ParentId=` (plain folders, and a folder of tracks as its album).
	 */
	getFolder(cred: StoredCredential, id: string | null): Promise<Folder>;

	getPlaylists(cred: StoredCredential): Promise<Playlist[]>;
	getPlaylist(cred: StoredCredential, id: string): Promise<PlaylistDetail>;
	getSongs(cred: StoredCredential, ids: string[]): Promise<Song[]>;
	getRandomSongs(cred: StoredCredential, limit: number): Promise<Song[]>;
	getStarred(cred: StoredCredential): Promise<SearchResults>;
	search(cred: StoredCredential, query: string, limit: number): Promise<SearchResults>;

	/**
	 * Songs alone for a search, for matching an imported playlist: one call
	 * where `search` makes three on Jellyfin. Subsonic's `search3` with no
	 * albums or artists asked for; Navidrome matches every word of the query
	 * in the title, the artist or the album. Jellyfin's `searchTerm`, which
	 * matches the title.
	 */
	searchSongs(cred: StoredCredential, query: string, limit: number): Promise<Song[]>;

	/**
	 * The file of each entry of a playlist, in its order, as the server names
	 * it, for an M3U export; null for an entry it gives none for. Navidrome's
	 * `path` on `getPlaylist`, relative to its music folder. Jellyfin's `Path`
	 * on the playlist's items, as the server sees its disk.
	 */
	getPlaylistPaths(cred: StoredCredential, id: string): Promise<(string | null)[]>;

	setStarred(cred: StoredCredential, id: string, kind: StarKind, starred: boolean): Promise<void>;

	/**
	 * Sets the listener's rating of a song or an album, 1 to 5, or clears it
	 * with 0. Subsonic's `setRating`, which Navidrome implements. Jellyfin keeps
	 * a like or a dislike and no scale, so the member is absent there and
	 * `rating` is null on everything it returns.
	 */
	setRating?(cred: StoredCredential, id: string, rating: number): Promise<void>;
	/**
	 * The libraries the music server gives this account, for the choice of which
	 * to browse (issue #365). Subsonic: `getMusicFolders`. Absent on Jellyfin.
	 */
	getLibraries?(cred: StoredCredential): Promise<{ id: string; name: string }[]>;

	/**
	 * The internet radio stations the server keeps, each with its stream's
	 * address: Subsonic's `getInternetRadioStations`. Jellyfin has none, so the
	 * member is absent there and the Radio page is not offered.
	 */
	getRadioStations?(cred: StoredCredential): Promise<RadioStationSource[]>;

	/** Lyrics for one track, or null when the server has none. */
	getLyrics(cred: StoredCredential, song: Song): Promise<Lyrics | null>;

	/** Creates a playlist, optionally seeded with tracks. Returns the new id. */
	createPlaylist(cred: StoredCredential, name: string, songIds: string[]): Promise<string>;
	renamePlaylist(cred: StoredCredential, id: string, name: string): Promise<void>;
	/** Makes a playlist of this account's visible to every account on the music server, or to this one alone. */
	setPlaylistPublic(cred: StoredCredential, id: string, isPublic: boolean): Promise<void>;
	addToPlaylist(cred: StoredCredential, id: string, songIds: string[]): Promise<void>;
	/**
	 * Removes entries by their position in the playlist. Subsonic removes by
	 * zero-based index and Jellyfin by a per-entry id, and the same song can
	 * be in a playlist twice.
	 */
	removeFromPlaylist(cred: StoredCredential, id: string, indices: number[]): Promise<void>;
	/**
	 * Moves the entry at position `from` to position `to`, the rest keeping
	 * their order. `songId` and `count` are what the caller saw: the song at
	 * `from` and the number of entries. If the playlist no longer matches
	 * (changed in another player since the page loaded), nothing is written and
	 * an `UpstreamError` of kind `conflict` is thrown.
	 */
	movePlaylistEntry(cred: StoredCredential, id: string, move: PlaylistMove): Promise<void>;
	/**
	 * Replaces every entry of a playlist with the given songs, in order. This
	 * is what a smart playlist Heddohon evaluates itself is written with
	 * (`smartplaylists.ts`), which only Jellyfin needs: Navidrome fills its
	 * own from the rules it keeps, so the member is present on the Jellyfin
	 * adapter alone. The new songs are added before the old entries are
	 * removed, so a failure mid-way leaves the old list beside some new
	 * entries rather than an empty playlist, and a later attempt finishes it.
	 */
	replacePlaylistSongs?(cred: StoredCredential, id: string, songIds: string[]): Promise<void>;
	deletePlaylist(cred: StoredCredential, id: string): Promise<void>;
	reportPlayback(cred: StoredCredential, report: PlaybackReport): Promise<void>;

	/**
	 * Every song the account has played, each with the time of its last play,
	 * for a one-time import into the history (`history.ts`).
	 *
	 * Both servers keep a count and the last date per song, and no log.
	 * Jellyfin: songs with `Filters=IsPlayed` and `UserData.LastPlayedDate`, a
	 * page at a time. Subsonic: every song through `search3` with an empty
	 * query, which Navidrome answers with the whole library, keeping those with
	 * OpenSubsonic's `played`. A server that answers the empty query with
	 * nothing, or leaves `played` out, returns an empty list.
	 */
	getPlayedSongs(cred: StoredCredential): Promise<{ song: Song; playedAt: number }[]>;

	/**
	 * Every track in the library, a page at a time, to `onPage`, for the
	 * library report (`libraryreport.ts`). The same listing `getPlayedSongs`
	 * reads: `search3` with an empty query on Subsonic, which a server other
	 * than Navidrome may answer with nothing, and `/Items` on Jellyfin.
	 */
	forEachSong(cred: StoredCredential, onPage: (songs: Song[]) => void): Promise<void>;

	/** Byte-exact original file. Never transcoded. */
	openStream(
		cred: StoredCredential,
		songId: string,
		req: StreamRequest,
		transcode?: TranscodeRequest | null
	): Promise<UpstreamResponse>;
	openCover(cred: StoredCredential, coverId: string, size: number, req: StreamRequest): Promise<UpstreamResponse>;
	/**
	 * An album as one ZIP of its original files, with
	 * `content-type: application/zip`. A refusal (downloads switched off
	 * there) throws an `UpstreamError` of kind `forbidden`. Navidrome makes
	 * the ZIP itself through its `download` call; Jellyfin has no album
	 * archive, so its adapter stores one on the fly (`zipstream.ts`) from each
	 * track's original stream after checking `EnableContentDownloading`.
	 */
	openAlbumArchive(cred: StoredCredential, albumId: string, req: StreamRequest): Promise<UpstreamResponse>;
}
