/** The desktop offline library's storage and download parts, under Node. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { OfflineLibrary, sanitizeAccount, sanitizeCollection, sanitizeQuality, accountKey } = require('../offline.js');

const ACCOUNT = { id: 'account-1', backend: 'subsonic', username: 'ada', label: 'Mock Navidrome' };
const ALBUM = {
	kind: 'album',
	sourceId: 'al1',
	title: 'First Album',
	subtitle: 'Artist One',
	coverArt: 'al-1',
	songs: [
		{ id: 's1a', title: 'Song 1a', artist: 'Artist One', album: 'First Album', albumId: 'al1', coverArt: 'al-1', duration: 120, track: 1, disc: 1 },
		{ id: 's1b', title: 'Song 1b', artist: 'Artist One', album: 'First Album', albumId: 'al1', duration: 180, track: 2, disc: 1 }
	]
};

const until = async (check, ms = 5000) => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((done) => setTimeout(done, 20));
	}
	assert.fail('timed out');
};

describe('offline download metadata', () => {
	test('sanitizes accounts and collections while keeping path names impossible', () => {
		assert.deepEqual(sanitizeAccount(ACCOUNT), ACCOUNT);
		assert.equal(sanitizeAccount({ id: '../x', backend: 'subsonic' }).id, '../x');
		assert.equal(sanitizeAccount({ id: '', backend: 'subsonic' }), null);
		assert.equal(sanitizeAccount({ id: 'x', backend: 'other' }), null);
		const collection = sanitizeCollection({
			kind: 'album',
			sourceId: 'al1',
			title: '  Album  ',
			subtitle: 'Artist',
			coverArt: 'al-1',
			songs: [{ id: 's1a', title: 'Song', artist: 'Artist', duration: 12, track: 1 }]
		});
		assert.equal(collection.id, 'album:al1');
		assert.equal(collection.title, 'Album');
		assert.equal(collection.songs[0].duration, 12);
		assert.throws(() => sanitizeCollection({ kind: 'other', sourceId: 'x', songs: [{ id: 'a' }] }));
		assert.throws(() => sanitizeCollection({ kind: 'album', sourceId: 'x', songs: [] }));
		assert.equal(sanitizeQuality(null), null);
		assert.equal(sanitizeQuality('original'), null);
		assert.deepEqual(sanitizeQuality({ codec: 'opus', bitrateKbps: 128 }), { codec: 'opus', bitrateKbps: 128 });
		for (const invalid of [{ codec: 'ogg', bitrateKbps: 128 }, { codec: 'mp3', bitrateKbps: 64 }, 'high']) {
			assert.throws(() => sanitizeQuality(invalid));
		}
	});
});

describe('the offline library', () => {
	let root;
	let active;
	let fetchLog;
	let failNext;
	let requests;

	before(() => {
		root = mkdtempSync(join(tmpdir(), 'heddohon-offline-'));
	});
	after(() => rmSync(root, { recursive: true, force: true }));

	const makeLibrary = () =>
		new OfflineLibrary({
			root,
			getBaseUrl: () => 'http://music.example',
			headers: () => ({}),
			getHeaders: () => ({ 'X-Front-Token': 'letmein' }),
			fetch: async (url, init) => {
				requests.push({ url, headers: init.headers });
				if (failNext) {
					const status = failNext;
					failNext = null;
					return new Response('no', { status });
				}
				if (url.includes('/api/offline/')) {
					const id = decodeURIComponent(url.split('/api/offline/')[1].split('?')[0]);
					const kind = url.includes('codec=') ? 'audio/mpeg' : 'audio/wav';
					return new Response(new TextEncoder().encode(`audio-${url}`), { headers: { 'content-type': kind } });
				}
				if (url.includes('/api/cover/')) return new Response('cover-bytes', { headers: { 'content-type': 'image/png' } });
				return new Response('missing', { status: 404 });
			},
			onChange: (state) => {
				fetchLog.push(state);
			}
		});

	beforeEach(() => {
		fetchLog = [];
		requests = [];
		failNext = null;
		if (active) active.setAccount(null);
		active = makeLibrary();
	});

	test('downloads a collection, reuses its files for another collection and removes unreferenced files', async () => {
		active.setAccount(ACCOUNT);
		assert.equal(active.state().account.id, ACCOUNT.id);
		const started = active.download(ALBUM);
		assert.deepEqual(started, { id: 'album:al1', started: true });
		assert.deepEqual(active.download(ALBUM), { id: 'album:al1', started: false });
		await until(() => active.state().collections.length === 1);
		const state = active.state();
		assert.equal(state.collections[0].title, 'First Album');
		assert.equal(state.collections[0].quality, null);
		assert.deepEqual(
			state.collections[0].songs.map((song) => song.title),
			['Song 1a', 'Song 1b']
		);
		assert.equal(state.collections[0].songs[0].coverArt, 'al-1');
		assert.equal(state.collections[0].cover, `heddohon-media://cover/${accountKey(ACCOUNT.id)}/${state.collections[0].cover.split('/').pop()}`);
		assert.ok(state.totalBytes > 0);
		assert.equal(requests.length, 3, 'two streams and one cover');
		assert.ok(requests.every((entry) => entry.headers['X-Front-Token'] === 'letmein'));
		const folder = join(root, accountKey(ACCOUNT.id));
		const manifest = JSON.parse(readFileSync(join(folder, 'library.json'), 'utf8'));
		assert.equal(Object.keys(manifest.tracks).length, 2);
		assert.equal(readdirSync(join(folder, 'songs')).length, 2);
		assert.equal(readdirSync(join(folder, 'covers')).length, 1);
		const audioFile = manifest.tracks.s1a.file;
		const coverFile = manifest.covers['al-1'].file;
		assert.ok(active.mediaInfo(accountKey(ACCOUNT.id), 'audio', audioFile));
		assert.equal(active.mediaInfo(accountKey(ACCOUNT.id), 'audio', coverFile), null);
		assert.equal(active.mediaInfo(accountKey('other'), 'audio', audioFile), null);

		const playlist = {
			kind: 'playlist',
			sourceId: 'pl1',
			title: 'Mix',
			coverArt: 'al-1',
			songs: [ALBUM.songs[0], { id: 's9a', title: 'Song 9a', artist: 'Other', duration: 60 }]
		};
		requests = [];
		assert.equal(active.download(playlist).started, true);
		await until(() => active.state().collections.length === 2);
		assert.equal(requests.length, 1, 'only the new track was fetched; the cover and first track were reused');
		await until(() => active.state().collections.every((collection) => !collection.songs.some((song) => !song.src)));
		const withPlaylist = JSON.parse(readFileSync(join(folder, 'library.json'), 'utf8'));
		const playlistTrackFile = withPlaylist.tracks.s9a.file;
		assert.equal(existsSync(join(folder, 'songs', playlistTrackFile)), true);
		const removed = active.remove('playlist:pl1');
		assert.deepEqual(removed, { ok: true });
		assert.equal(active.state().collections.length, 1);
		assert.equal(existsSync(join(folder, 'songs', playlistTrackFile)), false);

		// Removing the album removes the files it held.
		const beforeRemove = JSON.parse(readFileSync(join(folder, 'library.json'), 'utf8'));
		const albumTrackFile = beforeRemove.tracks.s1a.file;
		active.remove('album:al1');
		assert.equal(active.state().collections.length, 0);
		assert.equal(existsSync(join(folder, 'songs', albumTrackFile)), false);
		assert.equal(existsSync(join(folder, 'covers', coverFile)), false);
	});

	test('keeps a quality per download, requests the chosen transcode and replaces old tracks', async () => {
		active.setAccount(ACCOUNT);
		active.download(ALBUM);
		await until(() => active.state().collections.length === 1);
		const folder = join(root, accountKey(ACCOUNT.id));
		const originalManifest = JSON.parse(readFileSync(join(folder, 'library.json'), 'utf8'));
		const originalFile = originalManifest.tracks.s1a.file;
		requests = [];
		const started = active.download({ ...ALBUM, quality: { codec: 'opus', bitrateKbps: 128 } });
		assert.equal(started.started, true);
		await until(() => active.state().collections[0]?.quality?.codec === 'opus');
		assert.deepEqual(active.state().collections[0].quality, { codec: 'opus', bitrateKbps: 128 });
		const transcoded = requests.filter((entry) => entry.url.includes('/api/offline/')).map((entry) => new URL(entry.url).pathname + new URL(entry.url).search);
		assert.deepEqual(transcoded, ['/api/offline/s1a?codec=opus&bitrate=128', '/api/offline/s1b?codec=opus&bitrate=128']);
		const manifest = JSON.parse(readFileSync(join(folder, 'library.json'), 'utf8'));
		const transcodedTrack = Object.values(manifest.tracks).find((track) => track.id === 's1a');
		assert.notEqual(transcodedTrack.file, originalFile, 'the transcoded track has its own file');
		assert.equal(existsSync(join(folder, 'songs', originalFile)), false, 'the replaced original was removed');
		assert.deepEqual(active.download({ ...ALBUM, quality: { codec: 'ogg', bitrateKbps: 128 } }), { error: 'Unknown download quality.' });

		// Another collection of the same song keeps its own quality and file.
		const playlist = { kind: 'playlist', sourceId: 'pl1', title: 'Original mix', songs: [ALBUM.songs[0]] };
		active.download(playlist);
		await until(() => active.state().collections.length === 2);
		assert.equal(active.state().collections.find((entry) => entry.id === 'playlist:pl1').quality, null);
		assert.equal(requests.some((entry) => entry.url.endsWith('/api/offline/s1a')), true);
	});

	test('reports a failed or cancelled download and leaves nothing behind', async () => {
		active.setAccount(ACCOUNT);
		failNext = 401;
		active.download(ALBUM);
		await until(() => active.state().jobs.some((job) => job.state === 'error'));
		assert.equal(active.state().jobs.find((job) => job.state === 'error').error, 'The server refused the download. Sign in again.');
		assert.equal(active.state().collections.length, 0);
		const folder = join(root, accountKey(ACCOUNT.id));
		assert.deepEqual(existsSync(join(folder, 'songs')) ? readdirSync(join(folder, 'songs')) : [], []);

		const running = active.download({ ...ALBUM, sourceId: 'al2', title: 'Second' });
		assert.equal(active.cancel(running.id), true);
		await until(() => active.state().jobs.every((job) => job.state !== 'queued' && job.state !== 'downloading'));
		assert.equal(active.state().collections.length, 0);
	});

	test('keys downloads by account and wipes them on sign-out or another account', async () => {
		active.setAccount(ACCOUNT);
		active.download(ALBUM);
		await until(() => active.state().collections.length === 1);
		const firstFolder = join(root, accountKey(ACCOUNT.id));
		assert.equal(existsSync(firstFolder), true);
		active.setAccount({ id: 'account-2', backend: 'subsonic', username: 'bob', label: 'Mock Navidrome' });
		assert.equal(active.state().collections.length, 0);
		assert.equal(existsSync(firstFolder), false, 'the previous account\'s files went with the account');
		writeFileSync(join(root, 'note.txt'), 'keep');
		active.setAccount(null);
		assert.equal(active.state().account, null);
	});
});
