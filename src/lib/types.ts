/**
 * The vocabulary the UI speaks. Both the Subsonic and the Jellyfin adapters
 * translate into these shapes, so no component ever branches on backend kind.
 */

export type BackendKind = 'subsonic' | 'jellyfin';

/** What the server knows about the audio itself, used for the quality badge. */
/** An internet radio station from the music server's list. The stream's address stays on the server. */
export interface RadioStation {
	id: string;
	name: string;
	/** The station's own page, when the server has one and it is an http or https address. */
	homePage: string | null;
}

export interface AudioQuality {
	/** Container/codec hint, e.g. `flac`, `mp3`, `opus`. */
	format: string | null;
	/** Average bitrate in kbps as reported upstream. */
	bitrateKbps: number | null;
	/** e.g. 16, 24, 32. Null when the server does not report it. */
	bitDepth: number | null;
	/** e.g. 44100, 96000, 192000. */
	sampleRateHz: number | null;
	channels: number | null;
	/** File size in bytes, when known. */
	sizeBytes: number | null;
	/** True when depth >= 24 or rate > 48 kHz on a lossless codec. */
	highResolution: boolean;
	lossless: boolean;
}

/**
 * Loudness correction the server reports for a file, in dB and as linear
 * peaks. Any field is null when the file or the server does not carry it.
 */
export interface ReplayGain {
	trackGain: number | null;
	albumGain: number | null;
	trackPeak: number | null;
	albumPeak: number | null;
	/** From sound analysis and not the file's tags (`analysis/results.ts`). */
	measured?: true;
}

export interface Song {
	id: string;
	title: string;
	/** The server's sort title (Jellyfin's `SortName`), where it sends one. */
	sortName?: string | null;
	albumId: string | null;
	album: string | null;
	artistId: string | null;
	artist: string | null;
	albumArtist: string | null;
	/** Seconds. */
	duration: number;
	track: number | null;
	disc: number | null;
	year: number | null;
	genre: string | null;
	coverArt: string | null;
	starred: boolean;
	/** Epoch millis it was starred, where the server reports it (Subsonic does, Jellyfin does not). */
	starredAt: number | null;
	playCount: number | null;
	/**
	 * The listener's own rating, 1 to 5 stars, or 0 for none. Null where the
	 * server keeps no ratings: Jellyfin has only likes, so it is always null there.
	 */
	rating: number | null;
	/** Epoch millis the track was added to the library, where the server reports it. */
	createdAt: number | null;
	/** Epoch millis the account last played it, where the server reports it; null for never. */
	lastPlayedAt: number | null;
	quality: AudioQuality;
	/** Null when the server reports no loudness data for the file. */
	replayGain: ReplayGain | null;
	/**
	 * The tempo and key sound analysis measured, where it has: the player
	 * chooses each crossfade's length from them (issue #324,
	 * `client/transition.ts`). The tonic is 0 for C to 11 for B.
	 */
	sound?: { tempo: number; tempoConfidence: number; key: { tonic: number; minor: boolean } | null };
	/** Set where sound analysis has measured the file as it is now: a "Sounds like this" mix can start from it (issue #323). */
	analysed?: boolean;
	/**
	 * Set on an internet radio station standing in the queue as a track: a
	 * stream with no end, no place to seek to and nothing to report as played.
	 * Its id is `radio:` and the station's id; see `client/radio.ts`.
	 */
	live?: boolean;
	/**
	 * Set on a track a listen-together member added to the host's queue: the
	 * addition's id, and the member's name for the queue to show. It is in the
	 * host's browser only; the server says again which tracks are additions
	 * after a reload (`client/together.svelte.ts`).
	 */
	addedBy?: { entry: string; name: string };
	/**
	 * Set on a track played from the desktop app's downloaded music: its file
	 * and cover in the app's `heddohon-media://` scheme. The server never sends
	 * it and the saved queue keeps ids alone.
	 */
	offline?: { src: string; cover?: string | null };
}

export interface Album {
	id: string;
	name: string;
	artistId: string | null;
	artist: string | null;
	year: number | null;
	genre: string | null;
	songCount: number | null;
	/** Seconds. */
	duration: number | null;
	coverArt: string | null;
	starred: boolean;
	/** Epoch millis it was starred, where the server reports it. */
	starredAt: number | null;
	/** As on `Song`: 0 to 5, or null where the server keeps no ratings or did not say. */
	rating: number | null;
	/** Epoch millis the album was added to the library, when known. */
	createdAt: number | null;
	/**
	 * What the server calls the release, in MusicBrainz's words ("Album", "EP",
	 * "Single", "Live", "Compilation"), where it says: OpenSubsonic's
	 * `releaseTypes`. Absent or null where it does not; see `releases.ts`.
	 */
	releaseTypes?: string[] | null;
	/**
	 * Which version of the release this is ("Deluxe Edition", "2011 Remaster"),
	 * where the server says: OpenSubsonic's `version`, which Navidrome fills
	 * from the ALBUMVERSION tag. Absent or null where it does not; Jellyfin
	 * keeps none. Shown with the name by `albumTitle` (`releases.ts`).
	 */
	version?: string | null;
}

export interface AlbumDetail extends Album {
	songs: Song[];
}

export interface Artist {
	id: string;
	name: string;
	albumCount: number | null;
	coverArt: string | null;
	starred: boolean;
	/** Epoch millis it was starred, where the server reports it. */
	starredAt: number | null;
}

export interface ArtistDetail extends Artist {
	albums: Album[];
	biography: string | null;
	topSongs: Song[];
}

/**
 * A genre as the music server names it. `id` is what the server looks albums
 * up by: the name itself on Subsonic, an item id on Jellyfin.
 */
export interface Genre {
	id: string;
	name: string;
	albumCount: number | null;
	songCount: number | null;
}

export interface Playlist {
	id: string;
	name: string;
	comment: string | null;
	songCount: number | null;
	duration: number | null;
	coverArt: string | null;
	/** Whose it is. Navidrome names the user; Jellyfin names nobody, and `editable` says whether it is this account's. */
	owner: string | null;
	/** Whether every account on the music server can see and play it. */
	isPublic: boolean;
	/**
	 * Whether it is this account's own, and so one it may rename, change, delete,
	 * share or make public. Another user's public playlist is listed and played,
	 * and the music server refuses any change to it.
	 */
	editable: boolean;
	/**
	 * Whether songs can be added to it, removed and moved: `editable`, unless
	 * the music server fills it itself. Navidrome does for a smart playlist and
	 * for one kept in step with an M3U file, which it marks `readonly` and
	 * refuses any change to the entries of (code 50), while a rename or a
	 * change of who sees it still goes through.
	 */
	tracksEditable: boolean;
	/** Epoch millis the playlist was created, when the server reports it. */
	createdAt: number | null;
	/** Epoch millis it was last modified. */
	changedAt: number | null;
}

export interface PlaylistDetail extends Playlist {
	songs: Song[];
}

/** A folder as a link: where it is and what it is called. */
export interface FolderRef {
	id: string;
	name: string;
	coverArt: string | null;
}

/**
 * A folder of the library as it is laid out on disk, with what is in it. The
 * top (`id` null) holds the server's libraries, or the first level of the only
 * one.
 */
export interface Folder {
	id: string | null;
	name: string;
	/** The folders above this one, from the top down, not counting the top itself. */
	parents: FolderRef[];
	folders: FolderRef[];
	/** The tracks directly in this folder, not those in folders below it. */
	songs: Song[];
}

export interface SearchResults {
	albums: Album[];
	artists: Artist[];
	songs: Song[];
}

export type AlbumSort =
	| 'recentlyAdded'
	| 'recentlyPlayed'
	| 'mostPlayed'
	| 'alphabetical'
	| 'byArtist'
	| 'byYear'
	| 'random'
	| 'starred';

/** One line of lyrics. `timeMs` is present only for synced lyrics. */
export interface LyricLine {
	timeMs: number | null;
	text: string;
}

export interface Lyrics {
	/** True when every line carries a timestamp and can follow playback. */
	synced: boolean;
	lines: LyricLine[];
	/** Whatever the server knows about where these came from. */
	artist: string | null;
	title: string | null;
	/** Where the words came from, when not the music server. */
	source?: 'lrclib';
}

export type PlaylistSort = 'recentlyUpdated' | 'recentlyAdded' | 'alphabetical' | 'trackCount' | 'duration';

export interface AlbumQuery {
	sort: AlbumSort;
	limit: number;
	offset: number;
}

/** What every entity type can be favourited as. */
export type StarKind = 'song' | 'album' | 'artist';

/** What can be given a star rating. */
export type RatingKind = 'song' | 'album';

/** What an instant mix is made from. */
export type MixSeed = 'song' | 'album' | 'artist';

/**
 * A page about an album or an artist on another site, as the music server
 * records it: MusicBrainz, Last.fm, TheAudioDB. `url` is http or https
 * (`suggestions.ts` drops anything else).
 */
export interface ExternalLink {
	label: string;
	url: string;
}
