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

export interface OfflineCollection {
	id: string;
	kind: 'album' | 'playlist' | 'track';
	sourceId: string;
	title: string;
	subtitle: string | null;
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

interface OfflineBridge {
	identify(account: OfflineAccount | null): Promise<OfflineState | null>;
	state(): Promise<OfflineState | null>;
	download(collection: unknown): Promise<{ id?: string; started?: boolean; error?: string }>;
	remove(id: string): Promise<{ ok?: boolean; error?: string }>;
	cancel(id: string): Promise<boolean>;
	openLibrary(): Promise<boolean>;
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

	constructor() {
		if (!this.#bridge) return;
		this.#bridge.onChange((state) => {
			if (state) this.state = state;
		});
	}

	get available(): boolean {
		return this.#bridge !== null;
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

	async download(collection: {
		kind: 'album' | 'playlist' | 'track';
		sourceId: string;
		title: string;
		subtitle?: string | null;
		coverArt?: string | null;
		songs: Song[];
	}): Promise<{ id?: string; started?: boolean; error?: string }> {
		if (!this.#bridge) return { error: 'Offline downloads need the desktop app.' };
		return this.#bridge.download({
			kind: collection.kind,
			sourceId: collection.sourceId,
			title: collection.title,
			subtitle: collection.subtitle ?? null,
			coverArt: collection.coverArt ?? null,
			songs: collection.songs.map(payloadSong)
		});
	}

	downloadAlbum(album: AlbumDetail) {
		return this.download({
			kind: 'album',
			sourceId: album.id,
			title: album.name,
			subtitle: album.artist,
			coverArt: album.coverArt,
			songs: album.songs
		});
	}

	downloadPlaylist(playlist: PlaylistDetail) {
		return this.download({
			kind: 'playlist',
			sourceId: playlist.id,
			title: playlist.name,
			subtitle: playlist.owner,
			coverArt: playlist.coverArt,
			songs: playlist.songs
		});
	}

	downloadSong(song: Song) {
		return this.download({
			kind: 'track',
			sourceId: song.id,
			title: song.title,
			subtitle: song.artist,
			coverArt: song.coverArt,
			songs: [song]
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
