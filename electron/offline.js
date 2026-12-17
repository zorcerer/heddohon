/**
 * Desktop offline downloads: audio and covers kept under the app profile for
 * one account at a time. The main process asks the saved server for the
 * original stream and cover, writes them beside a manifest, and the Downloads
 * window plays the files through the app's own media protocol.
 *
 * Download metadata is sanitized before it is stored. Only the fields the
 * offline library needs are kept, with ids and labels bounded in length.
 * Files are named by a SHA-256 of the server id, so no server string names a
 * path. The active account's folder is removed on sign-out, on a different
 * account signing in and when the saved server changes.
 */
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_SONGS = 1000;
const MAX_TEXT = 300;
const MAX_ID = 256;
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const KINDS = new Set(['album', 'playlist', 'track']);
const BACKENDS = new Set(['subsonic', 'jellyfin']);
const QUALITY_CODECS = new Set(['mp3', 'opus', 'aac']);
const QUALITY_BITRATES = new Set([96, 128, 192, 256, 320]);
const HEX_FILE = /^[a-f0-9]{64}$/;

const hash = (text) => createHash('sha256').update(String(text)).digest('hex');

function cleanText(value, max = MAX_TEXT) {
	if (typeof value !== 'string') return '';
	return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

const optionalText = (value, max = MAX_TEXT) => cleanText(value, max) || null;

function count(value) {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function integer(value) {
	const number = Number(value);
	return Number.isInteger(number) && number >= 0 ? number : null;
}

function sanitizeAccount(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const id = cleanText(raw.id, MAX_ID);
	const backend = typeof raw.backend === 'string' && BACKENDS.has(raw.backend) ? raw.backend : null;
	if (!id || !backend) return null;
	return {
		id,
		backend,
		username: optionalText(raw.username, MAX_ID),
		label: optionalText(raw.label, MAX_TEXT)
	};
}

function sanitizeSong(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('A track is missing.');
	const id = cleanText(raw.id, MAX_ID);
	if (!id) throw new Error('A track has no id.');
	return {
		id,
		title: cleanText(raw.title) || 'Untitled',
		artist: optionalText(raw.artist),
		album: optionalText(raw.album),
		albumId: optionalText(raw.albumId, MAX_ID),
		artistId: optionalText(raw.artistId, MAX_ID),
		coverArt: optionalText(raw.coverArt, MAX_ID),
		duration: count(raw.duration) ?? 0,
		track: integer(raw.track),
		disc: integer(raw.disc)
	};
}

function sanitizeQuality(raw) {
	if (raw === null || raw === undefined || raw === '' || raw === 'original') return null;
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Unknown download quality.');
	const codec = typeof raw.codec === 'string' && QUALITY_CODECS.has(raw.codec) ? raw.codec : null;
	const bitrateKbps = Number(raw.bitrateKbps ?? raw.bitrate);
	if (!codec || !QUALITY_BITRATES.has(bitrateKbps)) throw new Error('Unknown download quality.');
	return { codec, bitrateKbps };
}

function sanitizeCollection(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Nothing to download.');
	const kind = typeof raw.kind === 'string' && KINDS.has(raw.kind) ? raw.kind : null;
	if (!kind) throw new Error('Unknown download type.');
	const sourceId = cleanText(raw.sourceId, MAX_ID);
	if (!sourceId) throw new Error('The download has no id.');
	if (!Array.isArray(raw.songs) || raw.songs.length === 0) throw new Error('There are no tracks to download.');
	if (raw.songs.length > MAX_SONGS) throw new Error(`At most ${MAX_SONGS} tracks can be downloaded at once.`);
	const fallback = kind === 'album' ? 'Album' : kind === 'playlist' ? 'Playlist' : 'Track';
	const songs = raw.songs.map(sanitizeSong);
	return {
		id: `${kind}:${sourceId}`,
		kind,
		sourceId,
		title: cleanText(raw.title) || fallback,
		subtitle: optionalText(raw.subtitle),
		coverArt: optionalText(raw.coverArt, MAX_ID),
		quality: sanitizeQuality(raw.quality),
		songs
	};
}

const qualityKey = (quality) => (quality ? `${quality.codec}-${quality.bitrateKbps}` : '');
/** Original tracks keep the song id as their key; transcodes keep the song and quality. */
const trackKey = (songId, quality) => (quality ? `${songId}\u0000${qualityKey(quality)}` : songId);
const trackFile = (songId, quality) => hash(quality ? `transcode\n${songId}\n${qualityKey(quality)}` : songId);

const accountKey = (accountId) => hash(`account\n${accountId}`);

function accountFolder(root, accountId) {
	return path.join(root, accountKey(accountId));
}

function emptyLibrary(account) {
	return { version: 1, account, collections: {}, tracks: {}, covers: {} };
}

function loadLibrary(root, account) {
	const file = path.join(accountFolder(root, account.id), 'library.json');
	try {
		const found = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (!found || typeof found !== 'object' || Array.isArray(found)) return emptyLibrary(account);
		return {
			version: 1,
			account: { ...account },
			collections: found.collections && typeof found.collections === 'object' ? found.collections : {},
			tracks: found.tracks && typeof found.tracks === 'object' ? found.tracks : {},
			covers: found.covers && typeof found.covers === 'object' ? found.covers : {}
		};
	} catch {
		return emptyLibrary(account);
	}
}

function saveLibrary(root, account, library) {
	const folder = accountFolder(root, account.id);
	fs.mkdirSync(folder, { recursive: true });
	const file = path.join(folder, 'library.json');
	const beside = `${file}.tmp`;
	fs.writeFileSync(beside, JSON.stringify(library, null, '\t'), { mode: 0o600 });
	fs.chmodSync(beside, 0o600);
	fs.renameSync(beside, file);
}

class OfflineLibrary {
	#root;
	#getBaseUrl;
	#fetch;
	#getHeaders;
	#mediaBase;
	#onChange;
	#account = null;
	#library = null;
	#jobs = new Map();
	#running = false;

	constructor({ root, getBaseUrl, fetch, getHeaders = () => ({}), mediaBase = 'heddohon-media://', onChange = () => undefined }) {
		this.#root = root;
		this.#getBaseUrl = getBaseUrl;
		this.#fetch = fetch;
		this.#getHeaders = getHeaders;
		this.#mediaBase = mediaBase;
		this.#onChange = onChange;
	}

	get account() {
		return this.#account;
	}

	/**
	 * The signed-in account for the saved server, or null. A different account
	 * or a sign-out removes the previous account's files first.
	 */
	setAccount(raw) {
		const next = raw ? sanitizeAccount(raw) : null;
		if (raw && !next) return this.state();
		if (this.#account && (!next || this.#account.id !== next.id || this.#account.backend !== next.backend)) {
			this.#wipe(this.#account);
		}
		if (!next) {
			if (!this.#account) return this.state();
			this.#account = null;
			this.#library = null;
			this.#notify();
			return this.state();
		}
		if (this.#account && this.#account.id === next.id && this.#account.backend === next.backend) {
			const changed = JSON.stringify(this.#account) !== JSON.stringify(next);
			this.#account = next;
			if (this.#library) this.#library.account = next;
			if (changed) this.#save();
			return this.state();
		}
		this.#account = next;
		this.#library = loadLibrary(this.#root, next);
		this.#notify();
		return this.state();
	}

	state() {
		if (!this.#account || !this.#library) return { account: null, collections: [], jobs: [], totalBytes: 0 };
		const key = accountKey(this.#account.id);
		const library = this.#library;
		const collectionList = Object.values(library.collections)
			.map((collection) => {
				const songs = collection.songs.flatMap((id) => {
					const track = library.tracks[id];
					if (!track || !HEX_FILE.test(track.file ?? '')) return [];
					return [
						{
							id: track.id,
							title: track.title,
							artist: track.artist,
							album: track.album,
							albumId: track.albumId,
							artistId: track.artistId,
							coverArt: track.coverArt ?? null,
							duration: track.duration,
							track: track.track,
							disc: track.disc,
							size: track.size ?? 0,
							src: `${this.#mediaBase}audio/${key}/${track.file}`
						}
					];
				});
				return {
					id: collection.id,
					kind: collection.kind,
					sourceId: collection.sourceId,
					title: collection.title,
					subtitle: collection.subtitle ?? null,
					quality: collection.quality ?? null,
					cover: collection.cover && HEX_FILE.test(collection.cover.file ?? '') ? `${this.#mediaBase}cover/${key}/${collection.cover.file}` : null,
					addedAt: collection.addedAt ?? 0,
					size: songs.reduce((sum, song) => sum + song.size, 0),
					songs
				};
			})
			.sort((a, b) => b.addedAt - a.addedAt);
		return {
			account: { ...this.#account },
			collections: collectionList,
			totalBytes: Object.values(library.tracks).reduce((sum, track) => sum + (track.size ?? 0), 0),
			jobs: [...this.#jobs.values()].map((job) => ({ id: job.id, title: job.title, state: job.state, done: job.done, total: job.total, error: job.error }))
		};
	}

	/** Starts downloading a collection; progress arrives through `onChange`. */
	download(raw) {
		if (!this.#account || !this.#library) return { error: 'Sign in to download.' };
		let collection;
		try {
			collection = sanitizeCollection(raw);
		} catch (error) {
			return { error: error.message };
		}
		const current = this.#jobs.get(collection.id);
		if (current && (current.state === 'queued' || current.state === 'downloading')) return { id: collection.id, started: false };
		const job = {
			id: collection.id,
			title: collection.title,
			state: 'queued',
			done: 0,
			total: collection.songs.length,
			error: null,
			collection,
			cancelled: false,
			controller: new AbortController()
		};
		this.#jobs.set(job.id, job);
		this.#notify();
		void this.#drain();
		return { id: job.id, started: true };
	}

	cancel(collectionId) {
		const job = this.#jobs.get(collectionId);
		if (!job) return false;
		job.cancelled = true;
		job.controller.abort();
		this.#jobs.delete(collectionId);
		this.#notify();
		return true;
	}

	remove(collectionId) {
		if (!this.#account || !this.#library) return { error: 'Sign in to remove downloads.' };
		const job = this.#jobs.get(collectionId);
		if (job && (job.state === 'queued' || job.state === 'downloading')) return { error: 'That download is still running.' };
		if (!this.#library.collections[collectionId]) return { error: 'That download is not there.' };
		delete this.#library.collections[collectionId];
		this.#prune();
		this.#save();
		this.#notify();
		return { ok: true };
	}

	/** The stored file and media type for the active account's media protocol. */
	mediaInfo(key, kind, file) {
		if (!this.#account || !this.#library) return null;
		if (key !== accountKey(this.#account.id) || !HEX_FILE.test(file)) return null;
		if (kind === 'audio') {
			const track = Object.values(this.#library.tracks).find((entry) => entry.file === file);
			if (!track || !String(track.mime ?? '').startsWith('audio/')) return null;
			return { path: path.join(this.#root, key, 'songs', file), mime: track.mime };
		}
		if (kind === 'cover') {
			const cover = Object.values(this.#library.covers).find((entry) => entry.file === file);
			if (!cover || !String(cover.mime ?? '').startsWith('image/')) return null;
			return { path: path.join(this.#root, key, 'covers', file), mime: cover.mime };
		}
		return null;
	}

	#notify() {
		this.#onChange(this.state());
	}

	#save() {
		if (!this.#account || !this.#library) return;
		saveLibrary(this.#root, this.#account, this.#library);
	}

	#wipe(account) {
		for (const job of this.#jobs.values()) {
			job.cancelled = true;
			job.controller.abort();
		}
		this.#jobs.clear();
		try {
			fs.rmSync(accountFolder(this.#root, account.id), { recursive: true, force: true });
		} catch {
			// Already gone.
		}
	}

	#prune() {
		const library = this.#library;
		const account = this.#account;
		if (!library || !account) return;
		const folder = accountFolder(this.#root, account.id);
		const songsDir = path.join(folder, 'songs');
		const coversDir = path.join(folder, 'covers');
		const referenced = new Set();
		for (const collection of Object.values(library.collections)) {
			for (const id of collection.songs ?? []) referenced.add(id);
		}
		for (const [id, track] of Object.entries(library.tracks)) {
			if (referenced.has(id)) continue;
			delete library.tracks[id];
			if (HEX_FILE.test(track?.file ?? '')) fs.rmSync(path.join(songsDir, track.file), { force: true });
		}
		const usedCovers = new Set(Object.values(library.collections).map((collection) => collection.coverArt).filter(Boolean));
		for (const [coverArt, cover] of Object.entries(library.covers)) {
			if (usedCovers.has(coverArt)) continue;
			delete library.covers[coverArt];
			if (HEX_FILE.test(cover?.file ?? '')) fs.rmSync(path.join(coversDir, cover.file), { force: true });
		}
		for (const collection of Object.values(library.collections)) {
			collection.cover = collection.coverArt ? (library.covers[collection.coverArt] ?? null) : null;
		}
	}

	#expireJob(job, milliseconds) {
		const timer = setTimeout(() => {
			if (this.#jobs.get(job.id) !== job) return;
			this.#jobs.delete(job.id);
			this.#notify();
		}, milliseconds);
		timer.unref?.();
	}

	async #drain() {
		if (this.#running) return;
		this.#running = true;
		try {
			for (;;) {
				const job = [...this.#jobs.values()].find((entry) => entry.state === 'queued');
				if (!job) break;
				job.state = 'downloading';
				this.#notify();
				try {
					await this.#runJob(job);
					if (this.#jobs.get(job.id) !== job) continue;
					if (job.cancelled) {
						this.#jobs.delete(job.id);
						this.#notify();
						continue;
					}
					job.state = 'done';
					job.done = job.total;
					this.#notify();
					this.#expireJob(job, 1500);
				} catch (error) {
					if (this.#jobs.get(job.id) !== job) continue;
					if (job.cancelled) {
						this.#jobs.delete(job.id);
						this.#notify();
						continue;
					}
					job.state = 'error';
					job.error = error?.message || 'The download failed.';
					this.#notify();
					this.#expireJob(job, 5000);
				}
			}
		} finally {
			this.#running = false;
		}
	}

	async #runJob(job) {
		const account = this.#account;
		const library = this.#library;
		if (!account || !library) throw new Error('Sign in to download.');
		const baseUrl = this.#getBaseUrl();
		if (!baseUrl) throw new Error('No server is saved.');
		const collection = job.collection;
		const key = accountKey(account.id);
		const folder = path.join(this.#root, key);
		const songsDir = path.join(folder, 'songs');
		const coversDir = path.join(folder, 'covers');
		fs.mkdirSync(songsDir, { recursive: true });
		fs.mkdirSync(coversDir, { recursive: true });
		const createdSongs = [];
		const createdCovers = [];
		const pendingTracks = new Map();
		const request = async (url, type) => {
			const response = await this.#fetch(url, {
				method: 'GET',
				headers: { ...this.#getHeaders(), accept: `${type}/*,*/*` },
				credentials: 'include',
				signal: job.controller.signal
			});
			if (!response.ok) {
				if (response.status === 401 || response.status === 403) throw new Error('The server refused the download. Sign in again.');
				throw new Error(`The server answered ${response.status}.`);
			}
			const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
			return { response, mime };
		};
		const cancelled = () => job.cancelled || this.#account !== account || this.#library !== library;
		try {
			const quality = collection.quality ?? null;
			for (let index = 0; index < collection.songs.length; index++) {
				if (cancelled()) throw new Error('cancelled');
				const song = collection.songs[index];
				const keyForTrack = trackKey(song.id, quality);
				const existing = library.tracks[keyForTrack];
				let stored = null;
				if (existing && HEX_FILE.test(existing.file ?? '') && fs.existsSync(path.join(songsDir, existing.file))) {
					stored = { file: existing.file, mime: existing.mime, size: existing.size ?? 0 };
				} else {
					const streamUrl = `${baseUrl}/api/offline/${encodeURIComponent(song.id)}`;
					const query = quality ? `?codec=${encodeURIComponent(quality.codec)}&bitrate=${encodeURIComponent(quality.bitrateKbps)}` : '';
					const { response, mime } = await request(`${streamUrl}${query}`, 'audio');
					if (!mime.startsWith('audio/')) throw new Error('The server did not send audio.');
					if (!response.body) throw new Error('The server sent no audio.');
					const file = trackFile(song.id, quality);
					const temporary = path.join(songsDir, `${file}.part-${randomBytes(4).toString('hex')}`);
					const handle = await fsp.open(temporary, 'w');
					let size = 0;
					try {
						const reader = response.body.getReader();
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							if (cancelled()) throw new Error('cancelled');
							const chunk = Buffer.from(value);
							await handle.write(chunk);
							size += chunk.length;
						}
						if (cancelled()) throw new Error('cancelled');
						await handle.close();
					} catch (error) {
						await handle.close().catch(() => undefined);
						await fsp.rm(temporary, { force: true }).catch(() => undefined);
						throw error;
					}
					await fsp.rename(temporary, path.join(songsDir, file));
					createdSongs.push(file);
					stored = { file, mime, size };
				}
				pendingTracks.set(keyForTrack, { ...song, ...stored });
				job.done = index + 1;
				this.#notify();
			}

			let coverRecord = null;
			if (collection.coverArt) {
				const existing = library.covers[collection.coverArt];
				if (existing && HEX_FILE.test(existing.file ?? '') && fs.existsSync(path.join(coversDir, existing.file))) {
					coverRecord = existing;
				} else {
					const { response, mime } = await request(`${baseUrl}/api/cover/${encodeURIComponent(collection.coverArt)}?size=256`, 'image');
					if (!mime.startsWith('image/')) throw new Error('The server did not send an image.');
					const length = Number(response.headers.get('content-length'));
					if (Number.isFinite(length) && length > MAX_COVER_BYTES) throw new Error('The cover was too large.');
					const body = Buffer.from(await response.arrayBuffer());
					if (body.length > MAX_COVER_BYTES) throw new Error('The cover was too large.');
					const file = hash(`cover:${collection.coverArt}`);
					await fsp.writeFile(path.join(coversDir, file), body, { mode: 0o600 });
					createdCovers.push(file);
					coverRecord = { file, mime };
				}
			}
			if (cancelled()) throw new Error('cancelled');

			for (const [id, track] of pendingTracks) library.tracks[id] = track;
			if (collection.coverArt && coverRecord) library.covers[collection.coverArt] = coverRecord;
			library.collections[collection.id] = {
				id: collection.id,
				kind: collection.kind,
				sourceId: collection.sourceId,
				title: collection.title,
				subtitle: collection.subtitle,
				coverArt: collection.coverArt,
				quality,
				cover: coverRecord,
				addedAt: Date.now(),
				songs: collection.songs.map((song) => trackKey(song.id, quality))
			};
			this.#prune();
			this.#save();
		} catch (error) {
			for (const file of createdSongs) {
				await fsp.rm(path.join(songsDir, file), { force: true }).catch(() => undefined);
			}
			for (const file of createdCovers) {
				await fsp.rm(path.join(coversDir, file), { force: true }).catch(() => undefined);
			}
			throw error;
		}
	}
}

module.exports = { OfflineLibrary, sanitizeAccount, sanitizeCollection, sanitizeQuality, accountKey };
