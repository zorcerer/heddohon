/**
 * Karaoke in the built app: with the feature on, a song is read from the mock
 * Navidrome with the listener's login, decoded by ffmpeg, run through the
 * model in a worker thread and answered as a WAV, in ranges, from memory.
 *
 * Needs `npm run build` first, and an ffmpeg: `HEDDOHON_TEST_FFMPEG`, or the
 * one on the path. Without one it skips.
 *
 *   node --test tests/e2e/karaoke-run.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Client, startApp } from './harness.mjs';
import { startJellyfin, startSubsonic, toneWav } from './mocks.mjs';

const ffmpeg = process.env.HEDDOHON_TEST_FFMPEG || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0;
const skip = hasFfmpeg ? false : 'no ffmpeg: set HEDDOHON_TEST_FFMPEG, or put one on the path';

/** The mock's song: 4 seconds at 8kHz, which the karaoke has at 44.1kHz. */
const SECONDS = 4;
const BYTES = 44 + SECONDS * 44100 * 4;

describe('karaoke in the running app', { skip }, () => {
	let subsonic;
	let jellyfin;
	let app;
	let user;

	before(async () => {
		subsonic = await startSubsonic({ artistCount: 2 });
		subsonic.state.audio = { type: 'audio/wav', body: toneWav(SECONDS, 0.5) };
		jellyfin = await startJellyfin();
		// The app finds ffmpeg on its path, as the image's is.
		const path = ffmpeg.includes('/') ? `${dirname(ffmpeg)}:${process.env.PATH}` : process.env.PATH;
		app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_KARAOKE: 'true', PATH: path } });
		user = new Client(app.url);
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});

	after(async () => {
		await app?.stop();
		await subsonic?.close();
		await jellyfin?.close();
	});

	test('a song is made into a WAV at 44.1kHz with the listener\'s login, and sent as media', async () => {
		const seen = subsonic.state.seen.length;
		const response = await user.request('/api/karaoke/s1a');
		assert.equal(response.status, 200, await response.clone().text());
		assert.equal(response.headers.get('content-type'), 'audio/wav');
		assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
		assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
		assert.equal(response.headers.get('accept-ranges'), 'bytes');
		assert.equal(Number(response.headers.get('content-length')), BYTES);
		const body = Buffer.from(await response.arrayBuffer());
		assert.equal(body.length, BYTES);
		assert.equal(body.subarray(0, 4).toString('latin1'), 'RIFF');
		assert.equal(body.readUInt32LE(24), 44100);
		assert.deepEqual([...new Set(subsonic.state.seen.slice(seen))], ['testuser']);
	});

	test('it is answered in ranges, and from memory the second time', async () => {
		const seen = subsonic.state.seen.length;
		const head = await user.request('/api/karaoke/s1a', { method: 'HEAD' });
		assert.equal(head.status, 200);
		const part = await user.request('/api/karaoke/s1a', { headers: { range: 'bytes=44-1043' } });
		assert.equal(part.status, 206);
		assert.equal(part.headers.get('content-range'), `bytes 44-1043/${BYTES}`);
		assert.equal((await part.arrayBuffer()).byteLength, 1000);
		assert.equal((await user.request('/api/karaoke/s1a', { headers: { range: `bytes=${BYTES}-` } })).status, 416);
		assert.equal(subsonic.state.seen.length, seen, 'the music server was asked again');
	});

	test('an account keeps its two most recent songs, and an older one is made again', async () => {
		// s1a is held from the first test; two more push it out.
		assert.equal((await user.request('/api/karaoke/s2a')).status, 200);
		assert.equal((await user.request('/api/karaoke/s2b')).status, 200);
		const seen = subsonic.state.seen.length;
		assert.equal((await user.request('/api/karaoke/s2a', { method: 'HEAD' })).status, 200);
		assert.equal(subsonic.state.seen.length, seen, 's2a, one of the two newest, was read again');
		assert.equal((await user.request('/api/karaoke/s1a', { method: 'HEAD' })).status, 200);
		assert.ok(subsonic.state.seen.length > seen, 's1a, the third, was still held');
	});

	test('it needs a session', async () => {
		const anonymous = new Client(app.url);
		assert.equal((await anonymous.request('/api/karaoke/s1a')).status, 401);
	});

	test('a song the music server cannot find is a 404, and a file ffmpeg refuses a 502, after which songs are made again', async () => {
		subsonic.state.onStream = (id, req, res) => {
			if (id === 'nope') {
				res.statusCode = 404;
				res.end();
				return true;
			}
			if (id === 's1b') {
				res.setHeader('content-type', 'audio/flac');
				res.end(Buffer.alloc(5000, 7));
				return true;
			}
			return false;
		};
		try {
			assert.equal((await user.request('/api/karaoke/nope')).status, 404);
			assert.equal((await user.request('/api/karaoke/s1b')).status, 502);
			assert.equal((await user.request('/api/karaoke/s2a')).status, 200);
		} finally {
			subsonic.state.onStream = null;
		}
	});
});
