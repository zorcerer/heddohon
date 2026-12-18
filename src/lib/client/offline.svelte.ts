/**
 * The desktop app's offline Downloads library, spoken to through the preload's
 * `heddohonOffline` bridge. The bridge is absent in a browser, so every method
 * does nothing there.
 */
import { browser } from '$app/env';
import type { AlbumDetail, PlaylistDetail, Song } from '#lib/types.ts';

export interface OfflineAccount {
	id: string;
	backend: 'subsonic' | 'jellyfin';
	username: string | null;
	label: string | null;
}

export interface OfflineQuality {
	codec: 'mp3' | 'opus' | 'aac';
	bitrateKbps: number;
}

export type OfflineFormat = 'original' | OfflineQuality['codec'];

export const OFFLINE_FORMATS: ReadonlyArray<{ value: OfflineFormat; label: string }> = [
	{ value: 'original', label: 'Original file' },
	{ value: 'mp3', label: 'MP3' },
	{ value: 'aac', label: 'AAC' },
	{ value: 'opus', label: 'Opus' }
];

export const OFFLINE_BITRATES = [96, 128, 192, 256, 320] as const;

export interface OfflineCollection {
	id: string;
	kind: 'album' | 'playlist' | 'track';
	sourceId: string;
	title: string;
	subtitle: string | null;
	quality: OfflineQuality | null;
	cover: string | null;
	addedAt: number;
	size: number;
	songs: Array<{
		id: string;
		title: string;
		artist: string | null;
		album: string | null;
		albumId: string | null;
		artistId: string | null;
		coverArt: string | null;
		duration: number;
		track: number | null;
		disc: number | null;
		size: number;
		src: string;
	}>;
}

export interface OfflineJob {
	id: string;
	title: string;
	state: 'queued' | 'downloading' | 'done' | 'error';
	done: number;
	total: number;
	error: string | null;
}

export interface OfflineState {
	account: OfflineAccount | null;
	collections: OfflineCollection[];
	jobs: OfflineJob[];
	totalBytes: number;
}

export interface OfflineCollectionInput {
	kind: 'album' | 'playlist' | 'track';
	sourceId: string;
	title: string;
	subtitle?: string | null;
	coverArt?: string | null;
	songs: Song[];
}

interface OfflinePending extends OfflineCollectionInput {
	key: string;
	defaultQuality: OfflineQuality | null;
}

interface OfflineBridge {
	identify(account: OfflineAccount | null): Promise<OfflineState | null>;
	state(): Promise<OfflineState | null>;
	download(collection: unknown): Promise<{ id?: string; started?: boolean; error?: string }>;
	remove(id: string): Promise<{ ok?: boolean; error?: string }>;
	cancel(id: string): Promise<boolean>;
	openLibrary(): Promise<boolean>;
	reconnect(): Promise<boolean>;
	onChange(callback: (state: OfflineState) => void): void;
}

const EMPTY: OfflineState = { account: null, collections: [], jobs: [], totalBytes: 0 };

function payloadSong(song: Song) {
	return {
		id: song.id,
		title: song.title,
		artist: song.artist,
		album: song.album,
		albumId: song.albumId,
		artistId: song.artistId,
		coverArt: song.coverArt,
		duration: song.duration,
		track: song.track,
		disc: song.disc
	};
}

class DesktopOffline {
	#bridge: OfflineBridge | null = browser
		? ((globalThis as { heddohonOffline?: OfflineBridge }).heddohonOffline ?? null)
		: null;
	#identified: string | null | undefined = undefined;
	state = $state<OfflineState>(EMPTY);
	pending = $state<OfflinePending | null>(null);
	/** Whether the saved server answered the latest check; false while Heddohon cannot be reached. */
	reachable = $state(true);
	#watching = false;

	constructor() {
		if (!this.#bridge) return;
		this.#bridge.onChange((state) => {
			if (state) this.state = state;
		});
	}

	get available(): boolean {
		return this.#bridge !== null;
	}

	get runningJobs(): number {
		return this.state.jobs.filter((job) => job.state === 'queued' || job.state === 'downloading').length;
	}

	/** Watches whether the saved server still answers, for the Downloads tab's Reconnect button. */
	watch() {
		if (!browser || !this.#bridge || this.#watching) return;
		this.#watching = true;
		const check = async () => {
			try {
				const response = await fetch('/manifest.webmanifest', { cache: 'no-store' });
				this.reachable = response.ok && response.headers.has('x-heddohon');
			} catch {
				this.reachable = false;
			}
		};
		void check();
		setInterval(() => {
			if (document.visibilityState !== 'hidden') void check();
		}, 5000);
		addEventListener('online', () => void check());
	}

	async reconnect(): Promise<boolean> {
		return this.#bridge ? this.#bridge.reconnect() : false;
	}

	async openLibrary(): Promise<boolean> {
		return this.#bridge ? this.#bridge.openLibrary() : false;
	}

	async identify(account: OfflineAccount | null): Promise<void> {
		if (!this.#bridge) return;
		const key = account ? `${account.id}\u0000${account.backend}\u0000${account.username ?? ''}\u0000${account.label ?? ''}` : null;
		if (key === this.#identified) return;
		const state = await this.#bridge.identify(account);
		if (!state) return;
		this.#identified = key;
		this.state = state;
	}

	async refresh(): Promise<void> {
		if (!this.#bridge) return;
		const state = await this.#bridge.state();
		if (state) this.state = state;
	}

	statusFor(id: string): 'none' | 'downloading' | 'downloaded' | 'error' {
		const job = this.state.jobs.find((entry) => entry.id === id);
		if (job && (job.state === 'queued' || job.state === 'downloading')) return 'downloading';
		if (this.state.collections.some((collection) => collection.id === id)) return 'downloaded';
		if (job?.state === 'error') return 'error';
		return 'none';
	}

	jobFor(id: string): OfflineJob | null {
		return this.state.jobs.find((entry) => entry.id === id) ?? null;
	}

	collectionFor(id: string): OfflineCollection | null {
		return this.state.collections.find((collection) => collection.id === id) ?? null;
	}

	/** Opens the quality popup for a collection before it is downloaded. */
	prompt(collection: OfflineCollectionInput) {
		if (!this.#bridge) return;
		const key = `${collection.kind}:${collection.sourceId}`;
		const existing = this.collectionFor(key);
		this.pending = {
			...collection,
			key,
			defaultQuality: existing?.quality ?? null
		};
	}

	promptAlbum(album: AlbumDetail) {
		this.prompt({
			kind: 'album',
			sourceId: album.id,
			title: album.name,
			subtitle: album.artist,
			coverArt: album.coverArt,
			songs: album.songs
		});
	}

	promptPlaylist(playlist: PlaylistDetail) {
		this.prompt({
			kind: 'playlist',
			sourceId: playlist.id,
			title: playlist.name,
			subtitle: playlist.owner,
			coverArt: playlist.coverArt,
			songs: playlist.songs
		});
	}

	promptSong(song: Song) {
		this.prompt({
			kind: 'track',
			sourceId: song.id,
			title: song.title,
			subtitle: song.artist,
			coverArt: song.coverArt,
			songs: [song]
		});
	}

	/** Starts the pending download at the chosen quality and closes the popup. */
	async confirm(quality: OfflineQuality | null): Promise<{ id?: string; started?: boolean; error?: string }> {
		const pending = this.pending;
		this.pending = null;
		if (!pending) return { error: 'Nothing to download.' };
		return this.download(
			{
				kind: pending.kind,
				sourceId: pending.sourceId,
				title: pending.title,
				subtitle: pending.subtitle ?? null,
				coverArt: pending.coverArt ?? null,
				songs: pending.songs
			},
			quality
		);
	}

	cancelPrompt() {
		this.pending = null;
	}

	async download(
		collection: OfflineCollectionInput,
		quality: OfflineQuality | null = null
	): Promise<{ id?: string; started?: boolean; error?: string }> {
		if (!this.#bridge) return { error: 'Offline downloads need the desktop app.' };
		return this.#bridge.download({
			kind: collection.kind,
			sourceId: collection.sourceId,
			title: collection.title,
			subtitle: collection.subtitle ?? null,
			coverArt: collection.coverArt ?? null,
			quality: quality ? { codec: quality.codec, bitrateKbps: quality.bitrateKbps } : null,
			songs: collection.songs.map(payloadSong)
		});
	}

	async remove(id: string): Promise<{ ok?: boolean; error?: string }> {
		if (!this.#bridge) return { error: 'Offline downloads need the desktop app.' };
		return this.#bridge.remove(id);
	}

	async cancel(id: string): Promise<boolean> {
		return this.#bridge ? this.#bridge.cancel(id) : false;
	}
}

export const offline = new DesktopOffline();

/** The collection's tracks as the player takes them, from their downloaded files. */
export function songsOf(collection: OfflineCollection): Song[] {
	return collection.songs.map((song) => ({
		id: song.id,
		title: song.title,
		albumId: song.albumId,
		album: song.album,
		artistId: song.artistId,
		artist: song.artist,
		albumArtist: song.artist,
		duration: song.duration,
		track: song.track,
		disc: song.disc,
		year: null,
		genre: null,
		coverArt: song.coverArt,
		starred: false,
		starredAt: null,
		playCount: null,
		rating: null,
		createdAt: null,
		lastPlayedAt: null,
		quality: {
			format: collection.quality?.codec ?? null,
			bitrateKbps: collection.quality?.bitrateKbps ?? null,
			bitDepth: null,
			sampleRateHz: null,
			channels: null,
			sizeBytes: song.size || null,
			highResolution: false,
			lossless: false
		},
		replayGain: null,
		offline: { src: song.src, cover: collection.cover }
	}));
}
