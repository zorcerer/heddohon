/**
 * Regressions for the authentication and authorization findings of the
 * 2026-12-23 review: a replaced Jellyfin user's history and smart-playlist
 * rows, unthrottled TOTP confirmation, the Unicode fold in the username
 * throttle, the two-factor gate's `newReleases` side effect, and the radio
 * route's refusal of a revoked credential.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { Client, startApp } from './harness.mjs';
import { startJellyfin, startSubsonic } from './mocks.mjs';

function fromBase32(text) {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	let bits = 0;
	let value = 0;
	const out = [];
	for (const char of text) {
		value = (value << 5) | alphabet.indexOf(char);
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Buffer.from(out);
}

function totp(secret) {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
	const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest();
	const offset = mac[mac.length - 1] & 0x0f;
	return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, '0');
}

test('a new Jellyfin user under a reused name does not inherit history or smart-playlist rules', async () => {
	const subsonic = await startSubsonic({ artistCount: 5 });
	const jellyfin = await startJellyfin();
	const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
	try {
		const first = new Client(app.url);
		assert.equal((await first.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
		const beforeDb = new Database(join(app.dataDir, 'heddohon.db'));
		const accountId = beforeDb
			.prepare("SELECT id FROM accounts WHERE backend = 'jellyfin' AND username = 'jfuser'")
			.get().id;
		const now = Date.now();
		beforeDb
			.prepare(
				`INSERT INTO plays (account_id, song_id, played_at, title, artist, artist_id, album, album_id, cover_art, duration)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(accountId, 'old-song', now - 1000, 'Old Title', 'Old Artist', 'a-old', 'Old Album', 'b-old', 'al-old', 180);
		beforeDb
			.prepare(
				`INSERT INTO smart_playlists (account_id, playlist_id, rules, written, evaluated_at, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`
			)
			.run(accountId, 'pl-old', '{"match":"all","rules":[]}', null, null, now, now);
		beforeDb.close();

		const before = await (await first.request('/api/history/export?format=csv')).text();
		assert.match(before, /Old Title/, 'the fixture play was not in the history');

		// The music server deleted the first user and made a new one under the same name.
		jellyfin.state.userId = 'u2';
		const second = new Client(app.url);
		assert.equal((await second.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);

		const afterDb = new Database(join(app.dataDir, 'heddohon.db'));
		const plays = afterDb.prepare('SELECT COUNT(*) AS n FROM plays WHERE account_id = ?').get(accountId).n;
		const rules = afterDb.prepare('SELECT COUNT(*) AS n FROM smart_playlists WHERE account_id = ?').get(accountId).n;
		afterDb.close();
		assert.equal(plays, 0, 'the old user plays stayed with the account row');
		assert.equal(rules, 0, 'the old user smart-playlist rules stayed with the account row');

		const after = await (await second.request('/api/history/export?format=csv')).text();
		assert.doesNotMatch(after, /Old Title/, 'the new user was given the old user history');
	} finally {
		jellyfin.state.userId = 'u1';
		await app.stop();
		await subsonic.close();
		await jellyfin.close();
	}
});

test('confirming a pending TOTP setup is throttled and expires', async () => {
	const subsonic = await startSubsonic({ artistCount: 5 });
	const jellyfin = await startJellyfin();
	const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
	try {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		const started = await (
			await client.json('/api/two-factor', 'POST', { action: 'totp-start', proof: { password: 'testpass' } })
		).json();
		const wrongCode = totp(started.secret) === '000000' ? '111111' : '000000';
		for (let i = 0; i < 5; i++) {
			const response = await client.json('/api/two-factor', 'POST', { action: 'totp-confirm', code: wrongCode });
			assert.equal(response.status, 403, `wrong confirmation ${i + 1}`);
		}
		const throttled = await client.json('/api/two-factor', 'POST', { action: 'totp-confirm', code: wrongCode });
		assert.equal(throttled.status, 429, 'a sixth wrong confirmation was looked at');

		// A pending setup past its lifetime is refused and removed, even with the right code.
		const other = new Client(app.url);
		assert.equal((await other.signIn({ username: 'seconduser', password: 'secondpass', backend: 'subsonic' })).status, 303);
		const pending = await (
			await other.json('/api/two-factor', 'POST', { action: 'totp-start', proof: { password: 'secondpass' } })
		).json();
		const db = new Database(join(app.dataDir, 'heddohon.db'));
		const accountId = db.prepare("SELECT id FROM accounts WHERE username = 'seconduser'").get().id;
		db.prepare('UPDATE totp SET created_at = 0 WHERE account_id = ?').run(accountId);
		db.close();
		const expired = await other.json('/api/two-factor', 'POST', { action: 'totp-confirm', code: totp(pending.secret) });
		assert.equal(expired.status, 403);
		const factors = await (await other.request('/api/two-factor', { headers: { accept: 'application/json' } })).json();
		assert.equal(factors.totp, false, 'an expired pending setup confirmed the app');
	} finally {
		await app.stop();
		await subsonic.close();
		await jellyfin.close();
	}
});

test('Navidrome accounts whose names fold alike keep separate sign-in throttles', async () => {
	const subsonic = await startSubsonic({ artistCount: 5 });
	const jellyfin = await startJellyfin();
	// Distinct Navidrome names: Navidrome compares ASCII case only, while
	// JavaScript's upper/lower fold joins all three Greek sigmas.
	subsonic.state.others.set('Σ', 'victim-pass');
	subsonic.state.others.set('σ', 'attacker-pass');
	const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
	try {
		const wrong = () => new Client(app.url).signIn({ username: 'Σ', password: 'wrong', backend: 'subsonic' });
		for (let i = 0; i < 9; i++) assert.equal((await wrong()).status, 401, `guess ${i + 1}`);
		const attacker = new Client(app.url);
		assert.equal((await attacker.signIn({ username: 'σ', password: 'attacker-pass', backend: 'subsonic' })).status, 303);
		assert.equal((await wrong()).status, 401, 'the tenth guess at the victim');
		assert.equal((await wrong()).status, 429, 'the attacker sign-in reset the victim guess counter');
	} finally {
		await app.stop();
		await subsonic.close();
		await jellyfin.close();
	}
});

test('the two-factor gate does not read the library when newReleases is switched on', async () => {
	const subsonic = await startSubsonic({ artistCount: 5 });
	const jellyfin = await startJellyfin();
	const app = await startApp({
		subsonicUrl: subsonic.url,
		jellyfinUrl: jellyfin.url,
		env: {
			HEDDOHON_REQUIRE_TWO_FACTOR: 'true',
			HEDDOHON_NEW_RELEASES: 'true',
			HEDDOHON_MUSICBRAINZ_URL: 'http://127.0.0.1:9'
		}
	});
	try {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		const db = new Database(join(app.dataDir, 'heddohon.db'));
		const accountId = db.prepare("SELECT id FROM accounts WHERE username = 'testuser'").get().id;
		db.prepare(
			`INSERT INTO plays (account_id, song_id, played_at, title, artist, artist_id, album, album_id, cover_art, duration)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		).run(accountId, 's1a', Date.now() - 1000, 'Song 1a', 'Artist 0001', 'ar1', 'Album 1', 'al1', 'al-1', 180);
		db.close();

		subsonic.calls.reset();
		const saved = await client.json('/api/settings', 'PATCH', { newReleases: true });
		assert.equal(saved.status, 200);
		await new Promise((done) => setTimeout(done, 300));
		assert.equal(subsonic.calls.get('getArtistInfo2'), 0, 'the gated account read artists from the music server');
		assert.equal(subsonic.calls.get('getAlbumList2'), 0, 'the gated account read albums from the music server');
	} finally {
		await app.stop();
		await subsonic.close();
		await jellyfin.close();
	}
});

test('a refused credential on the radio route ends the account sessions', async () => {
	const subsonic = await startSubsonic({ artistCount: 5 });
	const jellyfin = await startJellyfin();
	const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
	try {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		subsonic.state.password = 'changed-upstream';
		const radio = await client.request('/api/radio/x/stream');
		assert.equal(radio.status, 401);
		const after = await client.request('/api/settings', { headers: { accept: 'application/json' } });
		assert.equal(after.status, 401, 'the session outlived the refused credential');
	} finally {
		await app.stop();
		await subsonic.close();
		await jellyfin.close();
	}
});
