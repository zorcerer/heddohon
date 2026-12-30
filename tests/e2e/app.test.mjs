/**
 * End-to-end checks against the built app and mock music servers.
 *
 *   npm run build && npm run test:e2e
 *
 * Tests in this file run in order and share one app process, so a later test
 * may rely on the sign-in an earlier one made. Everything that changes shared
 * state (settings, credentials) says so and puts it back.
 */
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { Client, startApp } from './harness.mjs';
import { OUTSIDE, startAutoEq, startJellyfin, startMusicBrainz, startOutside, startStationHost, startSubsonic } from './mocks.mjs';

let subsonic;
let jellyfin;
let app;
/** Signed in to the Subsonic mock by the first sign-in test. */
let user;

before(async () => {
	subsonic = await startSubsonic({ artistCount: 250 });
	jellyfin = await startJellyfin();
	app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
	user = new Client(app.url);
});

after(async () => {
	await app?.stop();
	await subsonic?.close();
	await jellyfin?.close();
});

/** Fails with the app's log attached, which is where the reason usually is. */
function explain(message) {
	return `${message}\n--- app output ---\n${app.output()}`;
}

/**
 * Signs in a new client as `username`, an account with nothing remembered,
 * and runs `run` with it and the call counts reset. The mock serves one user
 * at a time, so it is switched for `run` and put back.
 */
async function asFreshAccount(username, run) {
	subsonic.state.username = username;
	subsonic.state.password = `${username}pass`;
	try {
		const client = new Client(app.url);
		await client.signIn({ username, password: `${username}pass`, backend: 'subsonic' });
		subsonic.calls.reset();
		await run(client);
	} finally {
		subsonic.state.username = 'testuser';
		subsonic.state.password = 'testpass';
	}
}

/**
 * A browser's event stream, read as it arrives. `next(type)` resolves with
 * the next event of that type, and `closed` when the server ends it.
 */
async function listen(client, path = '/api/remote/events') {
	const response = await client.request(path, { headers: { accept: 'text/event-stream' } });
	assert.equal(response.status, 200, explain('the event stream was refused'));
	assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	const events = [];
	const waiting = [];
	let buffer = '';
	const closed = (async () => {
		for (;;) {
			const { value, done } = await reader.read().catch(() => ({ done: true }));
			if (done) return;
			buffer += value;
			let end;
			while ((end = buffer.indexOf('\n\n')) >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const type = /^event: (.*)$/m.exec(block)?.[1];
				const data = /^data: (.*)$/m.exec(block)?.[1];
				if (!type) continue;
				events.push({ type, data: JSON.parse(data) });
				for (const wait of [...waiting]) wait();
			}
		}
	})();
	let read = 0;
	const next = (type, timeout = 3000) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				// Left waiting, it would take the next event of the type from the test.
				waiting.splice(waiting.indexOf(check), 1);
				reject(new Error(`no ${type} event within ${timeout}ms`));
			}, timeout);
			const check = () => {
				const at = events.findIndex((event, i) => i >= read && event.type === type);
				if (at < 0) return;
				read = at + 1;
				clearTimeout(timer);
				waiting.splice(waiting.indexOf(check), 1);
				resolve(events[at].data);
			};
			waiting.push(check);
			check();
		});
	const { id, tag } = await next('hello');
	return { id, tag, next, closed, cancel: () => reader.cancel().catch(() => undefined) };
}

describe('how long a sign-in lasts', () => {
	/** The session cookie's `Max-Age` from a sign-in, in seconds. */
	async function lifetime(url) {
		const response = await fetch(`${url}/login`, {
			method: 'POST',
			redirect: 'manual',
			headers: { origin: url, accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ username: 'testuser', password: 'testpass', backend: 'subsonic', next: '/' })
		});
		assert.equal(response.status, 303);
		const cookie = response.headers.getSetCookie().find((c) => /heddohon_session=/.test(c) && !/max-age=0/i.test(c));
		return Number(/max-age=(\d+)/i.exec(cookie ?? '')?.[1]);
	}

	test('30 days unless set', async () => {
		assert.equal(await lifetime(app.url), 30 * 24 * 60 * 60);
	});

	test('whatever HEDDOHON_SESSION_HOURS says, above 30 days as well as below', async () => {
		for (const hours of [2000, 12]) {
			const set = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_SESSION_HOURS: String(hours) } });
			try {
				assert.equal(await lifetime(set.url), hours * 60 * 60);
			} finally {
				await set.stop();
			}
		}
	});
});

describe('the volume limit', () => {
	/** The factor the layout hands every page, read from the data in the sign-in page. */
	async function served(env) {
		const set = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env, healthy: false });
		try {
			const response = await fetch(`${set.url}/login`);
			return { status: response.status, factor: Number(/volumeLimit:([\d.]+)/.exec(await response.text())?.[1]) };
		} finally {
			await set.stop();
		}
	}

	test('a full slider plays at full level unless set', async () => {
		assert.deepEqual(await served({}), { status: 200, factor: 1 });
	});

	test('HEDDOHON_VOLUME_LIMIT is a percentage, held between 1 and 100', async () => {
		for (const [percent, factor] of [['50', 0.5], ['7', 0.07], ['0', 0.01], ['250', 1]]) {
			assert.deepEqual(await served({ HEDDOHON_VOLUME_LIMIT: percent }), { status: 200, factor }, `set to ${percent}`);
		}
	});

	test('a value that is not a number is a configuration the server refuses', async () => {
		assert.equal((await served({ HEDDOHON_VOLUME_LIMIT: 'loud' })).status, 500);
	});
});

describe('the gate', () => {
	test('/healthz answers without a session and names no upstream URL', async () => {
		const response = await fetch(`${app.url}/healthz`);
		assert.equal(response.status, 200);
		const body = await response.text();
		assert.match(body, /"status":"ok"/);
		assert.ok(!body.includes(subsonic.url), 'the upstream URL must not appear');
	});

	test('the manifest answers without a session and names itself as its related app', async () => {
		const response = await fetch(`${app.url}/manifest.webmanifest`);
		assert.equal(response.status, 200);
		const manifest = await response.json();
		assert.equal(manifest.display, 'standalone');
		// What `getInstalledRelatedApps` matches an installed app against.
		assert.deepEqual(manifest.related_applications, [{ platform: 'webapp', url: `${app.url}/manifest.webmanifest` }]);
	});

	test('the bars a phone paints are the theme\'s ground: in the page and in the manifest it asks for', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		const head = async () => (await client.page('/albums')).html.split('</head>')[0];
		try {
			const dark = await head();
			assert.match(dark, /name="theme-color" content="#0b0c0f"/);
			assert.match(dark, /rel="manifest" href="\/manifest\.webmanifest"/);
			// An installed app on iOS draws the page under its status bar and the Dynamic Island.
			assert.match(dark, /apple-mobile-web-app-status-bar-style" content="black-translucent"/);

			await client.json('/api/settings', 'PATCH', { theme: 'light' });
			const light = await head();
			assert.match(light, /name="theme-color" content="#f0e7d5"/);
			assert.match(light, /rel="manifest" href="\/manifest\.webmanifest\?theme=light"/);
		} finally {
			await client.json('/api/settings', 'PATCH', { theme: 'dark' });
		}

		const colours = async (query) => {
			const manifest = await (await fetch(`${app.url}/manifest.webmanifest${query}`)).json();
			return [manifest.theme_color, manifest.background_color];
		};
		assert.deepEqual(await colours(''), ['#0b0c0f', '#0b0c0f']);
		assert.deepEqual(await colours('?theme=light'), ['#f0e7d5', '#f0e7d5']);
		assert.deepEqual(await colours('?theme=%22%3E'), ['#0b0c0f', '#0b0c0f'], 'anything else is the dark one');
	});

	test('the server vouches for the Android app without a session: its package and the release key, and any key added', async () => {
		const RELEASE = '3C:D0:5B:A1:45:77:D7:1F:68:4E:61:51:AF:7C:0F:3F:BE:10:15:A8:BB:52:B2:28:FA:54:B4:11:AC:14:DE:52';
		const response = await fetch(`${app.url}/.well-known/assetlinks.json`);
		assert.equal(response.status, 200);
		assert.match(response.headers.get('content-type'), /^application\/json/);
		assert.deepEqual(await response.json(), [
			{
				relation: ['delegate_permission/common.handle_all_urls'],
				target: { namespace: 'android_app', package_name: 'app.heddohon.android', sha256_cert_fingerprints: [RELEASE] }
			}
		]);

		// A key of someone's own, written in lower case, is listed beside it in upper case.
		const own = Array.from({ length: 32 }, (_, i) => (i + 160).toString(16)).join(':');
		const added = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_ANDROID_FINGERPRINTS: ` ${own} ` } });
		try {
			const [statement] = await (await fetch(`${added.url}/.well-known/assetlinks.json`)).json();
			assert.deepEqual(statement.target.sha256_cert_fingerprints, [RELEASE, own.toUpperCase()]);
		} finally {
			await added.stop();
		}
	});

	test('a page without a session redirects to sign-in, with the path kept', async () => {
		const response = await new Client(app.url).request('/artists?page=2', { headers: { accept: 'text/html' } });
		assert.equal(response.status, 303);
		assert.equal(response.headers.get('location'), '/login?next=%2Fartists%3Fpage%3D2');
	});

	test('an API call without a session is a JSON 401, not a redirect', async () => {
		const response = await new Client(app.url).request('/api/settings');
		assert.equal(response.status, 401);
		assert.deepEqual(await response.json(), { error: 'not_authenticated' });
	});

	test('responses carry the hardening headers, early exits included', async () => {
		for (const path of ['/login', '/api/settings']) {
			const response = await new Client(app.url).request(path);
			assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
			assert.match(response.headers.get('cache-control') ?? '', /no-store/, path);
			assert.match(response.headers.get('vary') ?? '', /Cookie/, path);
		}
		const page = await new Client(app.url).request('/login');
		assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
		// The microphone for this origin alone (the output control's names), the camera for nobody.
		const policy = page.headers.get('permissions-policy') ?? '';
		assert.match(policy, /microphone=\(self\)/);
		assert.match(policy, /camera=\(\)/);
	});
});

describe('signing in', () => {
	test('a wrong password is refused with 401 and no session', async () => {
		const client = new Client(app.url);
		const response = await client.signIn({ username: 'testuser', password: 'wrong', backend: 'subsonic' });
		assert.equal(response.status, 401);
		assert.ok(!client.cookies.has('heddohon_session'));
	});

	test('a refused Subsonic sign-in says how a Navidrome SSO account sets a password', async () => {
		const response = await new Client(app.url).signIn({
			username: 'testuser',
			password: 'wrong',
			backend: 'subsonic'
		});
		assert.equal(response.status, 401);
		assert.match(
			await response.text(),
			/If this Navidrome account signs in through an SSO login, set a password on the account's page in Navidrome first\./
		);
	});

	test('a refused Jellyfin sign-in keeps the plain refusal', async () => {
		const response = await new Client(app.url).signIn({
			username: 'jfuser',
			password: 'wrong',
			backend: 'jellyfin'
		});
		assert.equal(response.status, 401);
		const html = await response.text();
		assert.match(html, /That username and password were not accepted by the music server\./);
		assert.doesNotMatch(html, /Navidrome account signs in through an SSO login/);
	});

	test('a `next` pointing off-site lands on the home page', async () => {
		const client = new Client(app.url);
		const response = await client.signIn({
			username: 'testuser',
			password: 'testpass',
			backend: 'subsonic',
			next: '/.//evil.example'
		});
		assert.equal(response.status, 303);
		assert.equal(response.headers.get('location'), '/');
	});

	test('the right password signs in and follows `next`', async () => {
		const response = await user.signIn({
			username: 'testuser',
			password: 'testpass',
			backend: 'subsonic',
			next: '/artists'
		});
		assert.equal(response.status, 303, explain('sign-in did not redirect'));
		assert.equal(response.headers.get('location'), '/artists');
		assert.ok(user.cookies.has('heddohon_session'));
	});
});

describe('cross-origin writes', () => {
	test('a write from another origin is refused', async () => {
		const response = await user.json('/api/settings', 'PATCH', { theme: 'light' }, { origin: 'https://evil.example' });
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), { error: 'cross_origin_forbidden' });
	});

	test('a write with no Origin is refused', async () => {
		const response = await user.json('/api/settings', 'PATCH', { theme: 'light' }, { origin: null });
		assert.equal(response.status, 403);
	});

	test('a percent-encoded path does not get around the check', async () => {
		const response = await user.json(
			'/%61pi/star',
			'POST',
			{ id: 's9a', kind: 'song', starred: true },
			{ origin: 'https://evil.example' }
		);
		assert.equal(response.status, 403);
		assert.ok(!subsonic.state.starred.has('s9a'));
	});
});

describe('settings', () => {
	test('a theme that is not on the list never reaches the HTML', async () => {
		const response = await user.json('/api/settings', 'PATCH', { theme: '"><script>alert(1)</script>' });
		assert.equal(response.status, 200);
		const { html } = await user.page('/albums');
		assert.match(html, /data-theme="dark"/);
		assert.ok(!html.includes('<script>alert(1)'));
	});

	test('crossfading within an album is off until it is asked for, and takes only a boolean', async () => {
		const before = await (await user.json('/api/settings', 'PATCH', {})).json();
		assert.equal(before.crossfadeWithinAlbum, false);
		const on = await (await user.json('/api/settings', 'PATCH', { crossfadeWithinAlbum: true })).json();
		assert.equal(on.crossfadeWithinAlbum, true);
		const bogus = await (await user.json('/api/settings', 'PATCH', { crossfadeWithinAlbum: 'yes' })).json();
		assert.equal(bogus.crossfadeWithinAlbum, true, 'a value that is not a boolean keeps the one stored');
		await user.json('/api/settings', 'PATCH', { crossfadeWithinAlbum: false });
	});

	test('the install card is not dismissed until it is, and takes only a boolean', async () => {
		const before = await (await user.json('/api/settings', 'PATCH', {})).json();
		assert.equal(before.installCardDismissed, false);
		const on = await (await user.json('/api/settings', 'PATCH', { installCardDismissed: true })).json();
		assert.equal(on.installCardDismissed, true);
		const bogus = await (await user.json('/api/settings', 'PATCH', { installCardDismissed: 'no' })).json();
		assert.equal(bogus.installCardDismissed, true, 'a value that is not a boolean keeps the one stored');
		await user.json('/api/settings', 'PATCH', { installCardDismissed: false });
	});

	test('the volume is not an account setting', async () => {
		const before = await (await user.request('/api/settings')).json();
		assert.equal('volume' in before, false);
		const saved = await (await user.json('/api/settings', 'PATCH', { volume: 0.2 })).json();
		assert.equal('volume' in saved, false);
	});

	test('a saved theme is in the first byte of HTML', async () => {
		await user.json('/api/settings', 'PATCH', { theme: 'light' });
		const { html } = await user.page('/albums');
		assert.match(html, /data-theme="light"/);
		await user.json('/api/settings', 'PATCH', { theme: 'dark' });
	});

	test('Terminal\'s scheme, accent, dot grid and player artwork are each one of those offered, and are in the first byte of the page', async () => {
		const fresh = await (await user.json('/api/settings', 'PATCH', {})).json();
		assert.deepEqual([fresh.scheme, fresh.accent, fresh.dots, fresh.playerArt], ['heddohon', 'artwork', 'faint', 'plain']);
		assert.deepEqual(
			[fresh.uiScale, fresh.font, fresh.gridSize, fresh.defaultAlbumSort, fresh.showQualityBadge],
			['100', 'manrope', 'compact', 'recentlyAdded', true]
		);
		try {
			const saved = await (
				await user.json('/api/settings', 'PATCH', { theme: 'terminal', scheme: 'tokyo-night', accent: 'green', dots: 'off', playerArt: 'duotone' })
			).json();
			assert.deepEqual([saved.theme, saved.scheme, saved.accent, saved.dots, saved.playerArt], ['terminal', 'tokyo-night', 'green', 'off', 'duotone']);
			const { html } = await user.page('/albums');
			assert.match(html, /<html[^>]* data-theme="terminal" data-scheme="tokyo-night" data-accent="green" data-dots="off" data-art="duotone"/);
			// The bar a phone draws around the page is the scheme's ground.
			assert.match(html, /name="theme-color" content="#1a1b26"/);
			// Terminal's own turned light (#386), with its pale ground.
			assert.equal((await (await user.json('/api/settings', 'PATCH', { scheme: 'heddohon-light' })).json()).scheme, 'heddohon-light');
			const light = (await user.page('/albums')).html;
			assert.match(light, /<html[^>]* data-scheme="heddohon-light"/);
			assert.match(light, /name="theme-color" content="#f4f5f6"/);
			await user.json('/api/settings', 'PATCH', { scheme: 'tokyo-night' });

			const bogus = await (
				await user.json('/api/settings', 'PATCH', { scheme: '"><script>alert(3)</script>', accent: '"><script>alert(1)</script>', dots: '#fff', playerArt: '"><script>alert(2)</script>' })
			).json();
			assert.deepEqual([bogus.scheme, bogus.accent, bogus.dots, bogus.playerArt], ['tokyo-night', 'green', 'off', 'duotone'], 'a value that is not offered keeps the one stored');
			assert.ok(!(await user.page('/albums')).html.includes('<script>alert('));
			// Outside Terminal the scheme is kept and the ground is the theme's.
			await user.json('/api/settings', 'PATCH', { theme: 'dark' });
			assert.match((await user.page('/albums')).html, /name="theme-color" content="#0b0c0f"/);
		} finally {
			await user.json('/api/settings', 'PATCH', { theme: 'dark', scheme: 'heddohon', accent: 'artwork', dots: 'faint', playerArt: 'scanlines' });
		}
	});

	test('Glitch is offered, stays grey whatever accent is stored, and is in the first byte of the page with its ground', async () => {
		try {
			const saved = await (await user.json('/api/settings', 'PATCH', { theme: 'glitch', accent: 'amber' })).json();
			assert.equal(saved.theme, 'glitch');
			const { html } = await user.page('/albums');
			assert.match(html, /<html[^>]* data-theme="glitch"/);
			assert.match(html, /name="theme-color" content="#050505"/);
			assert.match(html, /rel="manifest" href="\/manifest\.webmanifest\?theme=glitch"/);
			const manifest = await (await fetch(`${app.url}/manifest.webmanifest?theme=glitch`)).json();
			assert.deepEqual([manifest.theme_color, manifest.background_color], ['#050505', '#050505']);
		} finally {
			await user.json('/api/settings', 'PATCH', { theme: 'dark', accent: 'artwork' });
		}

		const glitch = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_DEFAULT_THEME: 'Glitch' } });
		try {
			assert.match((await new Client(glitch.url).page('/login')).html, /data-theme="glitch"/);
		} finally {
			await glitch.stop();
		}
	});

	test('an account starts in the deployment\'s theme, Terminal unless it is set, and the sign-in page is drawn in it', async () => {
		const colours = async (base, query) => {
			const manifest = await (await fetch(`${base}/manifest.webmanifest${query}`)).json();
			return [manifest.theme_color, manifest.background_color];
		};
		// Without the variable, which the harness otherwise sets.
		const defaulted = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_DEFAULT_THEME: '' } });
		try {
			assert.match((await new Client(defaulted.url).page('/login')).html, /data-theme="terminal"/);
			const client = new Client(defaulted.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal((await (await client.json('/api/settings', 'PATCH', {})).json()).theme, 'terminal');
			const head = async () => (await client.page('/albums')).html.split('</head>')[0];
			assert.match(await head(), /data-theme="terminal"/);
			assert.match(await head(), /name="theme-color" content="#08090a"/);
			assert.match(await head(), /rel="manifest" href="\/manifest\.webmanifest"/);
			assert.deepEqual(await colours(defaulted.url, ''), ['#08090a', '#08090a']);

			// Another theme is asked for by name, since the manifest is fetched without a cookie.
			await client.json('/api/settings', 'PATCH', { theme: 'dark' });
			assert.match(await head(), /rel="manifest" href="\/manifest\.webmanifest\?theme=dark"/);
			assert.deepEqual(await colours(defaulted.url, '?theme=dark'), ['#0b0c0f', '#0b0c0f']);
			assert.deepEqual(await colours(defaulted.url, '?theme=%22%3E'), ['#08090a', '#08090a'], 'anything else is the default theme\'s');
		} finally {
			await defaulted.stop();
		}

		const paper = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_DEFAULT_THEME: 'Paper' } });
		try {
			assert.match((await new Client(paper.url).page('/login')).html, /data-theme="light"/);
			assert.deepEqual(await colours(paper.url, ''), ['#f0e7d5', '#f0e7d5']);
			assert.deepEqual(await colours(paper.url, '?theme=terminal'), ['#08090a', '#08090a']);
		} finally {
			await paper.stop();
		}
	});

	/*
	 * #182: colour schemes for Terminal from files in the data directory. A
	 * good file is offered and drawn from the first byte; a bad one is named in
	 * the log and not offered; a scheme whose file is taken away falls back.
	 */
	test('a colour scheme from a file in the data directory is offered, checked, and drawn from the first byte', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-schemes-'));
		mkdirSync(join(dataDir, 'themes'));
		const scheme = (body) => ({
			heddohon: 1,
			name: 'Rosé Pine',
			ground: '#191724',
			raised: '#26233a',
			foreground: '#e0def4',
			accents: { green: '#9ccfd8', amber: '#f6c177', cyan: '#9ccfd8', violet: '#c4a7e7', rose: '#ebbcba', white: '#e0def4' },
			...body
		});
		writeFileSync(join(dataDir, 'themes', 'rose-pine.json'), JSON.stringify(scheme({})));
		writeFileSync(join(dataDir, 'themes', 'too-light.json'), JSON.stringify(scheme({ name: 'Too light', ground: '#f4f4f4' })));
		writeFileSync(join(dataDir, 'themes', 'nord.json'), JSON.stringify(scheme({ name: 'Not Nord' })));
		writeFileSync(join(dataDir, 'themes', 'sneaky.json'), JSON.stringify(scheme({ name: 'Sneaky', ground: 'url(//x)' })));
		const start = () => startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir, env: { HEDDOHON_DEFAULT_THEME: 'terminal' } });
		const client = new Client('');
		let app = await start();
		try {
			client.base = app.url;
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const saved = await (await client.json('/api/settings', 'PATCH', { scheme: 'rose-pine' })).json();
			assert.equal(saved.scheme, 'rose-pine');
			for (const refused of ['too-light', 'sneaky']) {
				const kept = await (await client.json('/api/settings', 'PATCH', { scheme: refused })).json();
				assert.equal(kept.scheme, 'rose-pine', `${refused} was taken`);
			}
			const output = app.output();
			assert.match(output, /scheme-refused.*too-light\.json.*too light/);
			assert.match(output, /scheme-refused.*nord\.json.*built-in/);
			assert.match(output, /scheme-refused.*sneaky\.json.*#rrggbb/);

			const { html } = await client.page('/');
			assert.match(html, /data-scheme="rose-pine"/);
			assert.match(html, /name="theme-color" content="#191724"/);
			const style = html.match(/<style id="hh-schemes">([\s\S]*?)<\/style>/)?.[1] ?? '';
			assert.match(style, /\[data-scheme='rose-pine'\] \{\n\t--bg-base: #191724;/);
			assert.match(style, /\[data-scheme='rose-pine'\]\[data-accent='amber'\]/);
			assert.doesNotMatch(style, /too-light|sneaky|url\(/);
			// The select draws its options when opened; the page carries them as data.
			assert.match((await client.page('/settings')).html, /"rose-pine"[\s\S]{0,200}?Rosé Pine/);
			await app.stop({ keepData: true });

			// The file taken away: back on Terminal's own, and nothing in the head.
			rmSync(join(dataDir, 'themes', 'rose-pine.json'));
			app = await start();
			client.base = app.url;
			assert.equal((await (await client.json('/api/settings', 'GET')).json()).scheme, 'heddohon');
			assert.doesNotMatch((await client.page('/')).html, /hh-schemes/);
		} finally {
			await app.stop();
		}
	});

	/*
	 * #182, version 2: a file names the theme it colours. Liquid and Paper keep
	 * their layout, glass and glow, and take the file's colours, checked for
	 * contrast on the surface; a ground the wrong way round for its theme is
	 * refused, and a fixed accent is held to 4.5:1 under its label. Glitch is
	 * black and white and takes no file.
	 */
	test('a theme file colours Liquid or Paper, checked like a Terminal scheme', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-themefiles-'));
		mkdirSync(join(dataDir, 'themes'));
		const write = (id, body) => writeFileSync(join(dataDir, 'themes', `${id}.json`), JSON.stringify({ heddohon: 2, ...body }));
		write('harbour', { name: 'Harbour', base: 'liquid', ground: '#0d1117', raised: '#1c2128', foreground: '#f0f3f6', accent: '#58a6ff' });
		write('linen', { name: 'Linen', base: 'paper', ground: '#f6f1e7', raised: '#fffdf8', foreground: '#1f1a14' });
		write('amber-crt', { name: 'Amber CRT', base: 'glitch', ground: '#0c0a06', raised: '#1a160d', foreground: '#ffd28a' });
		write('dark-paper', { name: 'Dark paper', base: 'paper', ground: '#101010', raised: '#202020', foreground: '#f0f0f0' });
		write('no-base', { name: 'No base', ground: '#0d1117', raised: '#1c2128', foreground: '#f0f3f6' });
		write('faint-text', { name: 'Faint', base: 'liquid', ground: '#0d1117', raised: '#1c2128', foreground: '#3a3f46' });
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir, env: { HEDDOHON_DEFAULT_THEME: 'liquid' } });
		const client = new Client(app.url);
		try {
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			// The files are read at the first page drawn.
			await client.page('/');
			const output = app.output();
			assert.match(output, /scheme-refused.*dark-paper\.json.*too dark: Paper/);
			assert.match(output, /scheme-refused.*no-base\.json.*is not one of liquid, paper, terminal/);
			assert.match(output, /scheme-refused.*amber-crt\.json.*is not one of liquid, paper, terminal/);
			assert.match(output, /scheme-refused.*faint-text\.json.*foreground/);

			assert.equal((await (await client.json('/api/settings', 'PATCH', { theme: 'dark', scheme: 'harbour' })).json()).scheme, 'harbour');
			const { html } = await client.page('/');
			assert.match(html, /data-theme="dark"/);
			assert.match(html, /data-scheme="harbour"/);
			assert.match(html, /name="theme-color" content="#0d1117"/);
			const style = html.match(/<style id="hh-schemes">([\s\S]*?)<\/style>/)?.[1] ?? '';
			assert.match(style, /:root\[data-theme='dark'\]\[data-scheme='harbour'\] \{\n\t--bg-base: #0d1117;/);
			assert.match(style, /:root\[data-theme='light'\]\[data-scheme='linen'\]/);
			assert.doesNotMatch(style, /data-theme='glitch'/);
			// A fixed accent sets the accent, and the cover's hue under it; one left
			// out leaves the theme's accent, which follows the cover.
			const harbour = style.match(/\[data-scheme='harbour'\] \{([^}]*)\}/)?.[1] ?? '';
			assert.match(harbour, /--accent: #[0-9a-f]{6};/);
			assert.match(harbour, /--accent-contrast: #[0-9a-f]{6};/);
			assert.doesNotMatch(style.match(/\[data-scheme='linen'\] \{([^}]*)\}/)?.[1] ?? '', /--accent:/);
			assert.doesNotMatch(style, /amber-crt|dark-paper|no-base|faint-text/);

			// Each theme's own menu lists its files; Terminal's lists none of them.
			const settings = (await client.page('/settings')).html;
			assert.match(settings, /"harbour"[\s\S]{0,200}?Harbour/);
			// A scheme for another theme draws nothing in this one, and the ground
			// is the theme's own.
			await client.json('/api/settings', 'PATCH', { theme: 'terminal' });
			assert.match((await client.page('/')).html, /name="theme-color" content="#08090a"/);
		} finally {
			await app.stop();
		}
	});

	/*
	 * #182, step 3: Liquid's and Paper's own colours are two files of that
	 * format, read by what reads a file from the data directory and written
	 * into the head of every page. The values are the ones `app.css` held
	 * until then, Liquid's under the root's own selector, so Terminal and
	 * Glitch still stand on them for what they do not set.
	 */
	test("Liquid's and Paper's own colours are theme files, written into the head of every page", async () => {
		const LIQUID = `:root,
[data-theme='dark'] {
	--bg-base: #0b0c0f;
	--bg-sunken: #050506;
	--bg-surface: #1c1c1e;
	--bg-raised: #2c2c2e;
	--bg-hover: #3a3a3c;
	--bg-active: #48484a;
	--text-strong: #ffffff;
	--text-default: #ebebf0;
	--text-muted: #98989f;
	--text-faint: #808086;
	--text-muted-through: #b6b6bc;
	--text-faint-through: #96969c;
	--border-hairline: #242426;
	--border-strong: #38383a;
	--positive: #30d158;
	--danger: #ff6961;
}`;
		const PAPER = `[data-theme='light'] {
	--bg-base: #f0e7d5;
	--bg-sunken: #e6ddcc;
	--bg-surface: #f5eee1;
	--bg-raised: #faf5eb;
	--bg-hover: #eae1cf;
	--bg-active: #e3d9c6;
	--text-strong: #2e241a;
	--text-default: #453b30;
	--text-muted: #594f43;
	--text-faint: #6c6256;
	--text-muted-through: #4f463b;
	--text-faint-through: #62584c;
	--border-hairline: #d8cfbe;
	--border-strong: #c0b6a6;
	--positive: #4f6b3a;
	--danger: #9c2b1b;
}`;
		const own = (html) => html.match(/<style id="hh-themes">\n([\s\S]*?)\n<\/style>/)?.[1] ?? '';
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-ownthemes-'));
		mkdirSync(join(dataDir, 'themes'));
		const write = (id, body) =>
			writeFileSync(
				join(dataDir, 'themes', `${id}.json`),
				JSON.stringify({ heddohon: 2, base: 'liquid', ground: '#0d1117', raised: '#1c2128', foreground: '#f0f3f6', ...body })
			);
		write('harbour', { name: 'Harbour' });
		// Every colour a file may state in place of the one made for it.
		write('stated', {
			name: 'Stated',
			surface: '#131820',
			sunken: '#090c11',
			hover: '#252b33',
			active: '#2f363f',
			muted: '#a9b1ba',
			faint: '#7d8590',
			through: { muted: '#bcc3cb', faint: '#9aa2ac' },
			hairline: '#21262d',
			border: '#30363d'
		});
		write('dim', { name: 'Dim', faint: '#5a5e66' });
		write('dim-through', { name: 'Dim through', through: { faint: '#5a5e66' } });
		write('odd-edge', { name: 'Odd edge', hairline: 'thin' });
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir, env: { HEDDOHON_DEFAULT_THEME: 'liquid' } });
		const client = new Client(app.url);
		try {
			// Without an account, and the two in the order `app.css` had them.
			const login = (await client.page('/login')).html;
			assert.equal(own(login), `/* liquid.json */\n${LIQUID}\n/* paper.json */\n${PAPER}`);
			assert.ok(login.indexOf('id="hh-themes"') < login.indexOf('</head>'), 'the colours are not in the head');
			assert.match(login, /name="theme-color" content="#0b0c0f"/);

			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			for (const theme of ['dark', 'light', 'terminal', 'glitch']) {
				await client.json('/api/settings', 'PATCH', { theme });
				const { html } = await client.page('/');
				assert.match(html, new RegExp(`data-theme="${theme}"`));
				assert.equal(own(html), own(login), `${theme} is served other colours`);
				// A scheme from the data directory comes after, and names its scheme.
				assert.ok(html.indexOf('id="hh-themes"') < html.indexOf('id="hh-schemes"'), 'a file would not win over the theme');
			}
			await client.json('/api/settings', 'PATCH', { theme: 'light' });
			assert.match((await client.page('/')).html, /name="theme-color" content="#f0e7d5"/);
			for (const [theme, ground] of [['dark', '#0b0c0f'], ['light', '#f0e7d5']]) {
				const manifest = await (await fetch(`${app.url}/manifest.webmanifest?theme=${theme}`)).json();
				assert.equal(manifest.background_color, ground);
			}

			// What a file states is drawn as stated; what it leaves out is made.
			const style = (await client.page('/')).html.match(/<style id="hh-schemes">([\s\S]*?)<\/style>/)?.[1] ?? '';
			assert.match(
				style,
				/\[data-scheme='stated'\] \{\n\t--bg-base: #0d1117;\n\t--bg-sunken: #090c11;\n\t--bg-surface: #131820;\n\t--bg-raised: #1c2128;\n\t--bg-hover: #252b33;\n\t--bg-active: #2f363f;\n\t--text-strong: #f0f3f6;\n\t--text-default: #[0-9a-f]{6};\n\t--text-muted: #a9b1ba;\n\t--text-faint: #7d8590;\n\t--text-muted-through: #bcc3cb;\n\t--text-faint-through: #9aa2ac;\n\t--border-hairline: #21262d;\n\t--border-strong: #30363d;\n/
			);
			const harbour = style.match(/\[data-scheme='harbour'\] \{([^}]*)\}/)?.[1] ?? '';
			assert.match(harbour, /--bg-surface: #151920;/);
			assert.match(harbour, /--bg-sunken: #0b0e13;/);
			assert.doesNotMatch(harbour, /#131820|#a9b1ba|#21262d/);
			// A stated tone is held to 4.5:1 on the ground.
			const output = app.output();
			assert.match(output, /scheme-refused.*file=dim\.json.*\\"faint\\" holds 2\.\d:1 on the ground, under 4\.5:1/);
			assert.match(output, /scheme-refused.*dim-through\.json.*\\"through\.faint\\" holds 2\.\d:1 on the ground/);
			assert.match(output, /scheme-refused.*odd-edge\.json.*\\"hairline\\" is not a colour written #rrggbb/);
			assert.doesNotMatch(style, /dim|odd-edge/);
		} finally {
			await app.stop();
		}
	});

	test('settings saved before Terminal existed move to the default theme once, and a choice made since is kept', async () => {
		const { default: Database } = await import('better-sqlite3');
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-themes-'));
		const start = (theme) =>
			startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir, env: { HEDDOHON_DEFAULT_THEME: theme } });
		/** The stored settings as a release before Terminal wrote them: no `dots`, no `accent`, and a theme. */
		const storeOld = (theme) => {
			const db = new Database(join(dataDir, 'heddohon.db'));
			const row = db.prepare('SELECT account_id, data FROM settings').get();
			const { dots: _dots, accent: _accent, ...old } = JSON.parse(row.data);
			db.prepare('UPDATE settings SET data = ? WHERE account_id = ?').run(JSON.stringify({ ...old, theme }), row.account_id);
			db.close();
		};
		const client = new Client('');
		const theme = async (app) => {
			client.base = app.url;
			return (await (await client.json('/api/settings', 'GET')).json()).theme;
		};

		let app = await start('terminal');
		try {
			client.base = app.url;
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			await client.json('/api/settings', 'PATCH', { gridSize: 'compact' });
			await app.stop({ keepData: true });

			// `dark` was the one dark theme and was written with every save, so it is not a choice of Liquid.
			storeOld('dark');
			app = await start('terminal');
			assert.equal(await theme(app), 'terminal');
			assert.equal((await (await client.json('/api/settings', 'GET')).json()).gridSize, 'compact', 'the rest of the settings are as stored');
			// Chosen now, and stored with `dots`: it stays.
			await client.json('/api/settings', 'PATCH', { theme: 'dark' });
			assert.equal(await theme(app), 'dark');
			await app.stop({ keepData: true });
			app = await start('terminal');
			assert.equal(await theme(app), 'dark', 'Liquid chosen since is kept across a restart');
			await app.stop({ keepData: true });

			// Paper was chosen over the default, and is left alone.
			storeOld('light');
			app = await start('terminal');
			assert.equal(await theme(app), 'light');
			await app.stop({ keepData: true });

			// A deployment that starts accounts in Liquid moves nobody.
			storeOld('dark');
			app = await start('liquid');
			assert.equal(await theme(app), 'dark');
		} finally {
			await app.stop();
		}
	});

	test('the font is one of the six offered, and is in the first byte of the page', async () => {
		const geist = await (await user.json('/api/settings', 'PATCH', { font: 'geist' })).json();
		assert.equal(geist.font, 'geist');
		assert.match((await user.page('/search')).html, /<html[^>]* data-font="geist"/);
		const bogus = await (await user.json('/api/settings', 'PATCH', { font: '"><script>' })).json();
		assert.equal(bogus.font, 'geist', 'an unknown value keeps the one stored');
		const manrope = await (await user.json('/api/settings', 'PATCH', { font: 'manrope' })).json();
		assert.equal(manrope.font, 'manrope');
		assert.match((await user.page('/search')).html, /<html[^>]* data-font="manrope"/);
	});

	test('the aurora moves until an account says otherwise, and takes one of its three values and nothing else', async () => {
		await asFreshAccount('skywatcher', async (client) => {
			assert.equal((await (await client.request('/api/settings')).json()).aurora, 'moving');
			assert.match((await client.page('/')).html, /<div class="aurora[ "]/);
		});
		const still = await (await user.json('/api/settings', 'PATCH', { aurora: 'still' })).json();
		assert.equal(still.aurora, 'still');
		const bogus = await (await user.json('/api/settings', 'PATCH', { aurora: '"><b>' })).json();
		assert.equal(bogus.aurora, 'still', 'an unknown value keeps the one stored');
		const off = await (await user.json('/api/settings', 'PATCH', { aurora: 'off' })).json();
		assert.equal(off.aurora, 'off');
	});

	test('the room is lit by the drift until an account picks the aurora, and by nothing else', async () => {
		await asFreshAccount('driftwatcher', async (client) => {
			assert.equal((await (await client.request('/api/settings')).json()).backdrop, 'drift');
			assert.match((await client.page('/')).html, /<div class="aurora" data-backdrop="drift"/);
		});
		const aurora = await (await user.json('/api/settings', 'PATCH', { backdrop: 'aurora' })).json();
		assert.equal(aurora.backdrop, 'aurora');
		for (const refused of ['rays', 'ether', '"><b>']) {
			const kept = await (await user.json('/api/settings', 'PATCH', { backdrop: refused })).json();
			assert.equal(kept.backdrop, 'aurora', `${refused}: an unknown value keeps the one stored`);
		}
		const drift = await (await user.json('/api/settings', 'PATCH', { backdrop: 'drift' })).json();
		assert.equal(drift.backdrop, 'drift');
	});

	test('the settings page renders, and reads the admin flag once', async () => {
		subsonic.calls.reset();
		const { response, html } = await user.page('/settings');
		assert.equal(response.status, 200, explain('settings page failed'));
		assert.match(html, /Settings/);
		assert.equal(subsonic.calls.get('getUser'), 1);
		// A row is a label and a control: the profile name has no hint line
		// under it (#273), as #243 left every other field.
		assert.match(html, /id="profile-name"/);
		assert.doesNotMatch(html, /the public link reads/);
	});

	test('a settings tab is chosen by the address, with the other groups hidden but still in the form', async () => {
		const section = (html, heading) => html.match(new RegExp(`<section[^>]*>\\s*<div class="group-head[^>]*>\\s*<h2[^>]*>${heading}<`))?.[0] ?? '';
		const storage = (await user.page('/settings?tab=storage')).html;
		assert.doesNotMatch(section(storage, 'Cover cache'), /hidden/);
		assert.match(section(storage, 'Appearance'), /hidden/);
		// Saving reads every field, so the hidden groups' fields are still sent.
		assert.match(storage, /name="transcodeBitrateKbps"/);

		const history = (await user.page('/settings?tab=history')).html;
		assert.doesNotMatch(section(history, 'Listening history'), /hidden/);
		assert.match(section(history, 'Cover cache'), /hidden/);
		// Five tabs; the old tab names are the sections, as chips under You.
		const tabs = [...history.matchAll(/class="tab[^"]*"[^>]*>\s*([^<\s][^<]*?)\s*</g)].map((match) => match[1]);
		assert.deepEqual(tabs.slice(0, 4), ['You', 'Look', 'Playback', 'Connections']);
		assert.match(history, /class="tab[^"]*active[^"]*" href="\?tab=account"/);
		const chips = [...history.matchAll(/class="chip[^"]*" href="\?tab=(\w+)"/g)].map((match) => match[1]);
		assert.deepEqual(chips, ['account', 'security', 'history']);

		const back = (await user.page('/settings?lastfm=linked')).html;
		// Scrobbling is under Connections, beside AI and shared links.
		assert.match(back, /class="chip[^"]*active[^"]*" href="\?tab=connections" aria-current="page"/, 'the way back from last.fm opens on Scrobbling');
		assert.match(section(back, 'Session &amp; security'), /hidden/);
		assert.match(section(back, 'Appearance'), /hidden/);
	});
});

describe('artists', () => {
	test('pages are sliced at 100 on the server', async () => {
		const first = await user.page('/artists');
		assert.equal(first.response.status, 200, explain('artists page failed'));
		assert.match(first.html, /Artist 0000/);
		assert.match(first.html, /Artist 0099/);
		assert.ok(!first.html.includes('Artist 0100'));
		assert.match(first.html, /Filter 250 artists/);

		const last = await user.page('/artists?page=3');
		assert.match(last.html, /Artist 0249/);
		assert.ok(!last.html.includes('Artist 0199'));
	});

	test('the filter searches the whole library, not the page', async () => {
		const { html } = await user.page('/artists?q=0249');
		assert.match(html, /Artist 0249/);
		assert.ok(!html.includes('Artist 0001'));
	});

	test('page turns and filter queries inside 30s make one upstream call', async () => {
		// A fresh account, so nothing is remembered for it yet.
		subsonic.state.username = 'second';
		subsonic.state.password = 'secondpass';
		const client = new Client(app.url);
		await client.signIn({ username: 'second', password: 'secondpass', backend: 'subsonic' });
		subsonic.calls.reset();
		for (const path of ['/artists', '/artists?page=2', '/artists?page=3', '/artists?q=00', '/artists?q=01']) {
			assert.equal((await client.page(path)).response.status, 200);
		}
		assert.equal(subsonic.calls.get('getArtists'), 1);
		subsonic.state.username = 'testuser';
		subsonic.state.password = 'testpass';
	});

	test('concurrent requests share the one upstream call', async () => {
		subsonic.state.username = 'third';
		subsonic.state.password = 'thirdpass';
		const client = new Client(app.url);
		await client.signIn({ username: 'third', password: 'thirdpass', backend: 'subsonic' });
		subsonic.calls.reset();
		const pages = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((q) => client.page(`/artists?q=${q}`)));
		for (const { response } of pages) assert.equal(response.status, 200);
		assert.equal(subsonic.calls.get('getArtists'), 1);
		subsonic.state.username = 'testuser';
		subsonic.state.password = 'testpass';
	});
});

describe('the home page', () => {
	// As an account of its own: the home page reads the starred set, which the
	// favourites tests count the reads of for the shared one.
	test('the latest addition names the album without its year', async () => {
		await asFreshAccount('home', async (client) => {
			const { html } = await client.page('/');
			const featured = /<section class="featured[^"]*">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
			assert.match(featured, /Album 0/, explain('the latest addition is missing'));
			// Album 0 is from 2000 in the mock.
			assert.doesNotMatch(featured, /2000/);
		});
	});

	/*
	 * #386: the shelves in an order of the account's, and some hidden, with
	 * nothing asked for what a hidden one would show.
	 */
	test('the shelves come in the account\'s order, and a hidden one is neither drawn nor asked for', async () => {
		await asFreshAccount('shelves', async (client) => {
			const fresh = await (await client.json('/api/settings', 'PATCH', {})).json();
			assert.deepEqual(fresh.homeShelves, ['recentlyAdded', 'onRepeat', 'rediscover', 'onThisDay', 'mixes', 'newReleases', 'favourites', 'discover']);
			assert.deepEqual(fresh.homeHidden, []);
			let { html } = await client.page('/');
			assert.ok(html.indexOf('>Recently added<') > 0 && html.indexOf('>Recently added<') < html.indexOf('>On repeat<'), explain('the usual order'));
			assert.match(html, /Song 0a/, 'the favourites are shown');

			// Known names alone, each once; one left out keeps its usual place after the rest.
			const saved = await (
				await client.json('/api/settings', 'PATCH', {
					homeShelves: ['onRepeat', 'favourites', '__proto__', 'onRepeat', 7],
					homeHidden: ['favourites', 'nonsense', 'favourites']
				})
			).json();
			assert.deepEqual(saved.homeShelves, ['onRepeat', 'favourites', 'recentlyAdded', 'rediscover', 'onThisDay', 'mixes', 'newReleases', 'discover']);
			assert.deepEqual(saved.homeHidden, ['favourites']);
			// A patch of something else keeps both.
			const kept = await (await client.json('/api/settings', 'PATCH', { gridSize: 'compact' })).json();
			assert.deepEqual([kept.homeShelves, kept.homeHidden], [saved.homeShelves, saved.homeHidden]);

			subsonic.calls.reset();
			({ html } = await client.page('/'));
			assert.ok(html.indexOf('>On repeat<') > 0 && html.indexOf('>On repeat<') < html.indexOf('>Recently added<'), explain('On repeat comes first'));
			assert.doesNotMatch(html, /Song 0a/, 'the favourites are hidden');
			assert.equal(subsonic.calls.get('getStarred2') ?? 0, 0, 'the favourites are not read');

			await client.json('/api/settings', 'PATCH', { homeHidden: ['onRepeat'] });
			({ html } = await client.page('/'));
			assert.doesNotMatch(html, />On repeat</);
			assert.match(html, />Recently added</);
			assert.match(html, /Song 0a/);
		});
	});
});

describe('favourites', () => {
	test('home, every tab and "play favourites" read the starred set once', async () => {
		subsonic.calls.reset();
		assert.match((await user.page('/')).html, /Song 0a/, 'the home page shows a favourite');
		for (const tab of ['songs', 'albums', 'artists']) {
			assert.equal((await user.page(`/favourites?tab=${tab}`)).response.status, 200);
		}
		const tracks = await user.json('/api/tracks', 'POST', { source: 'starred' });
		assert.equal((await tracks.json()).songs.length, 2);
		assert.equal(subsonic.calls.get('getStarred2'), 1);
	});

	test('a star made here shows on the next load, inside the 30s', async () => {
		const response = await user.json('/api/star', 'POST', { id: 's5b', kind: 'song', starred: true });
		assert.equal(response.status, 200);
		assert.match((await user.page('/favourites?tab=songs')).html, /Song 5b/);

		await user.json('/api/star', 'POST', { id: 's5b', kind: 'song', starred: false });
		assert.ok(!(await user.page('/favourites?tab=songs')).html.includes('Song 5b'));
	});

	test('tracks sort by when they were starred and by name', async () => {
		// Starred through the app so the listing is dropped, then dated by hand so
		// the order does not rest on two stars landing in different milliseconds.
		await user.json('/api/star', 'POST', { id: 's5b', kind: 'song', starred: true });
		await user.json('/api/star', 'POST', { id: 's10a', kind: 'song', starred: true });
		subsonic.state.starred.set('s5b', '2026-03-01T00:00:00Z');
		subsonic.state.starred.set('s10a', '2026-02-01T00:00:00Z');
		const order = (html) =>
			['Song 0a', 'Song 1a', 'Song 5b', 'Song 10a']
				.map((title) => [title, html.indexOf(`>${title}<`)])
				.sort((a, b) => a[1] - b[1])
				.map(([title]) => title);

		try {
			// Read once first: a list read for the first time is streamed after the
			// page (#344), and the HTML holds it from the second load.
			await user.page('/favourites?tab=songs');
			const newest = await user.page('/favourites?tab=songs');
			assert.match(newest.html, /Recently starred/);
			assert.deepEqual(order(newest.html), ['Song 5b', 'Song 10a', 'Song 1a', 'Song 0a']);

			// Numeric collation: 10 after 5, not between 1 and 5.
			const named = await user.page('/favourites?tab=songs&sort=alphabetical');
			assert.deepEqual(order(named.html), ['Song 0a', 'Song 1a', 'Song 5b', 'Song 10a']);

			// An order another tab offers, or none at all, falls back to the default.
			const unknown = await user.page('/favourites?tab=songs&sort=mostAlbums');
			assert.deepEqual(order(unknown.html), ['Song 5b', 'Song 10a', 'Song 1a', 'Song 0a']);
		} finally {
			await user.json('/api/star', 'POST', { id: 's5b', kind: 'song', starred: false });
			await user.json('/api/star', 'POST', { id: 's10a', kind: 'song', starred: false });
		}
	});

	test('a shuffle holds its order for its seed, and the chip deals a new seed', async () => {
		const ids = ['s2a', 's3a', 's4a', 's5b', 's10a'];
		for (const id of ids) await user.json('/api/star', 'POST', { id, kind: 'song', starred: true });
		const titles = ['Song 0a', 'Song 1a', 'Song 2a', 'Song 3a', 'Song 4a', 'Song 5b', 'Song 10a'];
		const order = (html) =>
			titles
				.map((title) => [title, html.indexOf(`>${title}<`)])
				.sort((a, b) => a[1] - b[1])
				.map(([title]) => title);

		try {
			// Read once first, as above: the first read is streamed.
			await user.page('/favourites?tab=songs&sort=random&seed=1');
			const first = await user.page('/favourites?tab=songs&sort=random&seed=1');
			assert.equal(first.response.status, 200, explain('shuffled favourites failed'));
			assert.match(first.html, />Random</);
			const again = await user.page('/favourites?tab=songs&sort=random&seed=1');
			assert.deepEqual(order(again.html), order(first.html), 'one seed, one order');
			assert.deepEqual([...order(first.html)].sort(), [...titles].sort(), 'every favourite is in the shuffle');

			// The hash is fixed, so which seeds differ is too; one of the next
			// twenty dealing the same seven in the same order would be a broken hash.
			const others = [];
			for (let seed = 2; seed <= 21; seed++) {
				others.push(order((await user.page(`/favourites?tab=songs&sort=random&seed=${seed}`)).html).join());
			}
			assert.ok(others.some((other) => other !== order(first.html).join()), 'every seed dealt the same order');

			// Without a seed one is drawn; a malformed one is replaced, not an error.
			assert.equal((await user.page('/favourites?tab=songs&sort=random')).response.status, 200);
			assert.equal((await user.page('/favourites?tab=songs&sort=random&seed=-4')).response.status, 200);
			assert.match(first.html, /href="\/favourites\?tab=songs&amp;sort=random&amp;seed=\d+"/);
		} finally {
			for (const id of ids) await user.json('/api/star', 'POST', { id, kind: 'song', starred: false });
		}
	});

	test('Jellyfin, which does not date a favourite, is not offered "recently starred"', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		jellyfin.state.favourites.add('a1');
		jellyfin.state.favourites.add('a2');
		try {
			// Read once first, as above: the first read is streamed.
			await client.page('/favourites?tab=artists&sort=recentlyStarred');
			const { response, html } = await client.page('/favourites?tab=artists&sort=recentlyStarred');
			assert.equal(response.status, 200, explain('Jellyfin favourites page failed'));
			assert.ok(!html.includes('Recently starred'));
			assert.match(html, /Most albums/);
		} finally {
			jellyfin.state.favourites.clear();
		}
	});
});

describe('Jellyfin albums by play', () => {
	/** The albums a page links to, in order, each once. */
	const albumOrder = (html) => [...new Set([...html.matchAll(/href="\/albums\/(b\d)"/g)].map((m) => m[1]))];

	test('are ranked from their songs\' plays, which is where Jellyfin keeps them', async () => {
		// Jellyfin leaves an album's own play count and date unset. Sorted by
		// those, every album tied and came back in name order: First, Second,
		// Third, Compilation.
		jellyfin.state.played = [
			{ Id: 't1', AlbumId: 'b2', PlayCount: 4, LastPlayedDate: '2026-09-20T10:00:00.0000000Z' },
			{ Id: 't2', AlbumId: 'b2', PlayCount: 3, LastPlayedDate: '2026-09-21T10:00:00.0000000Z' },
			{ Id: 'x1', AlbumId: 'b3', PlayCount: 1, LastPlayedDate: '2026-09-27T10:00:00.0000000Z' },
			{ Id: 'x2', AlbumId: 'b1', PlayCount: 5, LastPlayedDate: '2026-09-10T10:00:00.0000000Z' }
		];
		try {
			const client = new Client(app.url);
			await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
			const recent = await client.page('/albums?sort=recentlyPlayed');
			assert.equal(recent.response.status, 200, explain('recently played failed'));
			assert.deepEqual(albumOrder(recent.html), ['b3', 'b2', 'b1'], 'latest play first, unplayed left out');
			const most = await client.page('/albums?sort=mostPlayed');
			assert.deepEqual(albumOrder(most.html), ['b2', 'b1', 'b3'], 'plays of all its songs added up');
		} finally {
			jellyfin.state.played = [];
		}
	});

	test('nothing played leaves both lists empty', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const { response, html } = await client.page('/albums?sort=mostPlayed');
		assert.equal(response.status, 200, explain('most played failed'));
		assert.deepEqual(albumOrder(html), []);
	});
});

describe('the saved queue', () => {
	test('keeps the order from before shuffling while shuffle is on, and only then', async () => {
		const save = (body) => user.json('/api/play-state', 'PUT', body);
		try {
			await save({ songIds: ['s3a', 's1a', 's2a'], index: 0, shuffle: true, orderIds: ['s1a', 's2a', 's3a', 7] });
			const shuffled = await (await user.request('/api/play-state')).json();
			assert.deepEqual(shuffled.orderIds, ['s1a', 's2a', 's3a'], 'a non-string id was kept');

			await save({ songIds: ['s1a', 's2a', 's3a'], index: 0, shuffle: false, orderIds: ['s3a'] });
			assert.deepEqual((await (await user.request('/api/play-state')).json()).orderIds, []);
		} finally {
			await save({ songIds: [], index: 0, shuffle: false });
		}
	});
});

describe('held album details and suggestions', () => {
	test('an album page, a return to it and "Play" read the album once', async () => {
		await asFreshAccount('fifth', async (client) => {
			assert.equal((await client.page('/albums/al3')).response.status, 200, explain('album page failed'));
			assert.equal((await client.page('/albums/al3')).response.status, 200);
			const tracks = await client.json('/api/tracks', 'POST', { source: 'album', id: 'al3' });
			assert.deepEqual((await tracks.json()).songs.map((song) => song.id), ['s3a', 's3b']);
			assert.equal(subsonic.calls.get('getAlbum'), 1);

			// Reset first: the album page's "More from" reads `getArtist` as well.
			subsonic.calls.reset();
			await client.page('/artists/ar3');
			await client.page('/artists/ar3');
			assert.equal(subsonic.calls.get('getArtist'), 1);
		});
	});

	test('a star drops the held details, so the heart is right on the next load', async () => {
		await asFreshAccount('sixth', async (client) => {
			await client.page('/albums/al3');
			await client.json('/api/star', 'POST', { id: 's3a', kind: 'song', starred: true });
			try {
				await client.page('/albums/al3');
				assert.equal(subsonic.calls.get('getAlbum'), 2);
			} finally {
				await client.json('/api/star', 'POST', { id: 's3a', kind: 'song', starred: false });
			}
		});
	});

	test('a "You might like" shelf is read once, and a star leaves it', async () => {
		subsonic.state.similarAlbums = 3;
		try {
			await asFreshAccount('seventh', async (client) => {
				const { html } = await client.page('/albums/al4');
				// Streamed, so the shelf's albums arrive as data rather than markup.
				assert.match(html, /Album 5\b/, explain('the shelf is missing'));
				await client.json('/api/star', 'POST', { id: 's4a', kind: 'song', starred: true });
				await client.json('/api/star', 'POST', { id: 's4a', kind: 'song', starred: false });
				await client.page('/albums/al4');
				assert.equal(subsonic.calls.get('getSimilarSongs2'), 1);
				assert.equal(subsonic.calls.get('getAlbum'), 2, 'the star dropped the album itself');
			});
		} finally {
			subsonic.state.similarAlbums = 0;
		}
	});

	/*
	 * Navidrome with no similar artist in the library answers
	 * `getSimilarSongs2` with the artist's own tracks, which the shelf leaves
	 * out, and the album page had no shelf.
	 */
	test('a "You might like" shelf the similar tracks leave short is filled from the album\'s years or genre', async () => {
		subsonic.state.similarAlbums = 2;
		subsonic.state.alikeAlbums = 12;
		try {
			await asFreshAccount('eighth', async (client) => {
				const { html } = await client.page('/albums/al4');
				// The two similar ones first, then six from the same years: eight in all.
				for (const name of ['Album 5', 'Album 6', 'Album 20', 'Album 25']) assert.match(html, new RegExp(`${name}\\b`), explain(`${name} is not on the shelf`));
				assert.doesNotMatch(html, /Album 26\b/, 'the shelf holds more than eight');
				assert.equal(subsonic.calls.get('getRandomSongs'), 1);
				assert.deepEqual(subsonic.state.alikeAsked, { genre: null, fromYear: '2002', toYear: '2006' });
			});
			// With none similar at all, and the album's own artist among the answers.
			subsonic.state.similarAlbums = 0;
			await asFreshAccount('ninth', async (client) => {
				const { html } = await client.page('/albums/al21');
				assert.match(html, /Album 20\b/, explain('the shelf is missing'));
				assert.match(html, /Album 22\b/);
			});
		} finally {
			subsonic.state.similarAlbums = 0;
			subsonic.state.alikeAlbums = 0;
		}
	});
});

describe('links elsewhere', () => {
	test('an artist and an album page link MusicBrainz and Last.fm, and nothing that is not a web page', async () => {
		await asFreshAccount('elsewhere', async (client) => {
			const artist = await client.page('/artists/ar0');
			// Streamed, so the links arrive as data rather than markup.
			assert.match(artist.html, /https:\/\/musicbrainz\.org\/artist\/b09c8a50-7bfa-434f-a2cf-f9bf9f6f91a5/, explain('the MusicBrainz link is missing'));
			assert.match(artist.html, /https:\/\/www\.last\.fm\/music\/Artist\+0000/);

			const album = await client.page('/albums/al4');
			assert.match(album.html, /https:\/\/musicbrainz\.org\/release\/de5c6a49-a5ec-41d9-9117-a128898fa099/, explain('the album link is missing'));
			assert.doesNotMatch(album.html, /javascript:alert/);
			await client.page('/albums/al4');
			assert.equal(subsonic.calls.get('getAlbumInfo2'), 1, 'the links were not held');

			const bare = await client.page('/albums/al5');
			assert.doesNotMatch(bare.html, /Elsewhere|musicbrainz\.org/);
		});
	});

	test('on Jellyfin, from the item\'s ExternalUrls, without one that carries a password', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const { html } = await client.page('/albums/b2');
		assert.match(html, /https:\/\/musicbrainz\.org\/release\/11111111-2222-3333-4444-555555555555/, explain('the MusicBrainz link is missing'));
		assert.match(html, /MusicBrainz Release Group/);
		assert.doesNotMatch(html, /MusicBrainz Album|someone:secret/);
	});

	// Issue #358: the desktop app's Discord activity shows the cover by this id.
	test('an album\'s MusicBrainz release id, for the desktop app, and none for a release group', async () => {
		assert.equal((await fetch(`${app.url}/api/presence?album=al4`)).status, 401);
		await asFreshAccount('release', async (client) => {
			const presence = async (query) => (await client.request(`/api/presence?${query}`)).json();
			// Navidrome's tags, in capitals, given as MusicBrainz writes them.
			assert.deepEqual(await presence('album=al4&cover=al-4'), { cover: null, release: 'de5c6a49-a5ec-41d9-9117-a128898fa099' });
			assert.deepEqual(await presence('album=al5'), { cover: null, release: null });
			assert.deepEqual(await presence(''), { cover: null, release: null });
		});
		const jellyfinClient = new Client(app.url);
		await jellyfinClient.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		assert.deepEqual(await (await jellyfinClient.request('/api/presence?album=b2')).json(), { cover: null, release: '11111111-2222-3333-4444-555555555555' });
		assert.deepEqual(await (await jellyfinClient.request('/api/presence?album=b1')).json(), { cover: null, release: null });
	});
});

describe('a Discord cover from this server', () => {
	let on;
	before(async () => {
		on = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_DISCORD_COVERS: 'true' } });
	});
	after(async () => {
		await on?.stop();
	});

	test('is a link Discord fetches without a sign-in, for a cover the account has read, from the cache alone', async () => {
		const client = new Client(on.url);
		assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		const presence = async (query) => (await client.request(`/api/presence?${query}`)).json();

		// Not read yet: no link, and Cover Art Archive's release is still given.
		assert.deepEqual(await presence('album=al4&cover=al-4'), { cover: null, release: 'de5c6a49-a5ec-41d9-9117-a128898fa099' });

		const read = await client.request('/api/cover/al-4?size=256');
		const body = Buffer.from(await read.arrayBuffer());
		let link = null;
		for (let attempt = 0; attempt < 40 && !link; attempt++) {
			await new Promise((done) => setTimeout(done, 50));
			link = (await presence('album=al4&cover=al-4')).cover;
		}
		assert.match(link ?? '', /^\/api\/presence-cover\/[\w.-]+$/, 'no link for a cached cover');
		assert.ok(!link.includes('al-4') && !link.includes('testuser'), 'the link names the cover or the account');

		// As Discord fetches it: no cookie.
		const calls = subsonic.calls.get('getCoverArt');
		const fetched = await fetch(`${on.url}${link}`);
		assert.equal(fetched.status, 200);
		assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), body);
		assert.equal(subsonic.calls.get('getCoverArt'), calls, 'the music server was asked');
		assert.match(fetched.headers.get('content-security-policy') ?? '', /sandbox/);
		assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff');
		assert.equal(fetched.headers.get('cache-control'), 'public, max-age=86400');
		assert.equal((await fetch(`${on.url}${link}`, { method: 'HEAD' })).status, 200);

		// A token changed by one character, or none, is nothing.
		const token = link.split('/').pop();
		const flipped = token.slice(0, -2) + (token.at(-2) === 'A' ? 'B' : 'A') + token.at(-1);
		assert.equal((await fetch(`${on.url}/api/presence-cover/${flipped}`)).status, 404);
		assert.equal((await fetch(`${on.url}/api/presence-cover/nothing`)).status, 404);
		assert.equal((await fetch(`${on.url}/api/presence-cover/${'x'.repeat(2000)}`)).status, 404);
	});

	test('is not made or served where the switch is off', async () => {
		// The shared app has HEDDOHON_DISCORD_COVERS off: a link is a 404, not a 401.
		assert.equal((await fetch(`${app.url}/api/presence-cover/1.a.b.c`)).status, 404);
		await user.request('/api/cover/al-1?size=256').then((r) => r.arrayBuffer());
		assert.equal((await (await user.request('/api/presence?cover=al-1')).json()).cover, null);
	});
});

describe('appears on', () => {
	test('an artist page lists the albums of others the artist sings on, and nothing matched by title alone', async () => {
		await asFreshAccount('guestlist', async (client) => {
			const { html } = await client.page('/artists/ar1');
			// Streamed, so the albums arrive as data rather than markup.
			assert.match(html, /Album 2\b/, explain('the album Artist 0001 is a guest on is missing'));
			assert.doesNotMatch(html, /Album 3\b/, 'an album found by a title match was listed');
		});
	});

	test('on Jellyfin, from the tracks the artist is on', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const { html } = await client.page('/artists/g1');
		assert.match(html, /"Second"/, explain('Artist B\'s album with the guest track is missing'));
	});
});

describe('star ratings', () => {
	test('a rating reaches the music server and shows on the next load of the album', async () => {
		await asFreshAccount('rater', async (client) => {
			const before = await client.page('/albums/al4');
			assert.match(before.html, /aria-label="Not rated"/, explain('the album page offers no stars'));

			const response = await client.json('/api/rating', 'POST', { id: 'al4', rating: 4 });
			assert.equal(response.status, 200, explain('the rating was refused'));
			assert.equal(subsonic.state.ratings.get('al4'), 4);

			// Held details carry the rating, so the write has to drop them.
			const after = await client.page('/albums/al4');
			assert.match(after.html, /aria-label="Rated 4 of 5"/);
			assert.equal(subsonic.calls.get('getAlbum'), 2);

			await client.json('/api/rating', 'POST', { id: 's4a', rating: 2 });
			assert.equal(subsonic.state.ratings.get('s4a'), 2);
			const songs = await client.json('/api/songs', 'POST', { ids: ['s4a', 's4b'] });
			assert.deepEqual((await songs.json()).songs.map((song) => song.rating), [2, 0]);

			// 0 clears it, as a press on the lit star does.
			await client.json('/api/rating', 'POST', { id: 'al4', rating: 0 });
			assert.equal(subsonic.state.ratings.has('al4'), false);
		});
		subsonic.state.ratings.clear();
	});

	test('a rating is a whole number from 0 to 5, and the id is bounded', async () => {
		for (const body of [
			{ id: 'al4', rating: 6 },
			{ id: 'al4', rating: -1 },
			{ id: 'al4', rating: 2.5 },
			{ id: 'al4', rating: '3' },
			{ id: 'al4' },
			{ id: '', rating: 3 },
			{ id: 'x'.repeat(256), rating: 3 }
		]) {
			const response = await user.json('/api/rating', 'POST', body);
			assert.equal(response.status, 400, `${JSON.stringify(body).slice(0, 40)} was not refused`);
		}
		assert.equal(subsonic.state.ratings.size, 0);
	});

	test('Jellyfin, which keeps no ratings, draws no stars and refuses a rating', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const { html } = await client.page('/albums/b2');
		assert.doesNotMatch(html, /Not rated|Rated \d of 5/);
		const response = await client.json('/api/rating', 'POST', { id: 'b2', rating: 3 });
		assert.equal(response.status, 404);
	});
});

describe('folders', () => {
	test('the top of the only library lists its folders, with no level for the library', async () => {
		await asFreshAccount('browser1', async (client) => {
			const { response, html } = await client.page('/folders');
			assert.equal(response.status, 200, explain('the folders page failed'));
			assert.match(html, /href="\/folders\/d-ar0"/);
			assert.match(html, /href="\/folders\/d-empty"/);
			assert.doesNotMatch(html, /library%3A1/);
			assert.equal(subsonic.calls.get('getIndexes'), 1);
		});
	});

	test('a folder lists its tracks without the video, under the folders above it', async () => {
		await asFreshAccount('browser2', async (client) => {
			const { response, html } = await client.page('/folders/d-al3');
			assert.equal(response.status, 200, explain('the folder page failed'));
			const trail = /<nav class="trail[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
			const links = [...trail.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
			assert.deepEqual(links, ['/folders', '/folders/d-lib', '/folders/d-ar3']);
			assert.match(html, /Song 3a/);
			assert.match(html, /Song 3b/);
			assert.doesNotMatch(html, /A video/);
			// Its own directory, then one for each level above it.
			assert.equal(subsonic.calls.get('getMusicDirectory'), 3);

			// "Play" on the page just loaded is answered from the held folder.
			const tracks = await client.json('/api/tracks', 'POST', { source: 'folder', id: 'd-al3' });
			assert.deepEqual((await tracks.json()).songs.map((song) => song.id), ['s3a', 's3b']);
			assert.equal(subsonic.calls.get('getMusicDirectory'), 3);
		});
	});

	test('an empty folder says so, and a folder the server does not have is a 404', async () => {
		const empty = await user.page('/folders/d-empty');
		assert.equal(empty.response.status, 200);
		assert.match(empty.html, /This folder is empty/);
		assert.equal((await user.page('/folders/d-nothing')).response.status, 404);
		assert.equal((await user.page(`/folders/${'x'.repeat(256)}`)).response.status, 404);
	});

	test('with two libraries, the top lists them and each lists its own folders', async () => {
		subsonic.state.musicFolders = [
			{ id: 1, name: 'Music' },
			{ id: 2, name: 'Audiobooks' }
		];
		try {
			await asFreshAccount('browser3', async (client) => {
				const top = await client.page('/folders');
				assert.match(top.html, /href="\/folders\/library%3A1"/);
				assert.match(top.html, /Audiobooks/);
				const second = await client.page('/folders/library%3A2');
				assert.equal(second.response.status, 200, explain('the second library failed'));
				assert.match(second.html, /href="\/folders\/d-ar2"/);
				assert.doesNotMatch(second.html, /href="\/folders\/d-ar1"/);
				assert.equal((await client.page('/folders/library%3A9')).response.status, 404);
			});
		} finally {
			subsonic.state.musicFolders = [{ id: 1, name: 'Music' }];
		}
	});

	// Issue #365: an account browses the libraries it picks.
	test('an account picks the libraries it browses, and its albums, artists and search keep to them', async () => {
		subsonic.state.musicFolders = [
			{ id: 1, name: 'Music' },
			{ id: 2, name: 'Audiobooks' }
		];
		subsonic.state.folderAsks = [];
		try {
			await asFreshAccount('libraries', async (client) => {
				// Streamed into the Account tab, which draws one switch a library.
				assert.match((await client.page('/settings?tab=account')).html, /"Audiobooks"/);

				const albums = async () => (await client.page('/albums')).html;
				assert.match(await albums(), /Album 1/);

				const saved = await (await client.json('/api/settings', 'PATCH', { libraries: ['2'] })).json();
				assert.deepEqual(saved.libraries, ['2']);
				const narrowed = await albums();
				assert.match(narrowed, /Album 2/);
				assert.doesNotMatch(narrowed, /Album 1</, 'an album of a library not picked is listed');
				assert.ok(subsonic.state.folderAsks.some((ask) => ask.method === 'getAlbumList2' && ask.folders.join() === '2'), 'the album list was not narrowed');
				const search = (await client.page('/search?q=Song')).html;
				assert.match(search, /Song 2a/);
				assert.doesNotMatch(search, /Song 1a/, 'search found a song of a library not picked');
				// The Folders page still names every library: it is the music server's layout.
				assert.match((await client.page('/folders')).html, /Audiobooks/);

				// Back to all of them.
				assert.deepEqual((await (await client.json('/api/settings', 'PATCH', { libraries: [] })).json()).libraries, []);
				assert.match(await albums(), /Album 1/);
			});
		} finally {
			subsonic.state.musicFolders = [{ id: 1, name: 'Music' }];
		}
	});

	test('Jellyfin lists its music library as it is on disk, and a track is not a folder', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const top = await client.page('/folders');
		assert.equal(top.response.status, 200, explain('the Jellyfin folders page failed'));
		assert.match(top.html, /href="\/folders\/fb"/);
		assert.doesNotMatch(top.html, /Films/);

		const album = await client.page('/folders/b2');
		const trail = /<nav class="trail[^>]*>([\s\S]*?)<\/nav>/.exec(album.html)?.[1] ?? '';
		assert.deepEqual([...trail.matchAll(/href="([^"]+)"/g)].map((match) => match[1]), ['/folders', '/folders/lib1', '/folders/fb']);
		assert.match(album.html, /Track 1/);
		assert.equal((await client.page('/folders/t1')).response.status, 404);
	});
});

describe('playback on another browser', () => {
	const signedIn = async (username = 'testuser', password = 'testpass') => {
		const client = new Client(app.url);
		await client.signIn({ username, password, backend: 'subsonic' });
		return client;
	};

	test('two browsers of one account see each other, and one plays and pauses the other', async () => {
		const desktop = await signedIn();
		const phone = await signedIn();
		const a = await listen(desktop);
		const b = await listen(phone);
		try {
			const { peers } = await b.next('peers');
			assert.deepEqual(new Set(peers.map((peer) => peer.id)), new Set([a.id, b.id]));

			const state = { songId: 's3a', title: 'Song 3a', artist: 'Artist 0003', coverArt: 'al-3', position: 12, duration: 180, playing: true, volume: 0.5 };
			assert.equal((await desktop.json('/api/remote/state', 'POST', { peer: a.id, state })).status, 200);
			const seen = await b.next('peers');
			const reported = seen.peers.find((peer) => peer.id === a.id);
			assert.equal(reported.state.title, 'Song 3a');
			assert.equal(reported.state.playing, true);
			assert.equal(typeof seen.now, 'number');

			// A progress report that continues the position is not broadcast again; a seek is.
			assert.equal((await desktop.json('/api/remote/state', 'POST', { peer: a.id, state: { ...state, position: 12.5 } })).status, 200);
			await assert.rejects(b.next('peers', 300), /no peers event/);
			assert.equal((await desktop.json('/api/remote/state', 'POST', { peer: a.id, state: { ...state, position: 100 } })).status, 200);
			assert.equal((await b.next('peers')).peers.find((peer) => peer.id === a.id).state.position, 100);

			assert.equal((await phone.json('/api/remote', 'POST', { to: a.id, command: { type: 'toggle' } })).status, 200);
			assert.deepEqual(await a.next('command'), { type: 'toggle' });
			await phone.json('/api/remote', 'POST', { to: a.id, command: { type: 'seek', position: 42 } });
			assert.deepEqual(await a.next('command'), { type: 'seek', position: 42 });

			// "Play here": the phone asks, and the desktop answers with its queue.
			await phone.json('/api/remote', 'POST', { to: a.id, command: { type: 'handoff', to: b.id } });
			assert.deepEqual(await a.next('command'), { type: 'handoff', to: b.id });
			const transfer = { type: 'transfer', ids: ['s3a', 's3b'], index: 1, position: 30, playing: true };
			assert.equal((await desktop.json('/api/remote', 'POST', { to: b.id, command: transfer })).status, 200);
			assert.deepEqual(await b.next('command'), transfer);
		} finally {
			a.cancel();
			b.cancel();
		}
	});

	test('another account reaches neither browser, nor reports for them', async () => {
		const desktop = await signedIn();
		const a = await listen(desktop);
		try {
			await asFreshAccount('stranger', async (stranger) => {
				const sent = await stranger.json('/api/remote', 'POST', { to: a.id, command: { type: 'pause' } });
				assert.equal(sent.status, 404);
				const reported = await stranger.json('/api/remote/state', 'POST', { peer: a.id, state: null });
				assert.equal(reported.status, 404);
			});
			// A second browser of the same account may send to it, but not report as it.
			const other = await signedIn();
			const reported = await other.json('/api/remote/state', 'POST', { peer: a.id, state: null });
			assert.equal(reported.status, 404);
			await assert.rejects(a.next('command', 300), /no command event/);
		} finally {
			a.cancel();
		}
	});

	test('a command is one of the few it can be, with every field in bounds', async () => {
		const desktop = await signedIn();
		const a = await listen(desktop);
		try {
			const ids = (n) => Array.from({ length: n }, (_, i) => `s${i}a`);
			for (const command of [
				{ type: 'eject' },
				{ type: 'seek', position: -1 },
				{ type: 'seek', position: 'end' },
				{ type: 'volume', volume: 1.5 },
				{ type: 'transfer', ids: [], index: 0, position: 0, playing: true },
				{ type: 'transfer', ids: ids(1001), index: 0, position: 0, playing: true },
				{ type: 'transfer', ids: ids(2), index: 2, position: 0, playing: true },
				{ type: 'transfer', ids: ['x'.repeat(256)], index: 0, position: 0, playing: true },
				{ type: 'handoff', to: a.id },
				null
			]) {
				const response = await desktop.json('/api/remote', 'POST', { to: a.id, command });
				assert.equal(response.status, 400, `${JSON.stringify(command)?.slice(0, 60)} was not refused`);
			}
			assert.equal((await desktop.json('/api/remote', 'POST', { to: 'nobody', command: { type: 'pause' } })).status, 404);
		} finally {
			a.cancel();
		}
	});

	test('signing out ends the stream, and the other browsers are told', async () => {
		const desktop = await signedIn();
		const phone = await signedIn();
		const a = await listen(desktop);
		const b = await listen(phone);
		try {
			await b.next('peers');
			await desktop.request('/logout', { method: 'POST' });
			await Promise.race([a.closed, new Promise((_, reject) => setTimeout(() => reject(new Error('the stream stayed open')), 3000))]);
			for (;;) {
				const { peers } = await b.next('peers');
				if (!peers.some((peer) => peer.id === a.id)) break;
			}
			assert.equal((await phone.json('/api/remote', 'POST', { to: a.id, command: { type: 'pause' } })).status, 404);
		} finally {
			a.cancel();
			b.cancel();
		}
	});

	describe('listening together', () => {
		/** Switches guests (`HEDDOHON_TOGETHER_GUESTS`) under Settings, Features, as an administrator. Profile pages stay on, as by default. */
		const switchGuests = async (on) => {
			const admin = await signedIn();
			const response = await admin.request('/settings?/saveFeatures', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
				body: new URLSearchParams(on ? { togetherGuests: 'on', profiles: 'on' } : { profiles: 'on' }).toString()
			});
			assert.equal((await response.json()).type, 'success', 'guests could not be switched');
		};
		// Guests are off by default; the tests here have them on, and switch them off where they say so.
		before(() => switchGuests(true));
		after(() => switchGuests(false));

		/** A party that lets the people with the link add, unless `access` says otherwise. */
		const host = async (access = 'add') => {
			const client = await signedIn();
			const started = await client.json('/api/together', 'POST', {});
			assert.equal(started.status, 200, explain('listening together would not start'));
			const { party } = await started.json();
			assert.equal(party.access, 'listen', 'a party started letting the link add');
			if (access === 'listen') return { client, party };
			const set = await client.json('/api/together/access', 'POST', { access });
			assert.equal(set.status, 200, explain('the host could not let the party add'));
			return { client, party: (await set.json()).party };
		};
		const report = (client, state) => client.json('/api/together/state', 'POST', { state });
		const song = (id, extra = {}) => ({ songId: id, title: `Song ${id.slice(1)}`, artist: 'Artist', album: 'Album', coverArt: 'al-3', duration: 180, position: 10, playing: true, ...extra });

		test('a visitor with no account follows what the host plays, and may play only that', async () => {
			const { client, party } = await host();
			assert.equal((await (await client.request('/api/together')).json()).party.url, party.url);
			const visitor = new Client(app.url);
			const page = await visitor.page(party.url);
			assert.equal(page.response.status, 200, explain('the listen-together page was refused'));
			assert.match(page.html, /Waiting for the host/);

			const guest = await listen(visitor, `${party.url}/events`);
			assert.equal((await guest.next('state')).state, null, 'something played before the host reported');
			await report(client, song('s3a'));
			for (;;) {
				const { state } = await guest.next('state');
				if (state?.songId === 's3a') break;
			}
			try {
				assert.equal((await visitor.request(`${party.url}/stream?song=s3a`, { headers: { range: 'bytes=0-9' } })).status, 206);
				assert.equal((await visitor.request(`${party.url}/stream?song=s3b`)).status, 404, 'another track of the host plays');
				assert.equal((await visitor.request(`${party.url}/stream`)).status, 404);
				assert.equal((await visitor.request(`${party.url}/cover?song=s3a`)).status, 200);
				assert.match((await visitor.page(party.url)).html, /Song 3a/);
			} finally {
				guest.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('reactions come from a listener, from the set, and one a second', async () => {
			const { client, party } = await host();
			const one = await listen(new Client(app.url), `${party.url}/events`);
			const two = await listen(new Client(app.url), `${party.url}/events`);
			const visitor = new Client(app.url);
			try {
				const react = (listener, emoji) => visitor.json(`${party.url}/react`, 'POST', { listener, emoji });
				assert.equal((await react(one.id, '💩')).status, 400);
				assert.equal((await react('nobody', '🔥')).status, 404);
				assert.equal((await react(one.id, '🔥')).status, 200);
				const seen = await two.next('reaction');
				assert.equal(seen.emoji, '🔥');
				// The party is shown a tag, which cannot be reacted with: the id is the page's own.
				assert.equal(seen.from, one.tag);
				assert.notEqual(one.tag, one.id);
				assert.equal((await react(one.tag, '🎉')).status, 404, 'a reaction was sent with the tag everyone sees');
				assert.equal((await react(one.id, '🎉')).status, 429);
			} finally {
				one.cancel();
				two.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		/*
		 * The cap was checked before who was connecting: one visitor holding 50
		 * streams refused every listener, member and the host's own browser.
		 */
		test('visitors without an account filling the party leave the host and the members their way in', async () => {
			const { client, party } = await host();
			const streams = [];
			try {
				for (let i = 0; i < 50; i++) streams.push(await listen(new Client(app.url), `${party.url}/events`));
				assert.equal((await new Client(app.url).request(`${party.url}/events`)).status, 404, 'a 51st visitor was let in');
				// Every one from 127.0.0.1, which is not counted per visitor, and the log says why.
				assert.match(app.output(), /together-one-address/);
				streams.push(await listen(client, `${party.url}/events`));
				const second = await member(party);
				streams.push(second.stream);
				// An account holds up to four streams of its own.
				for (let i = 0; i < 3; i++) streams.push(await listen(second.client, `${party.url}/events`));
				assert.equal((await second.client.request(`${party.url}/events`)).status, 404, 'an account opened a fifth stream');
			} finally {
				for (const stream of streams) stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('ending it tells the listeners and closes the link, and so does the host signing out', async () => {
			const first = await host();
			const guest = await listen(new Client(app.url), `${first.party.url}/events`);
			await first.client.json('/api/together', 'DELETE', {});
			await guest.next('ended');
			assert.equal((await new Client(app.url).page(first.party.url)).response.status, 404);

			const second = await host();
			await report(second.client, song('s4a'));
			await second.client.request('/logout', { method: 'POST' });
			assert.equal((await new Client(app.url).page(second.party.url)).response.status, 404);
			assert.equal((await new Client(app.url).request(`${second.party.url}/stream?song=s4a`)).status, 404);
			assert.equal((await new Client(app.url).json('/api/together', 'POST', {})).status, 401);
		});

		/** An account on the host's music server with the party's stream open, joined as a member. */
		const member = async (party, username = 'seconduser', password = 'secondpass') => {
			const client = await signedIn(username, password);
			const stream = await listen(client, `${party.url}/events`);
			const joined = await client.json(`${party.url}/join`, 'POST', { listener: stream.id });
			assert.equal(joined.status, 200, explain('joining as a member was refused'));
			return { client, stream, member: (await joined.json()).member };
		};
		const add = (client, party, songId) => client.json(`${party.url}/queue`, 'POST', { songId });
		const upcoming = (client, applied, ids) =>
			client.json('/api/together/queue', 'POST', {
				applied,
				upcoming: ids.map((id) => ({ songId: id, title: `Song ${id.slice(1)}`, artist: 'Artist' }))
			});
		/** The next `queue` event that `matches`. */
		const queued = async (stream, matches) => {
			for (;;) {
				const event = await stream.next('queue');
				if (matches(event)) return event;
			}
		};
		/** Additions are held to one every 2 seconds per member. */
		const gap = () => new Promise((done) => setTimeout(done, 2100));

		test("a member's track reaches the host's browser, and is shown as theirs where the host's queue has it", async () => {
			const { client, party } = await host();
			const hosting = await listen(client, `${party.url}/events`);
			const guest = await listen(new Client(app.url), `${party.url}/events`);
			const second = await member(party);
			try {
				assert.deepEqual(await hosting.next('host'), { applied: 0, waiting: [], withdrawn: [] });
				for (;;) {
					const { members } = await hosting.next('members');
					if (members.some((entry) => entry.id === second.member.id && entry.name === 'seconduser')) break;
				}
				assert.equal((await (await second.client.request('/api/together')).json()).joined.url, party.url);

				const added = await add(second.client, party, 's5a');
				assert.equal(added.status, 200, explain('the addition was refused'));
				const { entry } = await added.json();
				const event = await hosting.next('add');
				assert.deepEqual(
					{ seq: event.seq, entry: event.entry, song: event.song.id, title: event.song.title, by: event.by },
					{ seq: 1, entry, song: 's5a', title: 'Song 5a', by: second.member }
				);
				// Before the host's browser has taken it, it leads what is up next.
				const waiting = await queued(guest, (shown) => shown.queue.length > 0);
				assert.deepEqual(waiting, { queue: [{ entry, title: 'Song 5a', artist: event.song.artist, by: second.member }], total: 1 });

				// In the host's queue, after an earlier track of the host's own.
				const report = await upcoming(client, 1, ['s3b', 's5a', 's5a']);
				assert.deepEqual((await report.json()).added, [null, { entry, name: 'seconduser' }, null]);
				const shown = await queued(guest, (now) => now.queue.length === 3);
				assert.deepEqual(
					shown.queue.map((row) => [row.title, row.by?.name ?? null]),
					[
						['Song 3b', null],
						['Song 5a', 'seconduser'],
						['Song 5a', null]
					]
				);
				// Played or removed by the host, it is let go.
				await upcoming(client, 1, ['s3b']);
				assert.deepEqual((await queued(guest, (now) => now.queue.length === 1)).queue[0].by, null);
				assert.equal((await second.client.json(`${party.url}/queue`, 'DELETE', { entry })).status, 404);
			} finally {
				hosting.cancel();
				guest.cancel();
				second.stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('a visitor with no account, an account on the other server and one that has not joined cannot add', async () => {
			const { client, party } = await host();
			const visitor = new Client(app.url);
			const anonymous = await listen(visitor, `${party.url}/events`);
			const other = new Client(app.url);
			await other.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
			const elsewhere = await listen(other, `${party.url}/events`);
			const second = await signedIn('seconduser', 'secondpass');
			subsonic.calls.reset();
			try {
				assert.equal((await visitor.json(`${party.url}/join`, 'POST', { listener: anonymous.id })).status, 401);
				assert.equal((await add(visitor, party, 's5a')).status, 401);
				assert.equal((await visitor.json(`${party.url}/queue`, 'DELETE', { entry: 'x' })).status, 401);

				assert.equal((await other.page(party.url)).response.status, 200, 'the other server does not listen');
				assert.equal((await other.json(`${party.url}/join`, 'POST', { listener: elsewhere.id })).status, 403);
				assert.equal((await add(other, party, 't1')).status, 403);

				assert.equal((await add(second, party, 's5a')).status, 403, 'an account that has not joined adds');
				// Another listener's stream is not one to join through without it being there.
				assert.equal((await second.json(`${party.url}/join`, 'POST', { listener: 'nobody' })).status, 404);
				assert.equal((await second.json(`${party.url}/join`, 'POST', { listener: anonymous.id })).status, 404, "a visitor's stream was joined by its id");
				// From another site, with the member's cookie: the origin check refuses it.
				const joined = await member(party);
				const forged = await joined.client.json(`${party.url}/queue`, 'POST', { songId: 's5a' }, { origin: 'https://elsewhere.example' });
				joined.stream.cancel();
				assert.equal(forged.status, 403);
				assert.equal((await second.json('/api/together/queue', 'POST', { applied: 0, upcoming: [] })).status, 404, 'a browser that is not the host reports the queue');
				assert.equal((await second.json('/api/together/members', 'DELETE', { member: 'x' })).status, 404);
				assert.equal(subsonic.calls.get('getSong'), 0, 'a refused addition was looked up');
			} finally {
				anonymous.cancel();
				elsewhere.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test("a track the host's account cannot read is refused, and so is one the member's cannot", async () => {
			const { client, party } = await host();
			const second = await member(party);
			subsonic.state.hidden.set('testuser', new Set(['s6a']));
			subsonic.state.hidden.set('seconduser', new Set(['s7a']));
			try {
				const unread = await add(second.client, party, 's6a');
				assert.equal(unread.status, 404);
				assert.equal((await unread.json()).message, "Not in the host's library");
				await gap();
				const own = await add(second.client, party, 's7a');
				assert.equal(own.status, 404);
				assert.equal((await own.json()).message, 'Not in your library');
				assert.equal((await add(second.client, party, 'x'.repeat(256))).status, 400);
			} finally {
				subsonic.state.hidden.clear();
				second.stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('additions are held to one every 2 seconds, and a refused one counts', async () => {
			const { client, party } = await host();
			const second = await member(party);
			try {
				assert.equal((await add(second.client, party, 's8a')).status, 200);
				assert.equal((await add(second.client, party, 's8b')).status, 429);
				await gap();
				assert.equal((await add(second.client, party, 'gone')).status, 404);
				assert.equal((await add(second.client, party, 's8b')).status, 429);
				await gap();
				assert.equal((await add(second.client, party, 's8b')).status, 200);
				assert.equal((await upcoming(client, 0, Array.from({ length: 1001 }, () => 's1a'))).status, 400);
			} finally {
				second.stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('a member takes back their own track only, and a member the host removes is out for the rest of the party', async () => {
			subsonic.state.others.set('thirduser', 'thirdpass');
			const { client, party } = await host();
			const hosting = await listen(client, `${party.url}/events`);
			const second = await member(party);
			const third = await member(party, 'thirduser', 'thirdpass');
			// The account's other page, open and not joined.
			const idle = await listen(second.client, `${party.url}/events`);
			try {
				const first = (await (await add(second.client, party, 's9a')).json()).entry;
				assert.equal((await third.client.json(`${party.url}/queue`, 'DELETE', { entry: first })).status, 404, "another member's track was taken back");
				// Not in the host's queue yet: it is dropped where it waits.
				assert.equal((await second.client.json(`${party.url}/queue`, 'DELETE', { entry: first })).status, 200);
				assert.equal((await queued(third.stream, (now) => now.total === 0)).queue.length, 0);

				await gap();
				const kept = (await (await add(second.client, party, 's9b')).json()).entry;
				const waits = (await (await add(third.client, party, 's9a')).json()).entry;
				await upcoming(client, 2, ['s9b']);
				// In the host's queue: the host's browser is told to take it out.
				assert.equal((await second.client.json(`${party.url}/queue`, 'DELETE', { entry: kept })).status, 200);
				assert.deepEqual(await hosting.next('remove'), { entry: kept });

				assert.equal((await third.client.json('/api/together/members', 'DELETE', { member: second.member.id })).status, 404, 'a member removed a member');
				assert.equal((await client.json('/api/together/members', 'DELETE', { member: second.member.id })).status, 200);
				await second.stream.next('removed');
				await idle.next('removed');
				await Promise.race([
					Promise.all([second.stream.closed, idle.closed]),
					new Promise((_, reject) => setTimeout(() => reject(new Error('a stream of the removed account stayed open')), 3000))
				]);
				await report(client, song('s9a'));
				assert.equal((await second.client.page(party.url)).response.status, 403);
				assert.equal((await second.client.request(`${party.url}/events`)).status, 404);
				assert.equal((await second.client.request(`${party.url}/stream?song=s9a`)).status, 404);
				assert.equal((await second.client.request(`${party.url}/cover?song=s9a`)).status, 404);
				assert.equal((await second.client.json(`${party.url}/join`, 'POST', { listener: third.stream.id })).status, 404);
				assert.equal((await add(second.client, party, 's9a')).status, 403);
				assert.equal((await (await second.client.request('/api/together')).json()).joined, null);
				// The other member is as they were, and their waiting track with them.
				assert.equal((await third.client.request(`${party.url}/stream?song=s9a`, { headers: { range: 'bytes=0-9' } })).status, 206);
				const reopened = await listen(client, `${party.url}/events`);
				const told = await reopened.next('host');
				reopened.cancel();
				assert.deepEqual([told.applied, told.waiting.map((addition) => addition.entry), told.withdrawn], [2, [waits], [kept]]);
			} finally {
				subsonic.state.others.delete('thirduser');
				hosting.cancel();
				second.stream.cancel();
				third.stream.cancel();
				idle.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		/** A visitor without an account with the party's stream open, joined as a guest under `name`. */
		const asGuest = async (party, name = 'Mila') => {
			const client = new Client(app.url);
			const stream = await listen(client, `${party.url}/events`);
			const joined = await client.json(`${party.url}/guest`, 'POST', { listener: stream.id, name });
			assert.equal(joined.status, 200, explain('joining as a guest was refused'));
			return { client, stream, member: (await joined.json()).member };
		};
		const browse = (client, party, params) => client.request(`${party.url}/library?${new URLSearchParams(params)}`);

		test('a party only listens until the host lets it add, and the switch reaches everyone at once', async () => {
			const { client, party } = await host('listen');
			const second = await member(party);
			const guest = await asGuest(party);
			try {
				assert.equal((await guest.stream.next('access')).access, 'listen');
				assert.equal((await add(second.client, party, 's5a')).status, 403, 'a member added to a party that only listens');
				assert.equal((await guest.client.json(`${party.url}/guest/queue`, 'POST', { songId: 's5a' })).status, 403, 'a guest added');
				assert.equal((await browse(guest.client, party, { view: 'search', q: 'Artist' })).status, 403, 'a guest searched the library');
				assert.equal((await second.client.json('/api/together/access', 'POST', { access: 'add' })).status, 404, 'a member opened the party');
				assert.equal((await client.json('/api/together/access', 'POST', { access: 'everything' })).status, 400);

				assert.equal((await client.json('/api/together/access', 'POST', { access: 'add' })).status, 200);
				assert.equal((await guest.stream.next('access')).access, 'add');
				assert.equal((await browse(guest.client, party, { view: 'search', q: 'Artist 0003' })).status, 200);

				await client.json('/api/together/access', 'POST', { access: 'listen' });
				assert.equal((await guest.stream.next('access')).access, 'listen');
				assert.equal((await browse(guest.client, party, { view: 'search', q: 'Artist 0003' })).status, 403, 'the switch back did not close the library');
			} finally {
				second.stream.cancel();
				guest.stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('a guest joins under a name, looks through the host\'s library and adds from it', async () => {
			const { client, party } = await host();
			const hosting = await listen(client, `${party.url}/events`);
			const stranger = new Client(app.url);
			try {
				// Without joining, nothing of the library.
				assert.equal((await browse(stranger, party, { view: 'artists' })).status, 403);
				assert.equal((await stranger.json(`${party.url}/guest/queue`, 'POST', { songId: 's3a' })).status, 403);
				const nameless = await listen(stranger, `${party.url}/events`);
				assert.equal((await stranger.json(`${party.url}/guest`, 'POST', { listener: nameless.id, name: '  \u0007 ' })).status, 400, 'a guest joined without a name');
				assert.equal((await stranger.json(`${party.url}/guest`, 'POST', { listener: 'not-a-stream', name: 'X' })).status, 404);
				nameless.cancel();

				assert.equal(party.guests, true, 'the dialog was not told guests can join');
				const guest = await asGuest(party, `  Mila ‮${'x'.repeat(60)}`);
				assert.equal(guest.member.guest, true);
				assert.equal(guest.member.name, `Mila ${'x'.repeat(27)}`, 'the name was not cleaned and cut');
				for (;;) {
					const { members } = await hosting.next('members');
					if (members.some((entry) => entry.id === guest.member.id && entry.guest)) break;
				}

				const found = await (await browse(guest.client, party, { view: 'search', q: 'Artist 0003' })).json();
				assert.deepEqual(Object.keys(found), ['songs', 'albums', 'artists']);
				assert.equal(found.songs[0].id, 's3a');
				assert.deepEqual(Object.keys(found.songs[0]).sort(), ['album', 'albumId', 'artist', 'artistId', 'disc', 'duration', 'id', 'title', 'track'], 'more of a track was sent than the page needs');
				const { artists } = await (await browse(guest.client, party, { view: 'artists' })).json();
				assert.ok(artists.length > 0 && artists.every((artist) => !('starred' in artist)));
				const { albums } = await (await browse(guest.client, party, { view: 'artist', id: 'ar3' })).json();
				assert.equal(albums[0].id, 'al3');
				const page = await (await browse(guest.client, party, { view: 'albums', sort: 'alphabetical' })).json();
				assert.ok(page.albums.length > 0);
				const album = await (await browse(guest.client, party, { view: 'album', id: 'al3' })).json();
				assert.equal(album.album.id, 'al3');
				assert.equal(album.songs[0].id, 's3a');
				assert.equal((await browse(guest.client, party, { view: 'album', id: 'nothing' })).status, 404);
				assert.equal((await browse(guest.client, party, { view: 'album' })).status, 400);
				assert.equal((await browse(guest.client, party, { view: 'playlists' })).status, 400);
				const { genres } = await (await browse(guest.client, party, { view: 'genres' })).json();
				assert.ok(Array.isArray(genres));
				if (genres.length > 0) {
					const inGenre = await browse(guest.client, party, { view: 'genre', id: genres[0].id });
					assert.equal(inGenre.status, 200);
					assert.ok(Array.isArray((await inGenre.json()).albums));
				}
				assert.equal((await browse(guest.client, party, { view: 'genre' })).status, 400);

				const added = await guest.client.json(`${party.url}/guest/queue`, 'POST', { songId: 's3a' });
				assert.equal(added.status, 200, explain('the guest\'s addition was refused'));
				const { entry } = await added.json();
				const event = await hosting.next('add');
				assert.deepEqual([event.entry, event.song.id, event.by], [entry, 's3a', { id: guest.member.id, name: guest.member.name }]);
				assert.equal((await guest.client.json(`${party.url}/guest/queue`, 'POST', { songId: 's3b' })).status, 429, 'a second track inside 2 seconds');
				await gap();
				assert.equal((await guest.client.json(`${party.url}/guest/queue`, 'POST', { songId: 'missing' })).status, 404);

				// The cookie keeps the guest across a reload: a new stream, the same name and additions.
				guest.stream.cancel();
				const again = await listen(guest.client, `${party.url}/events`);
				const rejoined = await (await guest.client.json(`${party.url}/guest`, 'POST', { listener: again.id, name: 'Mila' })).json();
				assert.equal(rejoined.member.id, guest.member.id);
				assert.equal((await guest.client.json(`${party.url}/guest/queue`, 'DELETE', { entry })).status, 200);
				assert.equal((await stranger.json(`${party.url}/guest/queue`, 'DELETE', { entry })).status, 404);

				// Removed by the host, the stream ends and the cookie no longer lets the guest in.
				assert.equal((await client.json('/api/together/members', 'DELETE', { member: guest.member.id })).status, 200);
				await again.next('removed');
				assert.equal((await browse(guest.client, party, { view: 'artists' })).status, 403);
				const back = await listen(guest.client, `${party.url}/events`);
				assert.equal((await guest.client.json(`${party.url}/guest`, 'POST', { listener: back.id, name: 'Mila' })).status, 403);
				back.cancel();
			} finally {
				hosting.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		// Follow-up to #350: a guest browses as the host does.
		test('a guest sees only the libraries the host browses, and an album\'s version', async () => {
			subsonic.state.musicFolders = [
				{ id: 1, name: 'Music' },
				{ id: 2, name: 'Audiobooks' }
			];
			subsonic.state.albumShapes.set('al2', { version: 'Deluxe Edition' });
			const { client, party } = await host();
			const guest = await asGuest(party);
			try {
				assert.equal((await client.json('/api/settings', 'PATCH', { libraries: ['2'] })).status, 200);
				const { albums } = await (await browse(guest.client, party, { view: 'albums', sort: 'alphabetical' })).json();
				assert.deepEqual(albums.map((album) => album.id), ['al2'], 'a guest listed an album of a library the host does not browse');
				assert.equal(albums[0].version, 'Deluxe Edition');
				const { artists } = await (await browse(guest.client, party, { view: 'artists' })).json();
				assert.deepEqual(artists.map((artist) => artist.id), ['ar2']);
				// The host's own Artists page, read after the guest's list: the same library alone.
				const own = (await client.page('/artists')).html;
				assert.match(own, /Artist 0002/);
				assert.doesNotMatch(own, /Artist 0001/, 'the guest\'s read filled the host\'s list with every library');
			} finally {
				guest.stream.cancel();
				await client.json('/api/settings', 'PATCH', { libraries: [] });
				await client.json('/api/together', 'DELETE', {});
				subsonic.state.musicFolders = [{ id: 1, name: 'Music' }];
				subsonic.state.albumShapes.clear();
			}
		});

		test('guests read the whole lists of the host\'s library from memory, not once a request', async () => {
			const { client, party } = await host();
			const first = await asGuest(party, 'Mila');
			const second = await asGuest(party, 'Noah');
			try {
				const artists = subsonic.calls.get('getArtists') ?? 0;
				const genres = subsonic.calls.get('getGenres') ?? 0;
				for (const guest of [first, second, first, second, first]) {
					assert.equal((await browse(guest.client, party, { view: 'artists' })).status, 200);
					assert.equal((await browse(guest.client, party, { view: 'genres' })).status, 200);
				}
				// One read each at most, shared by the party's guests (`listings.ts`), and none when the host's list was already held.
				assert.ok((subsonic.calls.get('getArtists') ?? 0) - artists <= 1, 'the artists were read for each request');
				assert.ok((subsonic.calls.get('getGenres') ?? 0) - genres <= 1, 'the genres were read for each request');
			} finally {
				first.stream.cancel();
				second.stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('with guests switched off, a visitor without an account listens, and the guest and library routes are not there', async () => {
			await switchGuests(false);
			const { client, party } = await host();
			const visitor = new Client(app.url);
			const stream = await listen(visitor, `${party.url}/events`);
			try {
				assert.equal(party.guests, false, 'the dialog was told guests can join');
				assert.equal((await visitor.json(`${party.url}/guest`, 'POST', { listener: stream.id, name: 'Mila' })).status, 404);
				assert.equal((await visitor.json(`${party.url}/guest/queue`, 'POST', { songId: 's3a' })).status, 404);
				assert.equal((await visitor.json(`${party.url}/guest/queue`, 'DELETE', { entry: 'x' })).status, 404);
				for (const view of ['artists', 'genres', 'search']) {
					assert.equal((await browse(visitor, party, { view, q: 'Artist 0003' })).status, 404, `the library answered ${view}`);
				}
				// The page offers Join without a name, as before guests.
				const { html } = await visitor.page(party.url);
				assert.ok(!html.includes('Your name, shown to the others'), 'the page asked for a name');
				assert.match(html, /"guests":false|guests:false/);
				// A member still joins and adds.
				const second = await member(party);
				try {
					assert.equal((await add(second.client, party, 's5a')).status, 200, explain('a member could not add'));
				} finally {
					second.stream.cancel();
				}
			} finally {
				stream.cancel();
				await client.json('/api/together', 'DELETE', {});
				await switchGuests(true);
			}
		});

		test('an account on the host\'s music server joins as a member, not as a guest', async () => {
			const { client, party } = await host();
			const second = await member(party);
			try {
				assert.equal((await second.client.json(`${party.url}/guest`, 'POST', { listener: second.stream.id, name: 'Someone' })).status, 403);
				const hosting = await listen(client, `${party.url}/events`);
				assert.equal((await client.json(`${party.url}/guest`, 'POST', { listener: hosting.id, name: 'Host' })).status, 404, 'the host joined its own party as a guest');
				hosting.cancel();
			} finally {
				second.stream.cancel();
				await client.json('/api/together', 'DELETE', {});
			}
		});

		test('a search for a member answers with songs of their own library, to an account only', async () => {
			assert.equal((await new Client(app.url).request('/api/search?q=Artist%200003')).status, 401);
			const client = await signedIn('seconduser', 'secondpass');
			const found = await (await client.request('/api/search?q=Artist%200003')).json();
			// The albums and artists are for Terminal's command line.
			assert.deepEqual(Object.keys(found), ['songs', 'albums', 'artists']);
			assert.equal(found.songs[0].id, 's3a');
			assert.deepEqual(await (await client.request('/api/search?q=a')).json(), { songs: [], albums: [], artists: [] });
		});
	});
	describe('listening now', () => {
		const JFIF = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
		/** A segment with this marker and body. */
		const segment = (marker, body) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
		/**
		 * The frame header of a JPEG that declares this size (what `jpegSize`
		 * reads), a scan of `padding` bytes and the end, with `extra` segments
		 * after the start.
		 */
		const jpeg = (width, height, padding = 0, extra = JFIF) =>
			new Uint8Array([
				...[0xff, 0xd8, ...extra],
				...[0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01],
				...segment(0xda, [0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
				...new Array(padding).fill(0),
				...[0xff, 0xd9]
			]);
		const picture = (client, body) =>
			client.request('/api/profile/avatar', { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body });
		const playing = { songId: 's3a', title: 'Song 3a', artist: 'Artist 0003', coverArt: 'al-3', album: 'Album 0003', albumId: 'al3', position: 12, duration: 180, playing: true, volume: 0.5 };

		test('an account is shown to the others once it chooses to be, under its name, for as long as it plays', async () => {
			const first = await signedIn();
			const second = await signedIn('seconduser', 'secondpass');
			const a = await listen(first);
			const b = await listen(second);
			try {
				// Each stream opens with the list and the account's own profile.
				assert.deepEqual((await b.next('listeners')).listeners, []);
				// The home page makes the profile's row, with its handle, unshown.
				const { id, ...you } = (await a.next('listeners')).you;
				assert.ok(id === null || /^[0-9a-f]{24}$/.test(id));
				assert.deepEqual(you, { name: null, shown: false, avatar: null });

				// Playing, and not shown: the other account is told nothing.
				assert.equal((await first.json('/api/remote/state', 'POST', { peer: a.id, state: playing })).status, 200);
				await assert.rejects(b.next('listeners', 300), /no listeners event/);

				const saved = await first.json('/api/profile', 'PATCH', { shown: true });
				assert.equal(saved.status, 200);
				const profile = await saved.json();
				assert.match(profile.id, /^[0-9a-f]{24}$/);
				const { listeners, now } = await b.next('listeners');
				assert.equal(typeof now, 'number');
				assert.equal(listeners.length, 1);
				const { at, ...shown } = listeners[0];
				assert.equal(typeof at, 'number');
				// Exactly these, and the handle in place of the account's id.
				assert.deepEqual(shown, {
					id: profile.id,
					name: 'testuser',
					avatar: null,
					backend: 'subsonic',
					songId: 's3a',
					title: 'Song 3a',
					artist: 'Artist 0003',
					album: 'Album 0003',
					albumId: 'al3',
					coverArt: 'al-3',
					position: 12,
					duration: 180
				});
				// An account is not in its own list, and reads its profile from the same event.
				const own = await a.next('listeners');
				assert.deepEqual(own.listeners, []);
				assert.equal(own.you.shown, true);

				// A progress report is not passed on, and a seek is.
				await first.json('/api/remote/state', 'POST', { peer: a.id, state: { ...playing, position: 13 } });
				await assert.rejects(b.next('listeners', 300), /no listeners event/);
				await first.json('/api/remote/state', 'POST', { peer: a.id, state: { ...playing, position: 100 } });
				assert.equal((await b.next('listeners')).listeners[0].position, 100);

				assert.equal((await first.json('/api/profile', 'PATCH', { name: 'DJ Test' })).status, 200);
				assert.equal((await b.next('listeners')).listeners[0].name, 'DJ Test');

				// Paused, it is gone from the list, and back when it plays.
				await first.json('/api/remote/state', 'POST', { peer: a.id, state: { ...playing, playing: false } });
				assert.deepEqual((await b.next('listeners')).listeners, []);
				await first.json('/api/remote/state', 'POST', { peer: a.id, state: playing });
				assert.equal((await b.next('listeners')).listeners.length, 1);

				// Turned off while playing, and then the browser closing while shown.
				await first.json('/api/profile', 'PATCH', { shown: false });
				assert.deepEqual((await b.next('listeners')).listeners, []);
				await first.json('/api/profile', 'PATCH', { shown: true });
				assert.equal((await b.next('listeners')).listeners.length, 1);
				a.cancel();
				assert.deepEqual((await b.next('listeners')).listeners, []);
			} finally {
				a.cancel();
				b.cancel();
				await first.json('/api/profile', 'PATCH', { shown: false, name: null });
			}
		});

		test('a display name is cleaned and cut to 32 characters, and is not the user name of another account', async () => {
			const client = await signedIn();
			const second = await signedIn('seconduser', 'secondpass');
			const named = async (name) => (await (await client.json('/api/profile', 'PATCH', { name })).json()).name;
			try {
				assert.equal(await named('  Ada ‮  Lovelace\n'), 'Ada Lovelace');
				assert.equal(await named('é'.repeat(40)), 'é'.repeat(32));
				assert.equal(await named('   '), null);
				assert.equal((await client.json('/api/profile', 'PATCH', { name: 'SecondUser' })).status, 409);
				// The other account may go by its own user name.
				assert.equal((await second.json('/api/profile', 'PATCH', { name: 'seconduser' })).status, 200);
				for (const body of [{ name: 5 }, { shown: 'yes' }, {}, null, []]) {
					assert.equal((await client.json('/api/profile', 'PATCH', body)).status, 400, JSON.stringify(body));
				}
				assert.deepEqual(await (await client.request('/api/profile')).json().then(({ id, ...rest }) => rest), {
					name: null,
					shown: false,
					avatar: null
				});
			} finally {
				await client.json('/api/profile', 'PATCH', { name: null });
				await second.json('/api/profile', 'PATCH', { name: null });
			}
		});

		test('a picture is a JPEG within the size and the dimensions, and is served as an image and nothing else', async () => {
			const client = await signedIn();
			const other = await signedIn('seconduser', 'secondpass');
			try {
				const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
				assert.equal((await picture(client, png)).status, 400);
				assert.equal((await picture(client, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).status, 400);
				assert.equal((await picture(client, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).status, 400);
				// A few bytes that declare 65535 pixels a side.
				assert.equal((await picture(client, jpeg(65535, 65535))).status, 400);
				assert.equal((await picture(client, jpeg(513, 256))).status, 400);
				// A frame of 65535 a side inside what `FF 00` and a length make look
				// like a segment, ahead of a small frame. A decoder drops `FF 00`
				// and reads the large one.
				const frame = (side) => [0xff, 0xc0, 0x00, 0x11, 0x08, side >> 8, side & 255, side >> 8, side & 255, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
				const hidden = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x00, 0x15, ...frame(65535), ...frame(256), 0xff, 0xd9]);
				assert.equal((await picture(client, hidden)).status, 400);
				// A restart marker belongs to the scan, not to the header.
				assert.equal((await picture(client, new Uint8Array([0xff, 0xd8, 0xff, 0xd0, ...frame(256), 0xff, 0xd9]))).status, 400);
				assert.equal((await picture(client, jpeg(256, 256, 96 * 1024))).status, 413);

				const bytes = jpeg(256, 256, 2000);
				const set = await picture(client, bytes);
				assert.equal(set.status, 200);
				const { id, avatar } = await set.json();
				assert.equal(typeof avatar, 'number');

				// Another account fetches it by the handle.
				const served = await other.request(`/api/profile/avatar/${id}?v=${avatar}`);
				assert.equal(served.status, 200);
				assert.equal(served.headers.get('content-type'), 'image/jpeg');
				assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
				assert.equal(served.headers.get('content-security-policy'), "default-src 'none'; sandbox");
				assert.match(served.headers.get('cache-control'), /^private, /);
				// Without JFIF's segment, which can hold a thumbnail.
				assert.deepEqual(new Uint8Array(await served.arrayBuffer()), jpeg(256, 256, 2000, []));

				assert.equal((await new Client(app.url).request(`/api/profile/avatar/${id}`)).status, 401);
				assert.equal((await other.request(`/api/profile/avatar/${'0'.repeat(24)}`)).status, 404);
				assert.equal((await other.request('/api/profile/avatar/..%2f..%2fprofile')).status, 404);
				// One account does not remove another's.
				assert.equal((await other.request('/api/profile/avatar', { method: 'DELETE' })).status, 200);
				assert.equal((await other.request(`/api/profile/avatar/${id}`)).status, 200);

				assert.equal((await client.request('/api/profile/avatar', { method: 'DELETE' })).status, 200);
				assert.equal((await other.request(`/api/profile/avatar/${id}`)).status, 404);
			} finally {
				await client.request('/api/profile/avatar', { method: 'DELETE' });
			}
		});

		test('a picture is kept without its metadata, and with its colour profile', async () => {
			const client = await signedIn();
			const other = await signedIn('seconduser', 'secondpass');
			const text = (value) => [...new TextEncoder().encode(value)];
			try {
				const icc = segment(0xe2, [...text('ICC_PROFILE\0'), 0x01, 0x01, ...text('sRGB')]);
				const adobe = segment(0xee, [...text('Adobe'), 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x01]);
				const exif = segment(0xe1, text('Exif\0\0MM\0*\0\0\0\x08GPS 52.3676N 4.9041E'));
				const xmp = segment(0xe1, text('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>Canon EOS R5 0123456789</x:xmpmeta>'));
				const comment = segment(0xfe, text('taken at home'));
				const photoshop = segment(0xed, text('Photoshop 3.0\0author'));
				const sent = new Uint8Array([
					...jpeg(256, 256, 64, [...JFIF, ...exif, ...icc, ...xmp, ...photoshop, ...adobe, ...comment]),
					// A second file after the end, as a polyglot carries one.
					...text('PK\x03\x04hidden.txt')
				]);
				const set = await picture(client, sent);
				assert.equal(set.status, 200);
				const { id } = await set.json();
				const served = new Uint8Array(await (await other.request(`/api/profile/avatar/${id}`)).arrayBuffer());
				assert.deepEqual(served, jpeg(256, 256, 64, [...icc, ...adobe]));
				const latin = Buffer.from(served).toString('latin1');
				for (const left of ['Exif', 'GPS', 'xmpmeta', 'Canon', 'taken at home', 'Photoshop', 'JFIF', 'hidden']) {
					assert.ok(!latin.includes(left), `${left} is still in the picture`);
				}

				// A scan's stuffed bytes and restart markers are its data, and a segment
				// after a scan (a progressive JPEG's next table) is walked like the rest.
				const scans = new Uint8Array([
					0xff, 0xd8,
					...[0xff, 0xc2, 0x00, 0x11, 0x08, 0x01, 0x00, 0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01],
					...segment(0xda, [0x01, 0x01, 0x00, 0x00, 0x00, 0x00]),
					...[0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56],
					...comment,
					...segment(0xc4, [0x10, ...new Array(16).fill(0)]),
					...segment(0xda, [0x01, 0x01, 0x00, 0x01, 0x3f, 0x00]),
					...[0x78, 0xff, 0xd9]
				]);
				const progressive = await picture(client, scans);
				assert.equal(progressive.status, 200);
				const kept = new Uint8Array(await (await other.request(`/api/profile/avatar/${(await progressive.json()).id}`)).arrayBuffer());
				const without = [...scans];
				without.splice(scans.indexOf(0x56) + 1, comment.length);
				assert.deepEqual(kept, new Uint8Array(without));

				// A scan that never ends, or a segment longer than what is left, is not a picture.
				assert.equal((await picture(client, jpeg(256, 256, 64).slice(0, -2))).status, 400);
				assert.equal((await picture(client, new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x40, 0x00, 0x00]))).status, 400);
			} finally {
				await client.request('/api/profile/avatar', { method: 'DELETE' });
			}
		});

		test('a changed password leaves the account not shown, with its name and picture kept', async () => {
			subsonic.state.username = 'wren';
			subsonic.state.password = 'wrenpass';
			try {
				const client = await signedIn('wren', 'wrenpass');
				assert.equal((await client.json('/api/profile', 'PATCH', { shown: true, name: 'Wren' })).status, 200);
				const { avatar } = await (await picture(client, jpeg(256, 256))).json();
				// On Subsonic this is also what the name passing to someone else looks like.
				subsonic.state.password = 'another-password';
				const next = await signedIn('wren', 'another-password');
				const { id, ...profile } = await (await next.request('/api/profile')).json();
				assert.deepEqual(profile, { name: 'Wren', shown: false, avatar });

				// Playing, the account is in nobody's list until it turns the switch on again.
				const watcher = await signedIn('seconduser', 'secondpass');
				const a = await listen(next);
				const b = await listen(watcher);
				try {
					assert.deepEqual((await b.next('listeners')).listeners, []);
					await next.json('/api/remote/state', 'POST', { peer: a.id, state: playing });
					// The list may be sent again for the saves above, which are held up
					// to 250 ms. Whatever arrives has nobody in it.
					await new Promise((done) => setTimeout(done, 400));
					for (;;) {
						const event = await b.next('listeners', 50).catch(() => null);
						if (!event) break;
						assert.deepEqual(event.listeners, [], 'an account whose password changed was shown');
					}
				} finally {
					a.cancel();
					b.cancel();
				}
			} finally {
				subsonic.state.username = 'testuser';
				subsonic.state.password = 'testpass';
			}
		});

		test('with HEDDOHON_LISTENERS=false nothing is sent and nobody can be shown', async () => {
			const off = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_LISTENERS: 'false' } });
			try {
				const client = new Client(off.url);
				await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
				const a = await listen(client);
				try {
					await a.next('peers');
					await assert.rejects(a.next('listeners', 300), /no listeners event/);
				} finally {
					a.cancel();
				}
				// The name and the picture are the profile page's too, and stay; being
				// shown in the list is what goes.
				assert.equal((await client.request('/api/profile')).status, 200);
				assert.equal((await client.json('/api/profile', 'PATCH', { shown: true })).status, 404);
				assert.equal((await client.json('/api/profile', 'PATCH', { name: 'Still named' })).status, 200);
				assert.equal((await picture(client, jpeg(256, 256))).status, 200);
				assert.equal((await client.request(`/api/profile/avatar/${'0'.repeat(24)}`)).status, 404);
				assert.doesNotMatch((await client.page('/settings?tab=account')).html, /Show others what I play/);
			} finally {
				await off.stop();
			}
		});
	});

});

describe('cast addresses', () => {
	const signedIn = async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		return client;
	};
	const addresses = async (client, ids) => {
		const response = await client.json('/api/cast', 'POST', { ids });
		assert.equal(response.status, 200, explain('cast addresses were refused'));
		return (await response.json()).urls;
	};

	test('an address plays its track with no cookie, in ranges, to a page on another origin', async () => {
		const urls = await addresses(await signedIn(), ['s2a', 's2b']);
		assert.deepEqual(Object.keys(urls), ['s2a', 's2b']);
		assert.match(urls.s2a, /^\/cast\/[\w.-]+$/);
		assert.notEqual(urls.s2a, urls.s2b);

		const response = await fetch(app.url + urls.s2a, { headers: { range: 'bytes=0-9' } });
		assert.equal(response.status, 206, explain('a cast address did not play'));
		assert.equal(response.headers.get('content-type'), 'audio/flac');
		assert.equal((await response.arrayBuffer()).byteLength, 10);
		// A receiver's page is on another origin: Chromecast's, or Apple's.
		assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin');
		assert.equal(response.headers.get('access-control-allow-origin'), '*');
		assert.equal(response.headers.get('cache-control'), 'private, no-store');
		assert.equal((await fetch(app.url + urls.s2a, { method: 'HEAD' })).status, 200);

		// Every other response keeps its policy.
		const page = await fetch(`${app.url}/login`);
		assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin');
	});

	test('a token changed to name another track, cut short or made up is refused', async () => {
		const url = (await addresses(await signedIn(), ['s2a'])).s2a;
		const [account, handle, , expiry, signature] = url.slice('/cast/'.length).split('.');
		const other = Buffer.from('s3a').toString('base64url');
		const later = (Number.parseInt(expiry, 36) + 86_400_000).toString(36);
		for (const path of [
			`/cast/${[account, handle, other, expiry, signature].join('.')}`,
			`/cast/${[account, handle, Buffer.from('s2a').toString('base64url'), later, signature].join('.')}`,
			url.slice(0, -4),
			'/cast/not-a-token',
			`/cast/${'a.'.repeat(4)}a`
		]) {
			const response = await fetch(app.url + path);
			assert.equal(response.status, 404, `${path.slice(0, 40)} was not refused`);
		}
	});

	test('signing out ends the addresses the session was given', async () => {
		const client = await signedIn();
		const url = (await addresses(client, ['s2a'])).s2a;
		assert.equal((await fetch(app.url + url)).status, 200);
		await client.request('/logout', { method: 'POST' });
		assert.equal((await fetch(app.url + url)).status, 404);
	});

	test('addresses are asked for by a signed-in browser, for 1 to 1000 ids', async () => {
		const client = await signedIn();
		for (const ids of [[], Array.from({ length: 1001 }, (_, i) => `s${i}a`), ['x'.repeat(256)], [3], 's2a']) {
			const response = await client.json('/api/cast', 'POST', { ids });
			assert.equal(response.status, 400, `${JSON.stringify(ids).slice(0, 40)} was not refused`);
		}
		assert.equal((await new Client(app.url).json('/api/cast', 'POST', { ids: ['s2a'] })).status, 401);
	});

	test('a token stays out of the log', async () => {
		// Every request line is written at `debug`.
		const logged = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_LOG_LEVEL: 'debug' } });
		try {
			const client = new Client(logged.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const url = (await (await client.json('/api/cast', 'POST', { ids: ['s2a'] })).json()).urls.s2a;
			const token = url.slice('/cast/'.length);
			assert.equal((await fetch(logged.url + url)).status, 200);
			await fetch(`${logged.url}/cast/${token.slice(0, -2)}xx`);
			assert.match(logged.output(), /\/cast\//, 'no request line was written');
			assert.ok(!logged.output().includes(token.slice(0, 40)), 'the token reached the log');
		} finally {
			await logged.stop();
		}
	});
});

describe('listening history', () => {
	const play = (client, songId, event = 'stop', completed = true) =>
		client.json('/api/playback', 'POST', { songId, event, position: 100, completed });
	/** The track titles on a history page, in order. */
	const titles = (html) => [...html.matchAll(/class="title hh-truncate[^"]*">([^<]+)</g)].map((m) => m[1]);

	test('a play past the threshold is listed newest first, and nothing short of one is', async () => {
		await asFreshAccount('listener', async (client) => {
			await play(client, 's3a');
			await play(client, 's4a', 'start', false);
			await play(client, 's4a', 'progress', false);
			await play(client, 's4b', 'stop', false);
			await new Promise((done) => setTimeout(done, 5));
			await play(client, 's5b');
			const { response, html } = await client.page('/history');
			assert.equal(response.status, 200, explain('the history page failed'));
			assert.deepEqual(titles(html), ['Song 5b', 'Song 3a']);
			assert.match(html, /2 plays/);
			assert.match(html, /Today/);
		});
	});

	test('plays are noted with reporting to the music server turned off', async () => {
		await asFreshAccount('quiet', async (client) => {
			const saved = await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			assert.equal(saved.status, 200);
			await play(client, 's6a');
			assert.equal(subsonic.calls.get('scrobble'), 0, 'reported upstream while turned off');
			assert.deepEqual(titles((await client.page('/history')).html), ['Song 6a']);
		});
	});

	test('one account reads only its own, a deleted track is left out, and clearing empties it', async () => {
		await asFreshAccount('owner', async (client) => {
			await play(client, 's7a');
			await play(client, 's7b');
			await asFreshAccount('neighbour', async (other) => {
				assert.deepEqual(titles((await other.page('/history')).html), []);
			});
			subsonic.state.username = 'owner';
			subsonic.state.password = 'ownerpass';

			subsonic.state.missing.add('s7b');
			try {
				assert.deepEqual(titles((await client.page('/history')).html), ['Song 7a']);
			} finally {
				subsonic.state.missing.delete('s7b');
			}

			const cleared = await client.request('/settings?/clearHistory', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
				body: ''
			});
			assert.equal(cleared.status, 200);
			const after = (await client.page('/history')).html;
			assert.deepEqual(titles(after), []);
			assert.match(after, /Nothing yet/);
		});
	});

	test('with 90 days chosen, an account keeps at most 5000 plays, the oldest dropped', async () => {
		await asFreshAccount('heavy', async (client) => {
			// Kept for good by default, which has no limit.
			await client.json('/api/settings', 'PATCH', { reportPlayback: false, historyDays: 90 });
			// s0a first, then 5000 more: s0a is the one past the limit.
			await play(client, 's0a');
			for (let batch = 0; batch < 100; batch++) {
				await Promise.all(Array.from({ length: 50 }, (_, i) => play(client, `s${1 + ((batch * 50 + i) % 30)}b`)));
			}
			const last = await client.page('/history?page=50');
			assert.match(last.html, /5,000 plays/, explain('the history was not held to 5000'));
			assert.ok(!titles(last.html).includes('Song 0a'), 'the oldest play was kept');
		});
	});

	test('kept for good, the default, an account keeps plays past 5000', async () => {
		await asFreshAccount('hoarder', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			await play(client, 's0a');
			for (let batch = 0; batch < 101; batch++) {
				await Promise.all(Array.from({ length: 50 }, (_, i) => play(client, `s${1 + ((batch * 50 + i) % 30)}b`)));
			}
			const last = await client.page('/history?page=51');
			assert.match(last.html, /5,051 plays/, explain('plays past 5000 were dropped'));
			assert.ok(titles(last.html).includes('Song 0a'), 'the oldest play was dropped');
		});
	});

	test('Recently played, Your listening and Recap are tabs of each other, under History on the rail', async () => {
		// The tab open is the segment's checked radio.
		const current = (html) => /aria-label="Listening history"[\s\S]*?aria-checked="true"[^>]*>([\s\S]*?)<\/button>/.exec(html)?.[1].replace(/<!--[\s\S]*?-->/g, '').trim();
		const rail = (html) => /class="link[^"]*" href="[^"]*" aria-current="page"[^>]*>[\s\S]*?nav-label[^>]*>([^<]+)</.exec(html)?.[1];
		for (const [path, tab] of [['/history', 'Recently played'], ['/stats', 'Your listening'], ['/stats/recap', 'Recap']]) {
			const { html } = await user.page(path);
			assert.equal(current(html), tab, `${path} does not mark its tab`);
			assert.equal(rail(html), 'History', `${path} does not light History on the rail`);
		}
	});

	test('Jellyfin plays are noted too', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		await play(client, 't2');
		assert.deepEqual(titles((await client.page('/history')).html), ['Track 2']);
	});

	/** Runs the import as the enhanced form does, and returns what the action answered. */
	async function importHistory(client) {
		const response = await client.request('/settings?/importHistory', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: ''
		});
		const result = await response.json();
		// Serialised with devalue: the first entry maps each key to its value's index.
		const data = JSON.parse(result.data);
		const imported = data[data[0].historyImported];
		return { type: result.type, found: data[imported.found], imported: data[imported.imported] };
	}
	const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

	test('the last play of each song comes in from Navidrome once, beside the plays already here', async () => {
		await asFreshAccount('importer', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			await play(client, 's3a');
			// s3a's date is the play above, as Navidrome records the scrobble.
			subsonic.state.played.set('s3a', new Date().toISOString());
			subsonic.state.played.set('s4b', daysAgo(30));
			subsonic.state.played.set('s5a', daysAgo(400));
			try {
				const first = await importHistory(client);
				assert.equal(first.type, 'success', explain('the import failed'));
				assert.deepEqual([first.found, first.imported], [3, 2]);
				assert.equal(subsonic.calls.get('search3'), 2, 'the library was not read to its end, 500 songs a page');
				assert.deepEqual(titles((await client.page('/history')).html), ['Song 3a', 'Song 4b', 'Song 5a']);
				assert.match((await client.page('/stats?period=all')).html, /Artist 0005/, 'the stats did not count an imported play');

				const again = await importHistory(client);
				assert.deepEqual([again.found, again.imported], [3, 0], 'a second import added plays again');

				// Kept for 90 days, a play older than that is not brought in.
				await client.json('/api/settings', 'PATCH', { historyDays: 90 });
				await client.request('/settings?/clearHistory', {
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
					body: ''
				});
				assert.equal((await importHistory(client)).imported, 2);
				assert.deepEqual(titles((await client.page('/history')).html), ['Song 3a', 'Song 4b']);
			} finally {
				subsonic.state.played.clear();
			}
		});
	});

	test('the last play of each song comes in from Jellyfin', async () => {
		jellyfin.state.played = [{ Id: 't3', AlbumId: 'b2', PlayCount: 2, LastPlayedDate: daysAgo(3).replace('Z', '0000Z') }];
		try {
			const client = new Client(app.url);
			await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
			const result = await importHistory(client);
			assert.deepEqual([result.found, result.imported], [1, 1]);
			assert.equal(titles((await client.page('/history')).html).at(-1), 'Track 3');
		} finally {
			jellyfin.state.played = [];
		}
	});

	test('the history downloads as CSV and as ListenBrainz listens, with each play\'s source and browser, whole or for a range', async () => {
		await asFreshAccount('exporter', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			const firefox = { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0' } };
			// A title a spreadsheet would run as a formula.
			subsonic.state.songTitles.set('s3a', '=HYPERLINK("https://evil.example","x")');
			subsonic.state.played.set('s5a', daysAgo(30));
			let middle;
			try {
				await client.json('/api/playback', 'POST', { songId: 's3a', event: 'stop', position: 100, completed: true }, firefox);
				await new Promise((done) => setTimeout(done, 5));
				middle = Date.now();
				await new Promise((done) => setTimeout(done, 5));
				await play(client, 's4b');
				assert.equal((await importHistory(client)).imported, 1);
			} finally {
				subsonic.state.songTitles.clear();
				subsonic.state.played.clear();
			}

			const csv = await client.request('/api/history/export?format=csv');
			assert.equal(csv.status, 200, explain('the CSV export failed'));
			assert.match(csv.headers.get('content-type'), /^text\/csv; charset=utf-8/);
			assert.match(csv.headers.get('content-disposition'), /^attachment; filename="heddohon-listening-\d{4}-\d\d-\d\d\.csv"$/);
			assert.match(csv.headers.get('cache-control'), /no-store/);
			const lines = (await csv.text()).split('\r\n');
			assert.equal(lines.pop(), '', 'the last line does not end');
			assert.equal(lines[0], 'played_at,track,artist,album,duration_seconds,device,source,song_id');
			// Oldest first: the imported play, 30 days back, then the two made here.
			assert.equal(lines.length, 4, lines.join('\n'));
			assert.match(lines[1], /^\d{4}-\d\d-\d\dT[\d:.]+Z,Song 5a,Artist 0005,Album 5,180,,music-server,s5a$/);
			assert.match(lines[2], /,"'=HYPERLINK\(""https:\/\/evil\.example"",""x""\)",Artist 0003,Album 3,180,Firefox on Linux,heddohon,s3a$/);
			assert.match(lines[3], /,Song 4b,Artist 0004,Album 4,180,,heddohon,s4b$/);

			const json = await client.request('/api/history/export?format=json');
			assert.equal(json.status, 200);
			assert.match(json.headers.get('content-disposition'), /\.json"$/);
			const listens = await json.json();
			assert.equal(listens.length, 3);
			assert.equal(listens[1].listened_at, Math.floor(Date.parse(lines[2].split(',')[0]) / 1000));
			assert.deepEqual(listens[1].track_metadata, {
				artist_name: 'Artist 0003',
				track_name: '=HYPERLINK("https://evil.example","x")',
				release_name: 'Album 3',
				additional_info: {
					media_player: 'Heddohon',
					submission_client: 'Heddohon',
					submission_client_version: listens[1].track_metadata.additional_info.submission_client_version,
					duration: 180,
					heddohon_song_id: 's3a',
					heddohon_source: 'heddohon',
					heddohon_device: 'Firefox on Linux'
				}
			});
			assert.equal(listens[0].track_metadata.additional_info.media_player, undefined, 'an imported play was given a player');
			assert.equal(listens[0].track_metadata.additional_info.heddohon_source, 'music-server');

			const rows = async (query) => (await (await client.request(`/api/history/export?${query}`)).text()).trim().split('\r\n').slice(1);
			assert.deepEqual((await rows(`from=${middle}`)).map((line) => line.split(',').at(-1)), ['s4b']);
			assert.deepEqual((await rows(`to=${middle}`)).map((line) => line.split(',').at(-1)), ['s5a', 's3a']);

			for (const query of ['format=xml', 'from=soon', 'from=-1', 'from=10&to=5', 'to=99999999999999999']) {
				assert.equal((await client.request(`/api/history/export?${query}`)).status, 400, `${query} was taken`);
			}

			await asFreshAccount('bystander', async (other) => {
				assert.deepEqual(await (await other.request('/api/history/export?format=json')).json(), []);
			});
		});
	});

	test('a recap sums up a year or a month of it, against the one before, and an empty one says so', async () => {
		await asFreshAccount('recapper', async (client) => {
			const year = new Date().getUTCFullYear() - 1;
			subsonic.state.played.set('s5a', `${year}-03-15T12:00:00.000Z`);
			subsonic.state.played.set('s6b', `${year}-03-20T20:00:00.000Z`);
			subsonic.state.played.set('s7a', `${year - 1}-03-02T09:00:00.000Z`);
			try {
				assert.equal((await importHistory(client)).imported, 3);
			} finally {
				subsonic.state.played.clear();
			}
			const recap = async (query) => {
				const { response, html } = await client.page(`/stats/recap${query}`);
				assert.equal(response.status, 200, explain(`the recap ${query} failed`));
				return html;
			};
			const figure = (html, label) => new RegExp(`<span class="label[^"]*">${label}</span> <span class="number[^"]*">([^<]+)<`).exec(html)?.[1];

			const whole = await recap(`?year=${year}`);
			assert.match(whole, new RegExp(`<h1[^>]*>${year}</h1>`));
			assert.equal(figure(whole, 'Plays'), '2');
			assert.equal(figure(whole, 'Hours listened'), '0.1');
			assert.match(whole, /Artist 0005/);
			assert.match(whole, /Song 6b/);
			// One play the year before: twice as many now.
			assert.match(whole, new RegExp(`\\+100% on ${year - 1}`));
			// Both artists are heard for the first time that year; the earlier year's is not.
			const first = whole.split('First heard in')[1] ?? '';
			assert.match(first, /Artist 0005/);
			assert.doesNotMatch(first, /Artist 0007/);

			const march = await recap(`?year=${year}&month=3`);
			assert.match(march, /<h1[^>]*>[A-Za-z]+ \d{4}<\/h1>/);
			assert.equal(figure(march, 'Plays'), '2');
			assert.match(await recap(`?year=${year}&month=4`), /Nothing was played in/);

			// Anything else is the current year.
			for (const query of ['?year=soon', '?year=12', `?year=${year}&month=13`]) {
				assert.match(await recap(query), /<h1[^>]*>\d{4}/, query);
			}
		});
	});

	test('a recap and its story cover any span of days, and the story names the top artist and song', async () => {
		await asFreshAccount('storyteller', async (client) => {
			const year = new Date().getUTCFullYear() - 1;
			subsonic.state.played.set('s5a', `${year}-03-15T12:00:00.000Z`);
			subsonic.state.played.set('s6b', `${year}-03-20T20:00:00.000Z`);
			subsonic.state.played.set('s7a', `${year}-06-02T09:00:00.000Z`);
			try {
				assert.equal((await importHistory(client)).imported, 3);
			} finally {
				subsonic.state.played.clear();
			}
			const page = async (path) => {
				const { response, html } = await client.page(path);
				assert.equal(response.status, 200, explain(`${path} failed`));
				return html;
			};
			const figure = (html, label) => new RegExp(`<span class="label[^"]*">${label}</span> <span class="number[^"]*">([^<]+)<`).exec(html)?.[1];

			// March alone, as a span of days: two of the three plays.
			const march = await page(`/stats/recap?from=${year}-03-01&to=${year}-03-31`);
			assert.equal(figure(march, 'Plays'), '2');
			assert.match(march, /Song 6b/);
			assert.doesNotMatch(march, /Song 7a/);
			assert.match(march, new RegExp(`href="/stats/recap/story\\?from=${year}-03-01&amp;to=${year}-03-31"`), 'the story of the same span');

			const story = await page(`/stats/recap/story?from=${year}-03-01&to=${year}-03-31`);
			assert.match(story, /Your listening/);
			// The slides are drawn in the browser; the data they are drawn from is in the page.
			assert.match(story, /Artist 0005|Artist 0006/);
			assert.doesNotMatch(story, /Artist 0007/);

			// A span with nothing in it says so, and offers no story.
			const empty = await page(`/stats/recap?from=${year}-04-01&to=${year}-04-30`);
			assert.match(empty, /Nothing was played in/);
			assert.doesNotMatch(empty, /Play the story/);
		});
	});

	test('a recap names its bookends, back-to-back loop, deep album, repeats and longest session', async () => {
		await asFreshAccount('recapinsights', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			for (const id of ['s5a', 's5a', 's5a', 's5b']) await play(client, id);
			const { response, html } = await client.page('/stats/recap');
			assert.equal(response.status, 200, explain('the recap failed'));
			const highlight = (label) => new RegExp(`class="label[^"]*">${label}</span>\\s*<span class="value[^"]*">([^<]+)<`).exec(html)?.[1];
			assert.equal(highlight('Top artist share'), '100%');
			assert.equal(highlight('Longest session'), '12 min');
			assert.equal(highlight('Repeat plays'), '50%');
			assert.equal(highlight('In a row'), 'Song 5a');
			assert.equal(highlight('Album deep dive'), 'Album 5');
			assert.equal(highlight('Started with'), 'Song 5a');
			assert.equal(highlight('Ended with'), 'Song 5b');
			assert.match(html, /3 plays back to back/);
			assert.match(html, /2 songs/);
			assert.match(html, /1 song played once/);

			const story = await client.page('/stats/recap/story');
			assert.equal(story.response.status, 200, explain('the story failed'));
			assert.match(story.html, /Album 5/);
			assert.match(story.html, /Song 5a/);
		});
	});

	/** The album links on the home page's shelf titled `title`, in order. */
	const shelfAlbums = (html, title) => {
		const section = html.split(`>${title}<`)[1]?.split('</section>')[0] ?? '';
		return [...section.matchAll(/href="\/albums\/([^"]+)"/g)].map((m) => m[1]);
	};

	test('Rediscover offers an album played three times or more, and not in the last six months', async () => {
		await asFreshAccount('rediscover', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			subsonic.state.played.set('s1a', daysAgo(200));
			subsonic.state.played.set('s1b', daysAgo(200));
			subsonic.state.played.set('s2a', daysAgo(200));
			try {
				await importHistory(client);
				assert.doesNotMatch((await client.page('/')).html, />Rediscover</, 'two plays of an album count as often');

				// A second, older play of s1a makes three for Album 1.
				subsonic.state.played.set('s1a', daysAgo(250));
				assert.equal((await importHistory(client)).imported, 1);
				const { response, html } = await client.page('/');
				assert.equal(response.status, 200, explain('the home page failed'));
				assert.deepEqual(shelfAlbums(html, 'Rediscover'), ['al1']);

				await play(client, 's1b');
				assert.doesNotMatch((await client.page('/')).html, />Rediscover</, 'an album played today is still offered');
			} finally {
				subsonic.state.played.clear();
			}
		});
	});

	test('On this day names the albums played on the asked date in earlier years, in the asked time zone', async () => {
		await asFreshAccount('anniversary', async (client) => {
			const now = new Date();
			const utc = (years, days, hours = 12) =>
				new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate() + days, hours));
			const onThisDay = async (date, offset) => {
				const response = await client.request(`/api/on-this-day?date=${date.toISOString().slice(0, 10)}&offset=${offset}`);
				return response.ok ? (await response.json()).albums : response.status;
			};
			subsonic.state.played.set('s3a', utc(1, 0).toISOString());
			subsonic.state.played.set('s4a', utc(2, 0).toISOString());
			subsonic.state.played.set('s4b', utc(2, 0, 13).toISOString());
			subsonic.state.played.set('s5a', utc(1, -5).toISOString());
			subsonic.state.played.set('s6a', utc(0, -2).toISOString());
			try {
				assert.equal((await importHistory(client)).imported, 5);
				const today = await onThisDay(utc(0, 0), 0);
				assert.deepEqual(
					today.map((album) => [album.id, album.year, album.plays]),
					[
						['al3', now.getUTCFullYear() - 1, 1],
						['al4', now.getUTCFullYear() - 2, 2]
					]
				);
				assert.equal(today[0].name, 'Album 3');
				// Noon in UTC is two in the morning of the next day at UTC+14.
				assert.deepEqual(await onThisDay(utc(0, 0), 840), []);
				assert.deepEqual((await onThisDay(utc(0, 1), 840)).map((album) => album.id), ['al3', 'al4']);

				assert.doesNotMatch((await client.page('/')).html, />On this day</, 'the server drew the shelf in its own time zone');
				for (const query of ['date=2026-02-30&offset=0', 'date=2026-9-29&offset=0', 'date=9999-01-01&offset=0', `date=${utc(0, 0).toISOString().slice(0, 10)}&offset=900`, 'offset=0']) {
					assert.equal((await client.request(`/api/on-this-day?${query}`)).status, 400, query);
				}
			} finally {
				subsonic.state.played.clear();
			}
		});
	});
});

describe('Jellyfin favourites', () => {
	test('a heart reaches Jellyfin and shows on the album and favourites pages, and comes off again', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const pressed = (html, title) =>
			new RegExp(`${title}[\\s\\S]*?aria-pressed="(true|false)"[^>]*title="(?:Add to|Remove from) favourites`).exec(html)?.[1];
		try {
			assert.equal(pressed((await client.page('/albums/b2')).html, 'Track 1'), 'false');
			const starred = await client.json('/api/star', 'POST', { id: 't1', kind: 'song', starred: true });
			assert.equal(starred.status, 200, explain('the star was refused'));
			assert.ok(jellyfin.state.favourites.has('t1'), 'Jellyfin was not told');
			assert.equal(pressed((await client.page('/albums/b2')).html, 'Track 1'), 'true');
			assert.match((await client.page('/favourites')).html, /Track 1/);

			await client.json('/api/star', 'POST', { id: 'b2', kind: 'album', starred: true });
			assert.ok(jellyfin.state.favourites.has('b2'));

			await client.json('/api/star', 'POST', { id: 't1', kind: 'song', starred: false });
			assert.ok(!jellyfin.state.favourites.has('t1'));
			assert.doesNotMatch((await client.page('/favourites?tab=songs')).html, /Track 1/);
		} finally {
			jellyfin.state.favourites.clear();
		}
	});
});

describe('your listening', () => {
	const play = (client, songId) => client.json('/api/playback', 'POST', { songId, event: 'stop', position: 100, completed: true });
	/** The figure under a label in the row of figures. */
	const figure = (html, label) => new RegExp(`class="label[^"]*">${label}</span>\\s*<span class="number[^"]*">([^<]+)<`).exec(html)?.[1];
	/** The names of a ranked list, in order. */
	const ranked = (html, title) => {
		const section = html.split(`>${title}<`)[1]?.split('</ol>')[0] ?? '';
		return [...section.matchAll(/class="name[^"]*">(?:\s|<!--[^>]*-->)*(?:<a [^>]*>)?([^<]+)</g)].map((m) => m[1].trim());
	};

	test('sums up the plays of the period from the tracks as they were played', async () => {
		await asFreshAccount('summary', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			for (const id of ['s1a', 's1a', 's1a', 's1b', 's2a', 's2a']) await play(client, id);
			const { response, html } = await client.page('/stats');
			assert.equal(response.status, 200, explain('the stats page failed'));
			assert.equal(figure(html, 'Plays'), '6');
			// Six plays of 180 seconds.
			assert.equal(figure(html, 'Hours listened'), '0.3');
			assert.equal(figure(html, 'Artists'), '2');
			assert.equal(figure(html, 'Tracks'), '3');
			assert.deepEqual(ranked(html, 'Top artists'), ['Artist 0001', 'Artist 0002']);
			assert.deepEqual(ranked(html, 'Top tracks').slice(0, 2), ['Song 1a', 'Song 2a']);
			assert.match(html, /4 plays/);
			assert.match(html, /href="\/albums\/al1"/);
			// Both artists were first played in the period.
			assert.match(html.split('New to you')[1] ?? '', /Artist 0001[\s\S]*Artist 0002/);
		});
	});

	test('each figure is set against the span before the period, where something was kept in it', async () => {
		await asFreshAccount('compared', async (client) => {
			await client.json('/api/settings', 'PATCH', { reportPlayback: false });
			const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
			// Two plays in the 30 days before the last 30, by two artists.
			subsonic.state.played.set('s3a', daysAgo(40));
			subsonic.state.played.set('s4a', daysAgo(45));
			try {
				// Nothing kept before: no figure is compared.
				for (const id of ['s1a', 's1a', 's2a', 's2b']) await play(client, id);
				assert.doesNotMatch((await client.page('/stats')).html, /the 30 days before/);

				const imported = await client.request('/settings?/importHistory', {
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
					body: ''
				});
				assert.equal((await imported.json()).type, 'success', explain('the import failed'));

				const { html } = await client.page('/stats');
				const compared = (label) => new RegExp(`class="label[^"]*">${label}</span>[\\s\\S]*?class="[^"]*change[^"]*">([^<]+)<`).exec(html)?.[1];
				// Four plays against two, three tracks against two, two artists against two.
				assert.equal(figure(html, 'Plays'), '4');
				assert.equal(compared('Plays'), '+100% on the 30 days before');
				assert.equal(compared('Tracks'), '+50% on the 30 days before');
				assert.equal(compared('Artists'), 'The same as the 30 days before');
				// Everything kept has nothing before it.
				const all = (await client.page('/stats?period=all')).html;
				assert.equal(figure(all, 'Plays'), '6');
				assert.doesNotMatch(all, /class="[^"]*change[^"]*">[^<]*(before|last year)/);
			} finally {
				subsonic.state.played.clear();
			}
		});
	});

	test('another account sees none of it, and an unknown period is the last 30 days', async () => {
		await asFreshAccount('elsewhere', async (client) => {
			const { html } = await client.page('/stats?period=decade');
			assert.match(html, /Nothing played since/);
			// The period chosen is the segment's checked radio.
			assert.match(html, /aria-label="Period"[^>]*>(?:(?!<\/button>)[\s\S])*?aria-checked="true"[^>]*>(?:(?!<\/button>)[\s\S])*?Last 30 days/);
		});
	});

	test('the history is kept for good unless 90 days or a year is chosen, and nothing else', async () => {
		await asFreshAccount('keeper', async (client) => {
			assert.equal((await (await client.json('/api/settings', 'PATCH', {})).json()).historyDays, 0, 'kept for good by default');
			assert.doesNotMatch((await client.page('/history')).html, /in the last/);
			assert.equal((await (await client.json('/api/settings', 'PATCH', { historyDays: 365 })).json()).historyDays, 365);
			assert.equal((await (await client.json('/api/settings', 'PATCH', { historyDays: 100 })).json()).historyDays, 365);
			assert.equal((await (await client.json('/api/settings', 'PATCH', { historyDays: '90' })).json()).historyDays, 365);
			assert.match((await client.page('/history')).html, /in the last year/);
			assert.equal((await (await client.json('/api/settings', 'PATCH', { historyDays: 0 })).json()).historyDays, 0);
		});
	});

	test('Jellyfin plays are summed up too', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		await client.request('/settings?/clearHistory', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: ''
		});
		await play(client, 't3');
		const { html } = await client.page('/stats?period=all');
		assert.equal(figure(html, 'Plays'), '1');
		assert.deepEqual(ranked(html, 'Top tracks'), ['Track 3']);
	});
});

describe('the offline page', () => {
	test('the worker, the page and its script are served without a session', async () => {
		const anonymous = new Client(app.url);
		const worker = await anonymous.request('/service-worker.js');
		assert.equal(worker.status, 200);
		assert.match(worker.headers.get('content-type') ?? '', /javascript/);
		const body = await worker.text();
		assert.match(body, /offline\.html/);
		assert.ok(!/\/api\//.test(body.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'the worker names an API path');

		const page = await anonymous.request('/offline.html');
		assert.equal(page.status, 200);
		assert.match(await page.text(), /cannot reach its server/);
		assert.equal((await anonymous.request('/offline.js')).status, 200);
	});

	test('the page policy admits a worker from this origin', async () => {
		const page = await new Client(app.url).request('/login');
		assert.match(page.headers.get('content-security-policy') ?? '', /worker-src 'self'/);
	});
});

describe('album downloads', () => {
	const ZIP_BYTES = 22;

	test('an album is sent as the music server\'s ZIP, as an attachment named after it, and nothing else', async () => {
		const response = await user.request('/api/download/album/al12');
		assert.equal(response.status, 200, explain('album download failed'));
		assert.equal(response.headers.get('content-type'), 'application/zip');
		assert.equal(
			response.headers.get('content-disposition'),
			`attachment; filename="Artist 0012 - Album 12.zip"; filename*=UTF-8''Artist%200012%20-%20Album%2012.zip`
		);
		assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
		assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
		assert.equal(response.headers.get('cache-control'), 'private, no-store');
		assert.equal(response.headers.get('accept-ranges'), null);
		const body = Buffer.from(await response.arrayBuffer());
		assert.equal(body.length, ZIP_BYTES);
		assert.equal(body.subarray(0, 4).toString('latin1'), 'PK\x05\x06');
	});

	test('downloads switched off on the music server are a 403, and its error is not sent as a file', async () => {
		subsonic.state.downloads = false;
		try {
			const response = await user.request('/api/download/album/al13');
			assert.equal(response.status, 403);
			assert.equal(response.headers.get('content-disposition'), null);
			assert.match(await response.text(), /switched off on the music server/);
		} finally {
			subsonic.state.downloads = true;
		}
	});

	test('an album the account cannot read is a 404, asked of nothing but the album', async () => {
		subsonic.state.downloadsAsked.length = 0;
		assert.equal((await user.request('/api/download/album/al9999')).status, 404);
		assert.deepEqual(subsonic.state.downloadsAsked, []);
	});

	test('an account downloads one album at a time', async () => {
		subsonic.state.holdDownloads = true;
		try {
			const first = await user.request('/api/download/album/al14');
			assert.equal(first.status, 200);
			const second = await user.request('/api/download/album/al15');
			assert.equal(second.status, 429);
			subsonic.state.heldDownloads.splice(0).forEach((held) => held.end());
			assert.equal(Buffer.from(await first.arrayBuffer()).length, ZIP_BYTES);
		} finally {
			subsonic.state.holdDownloads = false;
			subsonic.state.heldDownloads.splice(0).forEach((held) => held.end());
		}
		assert.equal((await user.request('/api/download/album/al15')).status, 200, 'the first download, ended, still held the account');
	});

	test('a cancelled download frees the account', async () => {
		subsonic.state.holdDownloads = true;
		try {
			const controller = new AbortController();
			const cookie = [...user.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
			const first = await fetch(`${app.url}/api/download/album/al16`, { headers: { cookie }, signal: controller.signal });
			assert.equal(first.status, 200);
			controller.abort();
			await first.body?.cancel().catch(() => undefined);
			let status = 429;
			for (let i = 0; i < 50 && status === 429; i++) {
				await new Promise((done) => setTimeout(done, 20));
				subsonic.state.holdDownloads = false;
				status = (await user.request('/api/download/album/al17')).status;
			}
			assert.equal(status, 200, 'a cancelled download held the account');
		} finally {
			subsonic.state.holdDownloads = false;
			subsonic.state.heldDownloads.splice(0).forEach((held) => held.end());
		}
	});

	/** Opens a stored (uncompressed) ZIP, checking each local header and data descriptor. */
	function unzipStored(bytes) {
		const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
		assert.ok(end >= 0, 'the archive has no end record');
		const count = bytes.readUInt16LE(end + 10);
		let at = bytes.readUInt32LE(end + 16);
		const files = new Map();
		for (let i = 0; i < count; i++) {
			assert.equal(bytes.readUInt32LE(at), 0x02014b50, 'not a directory entry');
			const flags = bytes.readUInt16LE(at + 8);
			const method = bytes.readUInt16LE(at + 10);
			const crc = bytes.readUInt32LE(at + 16);
			const packed = bytes.readUInt32LE(at + 20);
			const size = bytes.readUInt32LE(at + 24);
			const nameLength = bytes.readUInt16LE(at + 28);
			const local = bytes.readUInt32LE(at + 42);
			const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
			assert.equal(bytes.readUInt32LE(local), 0x04034b50, 'not a file header');
			assert.equal(bytes.readUInt16LE(local + 6), flags);
			assert.equal(bytes.readUInt16LE(local + 8), method);
			assert.equal(method, 0, `${name} is compressed`);
			assert.equal(flags & 0x0008, 0x0008, `${name} has no data descriptor flag`);
			assert.equal(packed, size, `${name} is not stored`);
			const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
			const data = bytes.subarray(start, start + size);
			assert.equal(crc32(data), crc, `${name} does not match its checksum`);
			const descriptor = start + size;
			assert.equal(bytes.readUInt32LE(descriptor), 0x08074b50, `${name} has no data descriptor`);
			assert.equal(bytes.readUInt32LE(descriptor + 4), crc);
			assert.equal(bytes.readUInt32LE(descriptor + 8), size);
			assert.equal(bytes.readUInt32LE(descriptor + 12), size);
			files.set(name, data);
			at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
		}
		return files;
	}

	test('Jellyfin makes an album ZIP from its original streams, as an attachment named after it', async () => {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
		jellyfin.state.onStream = (path, _req, res) => {
			const id = /^\/Audio\/([^/]+)\/stream$/.exec(path)?.[1];
			if (!id) return false;
			res.setHeader('content-type', 'audio/flac');
			res.end(Buffer.from(`original:${id}`));
			return true;
		};
		try {
			const response = await client.request('/api/download/album/b1');
			assert.equal(response.status, 200, explain('Jellyfin album download failed'));
			assert.equal(response.headers.get('content-type'), 'application/zip');
			assert.equal(
				response.headers.get('content-disposition'),
				`attachment; filename="Artist A - First.zip"; filename*=UTF-8''Artist%20A%20-%20First.zip`
			);
			assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
			assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
			assert.equal(response.headers.get('cache-control'), 'private, no-store');
			assert.equal(response.headers.get('accept-ranges'), null);
			const files = unzipStored(Buffer.from(await response.arrayBuffer()));
			assert.deepEqual([...files.keys()], [
				'Artist A - First/Jellyfin Track 1.flac',
				'Artist A - First/Jellyfin Track 2.flac',
				'Artist A - First/Jellyfin Track 3.flac'
			]);
			for (const [name, data] of files) {
				const id = /Track (\d+)\.flac$/.exec(name)?.[1];
				assert.equal(data.toString('utf8'), `original:jt${id}`, `${name} holds another track's bytes`);
			}
			const head = await client.request('/api/download/album/b1', { method: 'HEAD' });
			assert.equal(head.status, 200);
			assert.equal(head.headers.get('content-type'), 'application/zip');
		} finally {
			jellyfin.state.onStream = null;
		}
	});

	test('Jellyfin refuses an album ZIP when the account may not download, and for an album it does not have', async () => {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
		jellyfin.state.downloads = false;
		try {
			const response = await client.request('/api/download/album/b1');
			assert.equal(response.status, 403);
			assert.equal(response.headers.get('content-disposition'), null);
			assert.match(await response.text(), /switched off on the music server/);
		} finally {
			jellyfin.state.downloads = true;
		}
		assert.equal((await client.request('/api/download/album/b9999')).status, 404);
	});
});

describe('karaoke', () => {
	test('is not found while the server has it off, and asks nothing of the music server', async () => {
		const listener = new Client(app.url);
		assert.equal((await listener.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		const before = subsonic.state.seen.length;
		assert.equal((await listener.request('/api/karaoke/s1')).status, 404);
		assert.equal((await listener.request('/api/karaoke/s1', { method: 'HEAD' })).status, 404);
		assert.equal(subsonic.state.seen.length, before);
	});
});

describe('release years', () => {
	test('an album shows the year it first came out, not its edition\'s', async () => {
		const { response, html } = await user.page('/albums/al29');
		assert.equal(response.status, 200, explain('album page failed'));
		// The year in the album's own line. Searched over the whole document, the
		// edition's year was found in the build's version stamp instead, whose
		// digits change with every build (it failed on 2026-12-13).
		const meta = /<p class="meta[^"]*">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '';
		assert.match(meta, /1979/, explain('the album\'s year is missing'));
		assert.doesNotMatch(meta, /2009/, 'the edition year is still shown');
	});

	test('an original date without a year leaves the edition\'s year', async () => {
		const { html } = await user.page('/albums/al28');
		// The same line as above, so the stamp cannot make it pass either.
		assert.match(/<p class="meta[^"]*">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '', /2008/);
	});

	// #386: the version is on a line of its own under the title, not in it.
	test('an album\'s version is shown under its title', async () => {
		subsonic.state.albumShapes.set('al27', { version: 'Deluxe Edition' });
		try {
			const { html } = await user.page('/albums/al27');
			assert.match(html, /<h1[^>]*>Album 27<\/h1>/, explain('the title carries more than the name'));
			assert.match(html, /<p class="version[^"]*">Deluxe Edition<\/p>/);
			assert.match(html, /<title>Album 27 \(Deluxe Edition\) · Heddohon<\/title>/);
		} finally {
			subsonic.state.albumShapes.clear();
		}
	});
});

describe('the phone\'s library and search tabs', () => {
	test('the library page links to each part of the library and to settings', async () => {
		const { response, html } = await user.page('/library');
		assert.equal(response.status, 200, explain('library page failed'));
		for (const href of ['/albums', '/artists', '/playlists', '/genres', '/folders', '/settings']) {
			assert.match(html, new RegExp(`href="${href}"`), href);
		}
		assert.match(html, /Recently added/);
	});

	test('search before a query offers the largest genres, from the held listing', async () => {
		subsonic.calls.reset();
		const first = await user.page('/search');
		assert.equal(first.response.status, 200, explain('search page failed'));
		// Streamed into the page after the field, as the favourites on home are.
		assert.match(first.html, /Rock/);
		assert.match(first.html, /Electronic/);
		await user.page('/search');
		// At most once: an earlier test may already have filled the listing.
		assert.ok(subsonic.calls.get('getGenres') <= 1, 'the genres were fetched twice inside 30s');
	});
});

describe('playing things', () => {
	test('playing an artist asks only for its albums', async () => {
		subsonic.calls.reset();
		const response = await user.json('/api/tracks', 'POST', { source: 'artist', id: 'ar0' });
		assert.equal(response.status, 200);
		const { songs } = await response.json();
		assert.deepEqual(
			songs.map((song) => song.id),
			['s0a', 's0b', 's0a', 's0b']
		);
		assert.equal(subsonic.calls.get('getArtist'), 1);
		assert.equal(subsonic.calls.get('getAlbum'), 2);
		assert.equal(subsonic.calls.get('getArtistInfo2'), 0);
		assert.equal(subsonic.calls.get('getTopSongs'), 0);
	});

	test('playing an artist in two parts: the first album, then the rest', async () => {
		// A fresh account: the test above read these albums, and they are held
		// for a minute (`details.ts`).
		await asFreshAccount('fourth', async (client) => {
			const first = await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar0', part: 'first' });
			assert.equal(first.status, 200);
			const head = await first.json();
			assert.deepEqual(head.songs.map((song) => song.id), ['s0a', 's0b']);
			assert.equal(head.more, true);
			assert.equal(subsonic.calls.get('getAlbum'), 1, 'one album looked up before playing');

			const rest = await (await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar0', part: 'rest' })).json();
			assert.deepEqual(rest.songs.map((song) => song.id), ['s0a', 's0b']);
			assert.equal(rest.more, undefined);
			assert.equal(subsonic.calls.get('getAlbum'), 2);

			const single = await (await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar1', part: 'first' })).json();
			assert.equal(single.more, false, 'an artist with one album has no rest');
		});
	});

	test('a saved queue restores when one of its tracks was deleted', async () => {
		subsonic.state.missing.add('s2a');
		const response = await user.json('/api/songs', 'POST', { ids: ['s1a', 's2a', 's3a'] });
		assert.equal(response.status, 200, 'one missing track must not fail the lookup');
		const { songs } = await response.json();
		assert.deepEqual(
			songs.map((song) => song.id),
			['s1a', 's3a']
		);
		subsonic.state.missing.clear();
	});

	test('a saved queue on Navidrome is read in one request, in the order it was saved', async () => {
		subsonic.calls.reset();
		// The current track first, then the rest, as the page asks for a
		// restored queue. One batch covers the whole of it, and the queue keeps
		// the order it was saved in, not the server's: the mock answers a batch
		// in the reverse of what was asked for.
		const ids = ['s3b', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b', 's3a', 's4b', 's1a', 's5b'];
		const response = await user.json('/api/songs', 'POST', { ids });
		assert.equal(response.status, 200);
		const { songs } = await response.json();
		assert.deepEqual(
			songs.map((song) => song.id),
			ids
		);
		assert.equal(subsonic.calls.get('/api/song'), 1, 'the queue was read in one call');
		assert.equal(subsonic.calls.get('getSong'), 0, 'a track was looked up on its own');
		// What the row and the queue need, from the names Navidrome uses.
		assert.equal(songs[0].title, 'Song 3b');
		assert.equal(songs[0].track, 2);
		assert.equal(songs[0].coverArt, 'mf-s3b');
		assert.equal(songs[0].year, 2003);
		assert.equal(songs[0].quality.format, 'flac');
	});

	test('a restored queue keeps the cover of a track that has only the album art', async () => {
		// `hasCoverArt` speaks for the file alone. A library whose covers are a
		// `cover.jpg` beside the tracks answers false for every one of them, and
		// the queue showed no cover at all where a fresh load showed the album's.
		subsonic.state.folderArt.add('s1a');
		subsonic.calls.reset();
		try {
			const ids = ['s1a', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b'];
			const { songs } = await (await user.json('/api/songs', 'POST', { ids })).json();
			assert.deepEqual(
				songs.map((song) => song.id),
				ids
			);
			const [albumCovered, ownArt] = songs;
			assert.equal(albumCovered.albumId, 'al1');
			assert.equal(albumCovered.coverArt, 'al-al1', 'the album cover, which Subsonic builds from the album id');
			assert.equal(ownArt.coverArt, 'mf-s0a', 'a file with its own art keeps its own cover');
		} finally {
			subsonic.state.folderArt.delete('s1a');
		}
	});

	test('a restored queue names a cover with its image hash, as Navidrome does, so new art is a new id', async () => {
		// Navidrome's Subsonic answer sends `mf-<id>_<imageHash>`. Without the
		// hash the same cover was cached under two ids, and the bare one never
		// saw new art (#272).
		const ids = ['s0a', 's1a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b'];
		subsonic.state.imageHashes.set('s0a', '0123456789abcdef');
		try {
			const restore = async () => (await (await user.json('/api/songs', 'POST', { ids })).json()).songs[0];
			const first = await restore();
			assert.equal(first.coverArt, 'mf-s0a_0123456789abcdef');
			subsonic.state.imageHashes.set('s0a', 'fedcba9876543210');
			assert.equal((await restore()).coverArt, 'mf-s0a_fedcba9876543210', 'new art kept the old id');
			// The music server still answers the id with its hash.
			assert.equal((await user.request(`/api/cover/${first.coverArt}?size=64`)).status, 200);
		} finally {
			subsonic.state.imageHashes.delete('s0a');
		}
	});

	test('a restored queue dates a remaster by the file, as the per-id path does', async () => {
		// `originalYear` is the record's first release. Subsonic sends the
		// file's own `year`, so a reissue must not come back dated by its first
		// release in a restored queue and by the edition everywhere else.
		subsonic.state.reissues.add('s1a');
		try {
			const ids = ['s1a', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b'];
			const { songs } = await (await user.json('/api/songs', 'POST', { ids })).json();
			assert.equal(songs[0].year, 2001, 'the edition, not the 1973 first release');
		} finally {
			subsonic.state.reissues.delete('s1a');
		}
	});

	test('a queue longer than one batch is read in chunks and keeps its order', async () => {
		const ids = Array.from({ length: 120 }, (_, i) => `s${i}a`);
		subsonic.calls.reset();
		const { songs } = await (await user.json('/api/songs', 'POST', { ids })).json();
		assert.equal(songs.length, ids.length);
		assert.deepEqual(
			songs.map((song) => song.id),
			ids
		);
		assert.equal(subsonic.calls.get('/api/song'), 2, '100 ids a call');
	});

	test('a queue still restores one track at a time when Navidrome limits its sign-in', async () => {
		// A refused token asks for a new sign-in, and Navidrome limits those per
		// address. Thrown out of the batch, it answered 502 and the page dropped
		// the whole queue; the per-id calls need no session.
		const nd = subsonic.state.navidrome;
		const acceptFrom = nd.acceptFrom;
		subsonic.state.loginLimited = true;
		nd.acceptFrom = nd.issued + 1;
		subsonic.calls.reset();
		try {
			const ids = ['s3b', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b'];
			const response = await user.json('/api/songs', 'POST', { ids });
			assert.equal(response.status, 200, 'the queue restores');
			const { songs } = await response.json();
			assert.deepEqual(
				songs.map((song) => song.id),
				ids
			);
			assert.equal(subsonic.calls.get('getSong'), ids.length, 'one call per track');
		} finally {
			subsonic.state.loginLimited = false;
			nd.acceptFrom = acceptFrom;
		}
	});

	test('a lookup after a sign-in the music server failed to answer gets a session again', async () => {
		// The lookup above left no session behind: its sign-in was limited, and
		// a sign-in that fails is not kept. A 503 from a Navidrome that is
		// starting is not kept either: held, every later call for half an hour
		// had no session and made no request.
		const ids = ['s3b', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b'];
		subsonic.state.loginFailing = true;
		try {
			const fallback = await user.json('/api/songs', 'POST', { ids });
			assert.equal(fallback.status, 200, 'the queue falls back to the per-id calls');
		} finally {
			subsonic.state.loginFailing = false;
		}
		subsonic.calls.reset();
		const again = await user.json('/api/songs', 'POST', { ids });
		assert.equal(again.status, 200);
		assert.equal(subsonic.calls.get('/api/song'), 1, 'the batch is asked for again');
	});

	test('a server that is not Navidrome is asked to sign in once, not before every call', async () => {
		// An account of its own, so no token from the tests above is held for it.
		subsonic.state.others.set('gonicuser', 'gonicpass');
		const active = subsonic.state.navidrome;
		subsonic.state.navidrome = null;
		try {
			const client = new Client(app.url);
			assert.equal((await client.signIn({ username: 'gonicuser', password: 'gonicpass', backend: 'subsonic' })).status, 303);
			subsonic.calls.reset();
			const ids = ['s3b', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b'];
			for (let i = 0; i < 3; i++) {
				assert.equal((await client.json('/api/songs', 'POST', { ids })).status, 200);
			}
			// Each sign-in carries the password, so one per restored queue sent it
			// three times here (#271).
			assert.equal(subsonic.calls.get('/auth/login'), 1, `${subsonic.calls.get('/auth/login')} sign-ins for 3 lookups`);
		} finally {
			subsonic.state.navidrome = active;
			subsonic.state.others.delete('gonicuser');
		}
	});

	test('a server that is not Navidrome is read one track at a time', async () => {
		const active = subsonic.state.navidrome;
		subsonic.state.navidrome = null;
		subsonic.calls.reset();
		try {
			const ids = ['s3b', 's0a', 's2b', 's4a', 's1b', 's5a', 's2a', 's0b', 's3a', 's4b', 's1a', 's5b'];
			const { songs } = await (await user.json('/api/songs', 'POST', { ids })).json();
			assert.deepEqual(
				songs.map((song) => song.id),
				ids
			);
			assert.equal(subsonic.calls.get('getSong'), ids.length, 'one call per track');
		} finally {
			subsonic.state.navidrome = active;
		}
	});

	test('a ranged stream request is answered 206 with the range', async () => {
		const response = await user.request('/api/stream/s1a?mode=raw', { headers: { range: 'bytes=0-99' } });
		assert.equal(response.status, 206);
		assert.equal(response.headers.get('content-range'), 'bytes 0-99/1000');
		assert.equal(response.headers.get('content-type'), 'audio/flac');
		assert.equal((await response.arrayBuffer()).byteLength, 100);
	});

	test('offline audio is the original file, or the validated transcode quality that download chose', async () => {
		const original = await user.request('/api/offline/s1a');
		assert.equal(original.status, 200);
		assert.equal(original.headers.get('content-type'), 'audio/flac');
		assert.equal((await original.arrayBuffer()).byteLength, 1000);

		for (const query of ['?codec=ogg&bitrate=128', '?codec=mp3&bitrate=64', '?codec=mp3', '?bitrate=128']) {
			assert.equal((await user.request(`/api/offline/s1a${query}`)).status, 400, query);
		}

		const previousAudio = subsonic.state.audio;
		const previousStream = subsonic.state.onStream;
		let asked = null;
		subsonic.state.audio = { type: 'audio/mpeg', body: Buffer.alloc(320, 3) };
		subsonic.state.onStream = (_id, request) => {
			asked = new URL(request.url, 'http://x').searchParams;
			return false;
		};
		try {
			const transcoded = await user.request('/api/offline/s1a?codec=mp3&bitrate=128');
			assert.equal(transcoded.status, 200);
			assert.equal(transcoded.headers.get('content-type'), 'audio/mpeg');
			assert.equal((await transcoded.arrayBuffer()).byteLength, 320);
			assert.equal(asked?.get('format'), 'mp3');
			assert.equal(asked?.get('maxBitRate'), '128');
			assert.equal(asked?.get('estimateContentLength'), 'false');
		} finally {
			subsonic.state.audio = previousAudio;
			subsonic.state.onStream = previousStream;
		}
	});

	/*
	 * Navidrome ignores `Range` while a transcode is running and sends the song
	 * from byte 0. Relayed with range support claimed, iOS Safari played the
	 * start of the song as the continuation, and a dropped stream could not
	 * resume.
	 */
	describe('a transcode', () => {
		const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

		before(async () => {
			await user.json('/api/settings', 'PATCH', { transcode: true });
			subsonic.state.audio = { type: 'audio/mpeg', body };
			subsonic.state.ignoreRange = true;
		});

		after(async () => {
			subsonic.state.ignoreRange = false;
			subsonic.state.audio = null;
			await user.json('/api/settings', 'PATCH', { transcode: false });
		});

		test('is streamed as it arrives on the first request: no length, no ranges, not kept', async () => {
			subsonic.calls.reset();
			// Still arriving when the answer starts, as a transcode is. SvelteKit 3
			// measures a body that has all arrived within one tick, and sends that
			// length, which is then true.
			subsonic.state.streamSlowMs = 50;
			const response = await user.request('/api/stream/s2a?mode=mp3-192', { headers: { range: 'bytes=0-' } }).finally(() => {
				subsonic.state.streamSlowMs = 0;
			});
			assert.equal(response.status, 200);
			assert.equal(response.headers.get('accept-ranges'), null);
			assert.equal(response.headers.get('content-length'), null);
			assert.equal(response.headers.get('cache-control'), 'private, no-store');
			assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
		});

		test('is answered in exact ranges once whole, from one read of the music server', async () => {
			const range = await user.request('/api/stream/s2a?mode=mp3-192', { headers: { range: 'bytes=500-599' } });
			assert.equal(range.status, 206);
			assert.equal(range.headers.get('content-range'), 'bytes 500-599/1000');
			assert.equal(range.headers.get('accept-ranges'), 'bytes');
			assert.deepEqual(Buffer.from(await range.arrayBuffer()), body.subarray(500, 600));

			const open = await user.request('/api/stream/s2a?mode=mp3-192', { headers: { range: 'bytes=900-' } });
			assert.equal(open.headers.get('content-range'), 'bytes 900-999/1000');
			assert.deepEqual(Buffer.from(await open.arrayBuffer()), body.subarray(900));

			const whole = await user.request('/api/stream/s2a?mode=mp3-192');
			assert.equal(whole.status, 200);
			assert.equal(whole.headers.get('content-length'), '1000');
			assert.equal(whole.headers.get('accept-ranges'), 'bytes');
			await whole.arrayBuffer();

			assert.equal(subsonic.calls.get('stream'), 1, 'every request after the first was answered from the one read');
		});

		/*
		 * A read outlives its request, so a loop of HEAD requests started a
		 * transcode upstream and a copy here each time (review of 2026-09-25).
		 * Past 2 reads in progress for an account, a request is relayed as it
		 * comes.
		 */
		test('an account has at most 2 reads in progress; past that it is relayed', async () => {
			subsonic.state.streamSlowMs = 1500;
			try {
				await user.request('/api/stream/s6a?mode=mp3-192', { method: 'HEAD' });
				await user.request('/api/stream/s7a?mode=mp3-192', { method: 'HEAD' });
				const third = await user.request('/api/stream/s8a?mode=mp3-192');
				assert.equal(third.headers.get('cache-control'), 'private, max-age=3600', 'the third read was held, not relayed');
				await third.arrayBuffer();
			} finally {
				subsonic.state.streamSlowMs = 0;
			}
			await new Promise((resolve) => setTimeout(resolve, 1700));
			const later = await user.request('/api/stream/s8a?mode=mp3-192', { method: 'HEAD' });
			assert.equal(later.headers.get('cache-control'), 'private, no-store', 'once the reads finished, a new one is held');
		});

		test('what is held for an account goes with its sessions', async () => {
			// s2a is held whole from the tests above.
			const held = await user.request('/api/stream/s2a?mode=mp3-192', { headers: { range: 'bytes=0-1' } });
			assert.equal(held.status, 206);
			await held.arrayBuffer();

			// The music server stops accepting the credential: every session ends.
			subsonic.state.password = 'changed-upstream';
			try {
				assert.equal((await user.page('/albums')).response.status, 401);
			} finally {
				subsonic.state.password = 'testpass';
			}
			const signIn = await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal(signIn.status, 303);

			const after = await user.request('/api/stream/s2a?mode=mp3-192', { headers: { range: 'bytes=0-' } });
			assert.equal(after.status, 200, 'the transcode held before the sessions ended was served after');
			await after.arrayBuffer();
		});

		test('a HEAD starts the read, so the next track has ranges from its first request', async () => {
			const head = await user.request('/api/stream/s4a?mode=mp3-192', { method: 'HEAD' });
			assert.equal(head.status, 200);
			await new Promise((resolve) => setTimeout(resolve, 150));
			const first = await user.request('/api/stream/s4a?mode=mp3-192', { headers: { range: 'bytes=0-1' } });
			assert.equal(first.status, 206);
			assert.equal(first.headers.get('content-range'), 'bytes 0-1/1000');
			assert.equal(first.headers.get('accept-ranges'), 'bytes');
			await first.arrayBuffer();
		});

		/*
		 * The player opening a track at a position (a restored queue, a dropped
		 * stream) cannot take it up in a stream without ranges: Firefox and
		 * WebKit played from the start. Its address says so, and the answer
		 * waits for the read.
		 */
		test('asked for whole, is answered once the read is done, in ranges', async () => {
			subsonic.state.streamSlowMs = 400;
			try {
				const started = Date.now();
				const response = await user.request('/api/stream/s9a?mode=mp3-192&whole=1', { headers: { range: 'bytes=0-' } });
				assert.ok(Date.now() - started >= 350, 'answered before the read was done');
				assert.equal(response.status, 206);
				assert.equal(response.headers.get('content-range'), 'bytes 0-999/1000');
				assert.equal(response.headers.get('accept-ranges'), 'bytes');
				assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
			} finally {
				subsonic.state.streamSlowMs = 0;
			}
		});

		/*
		 * Apple's player opens a track with `bytes=0-1` and takes its length
		 * from the answer. Answered with a 200 without a length, an iPad played
		 * the transcode as a live broadcast: it glitched and went silent, and the
		 * volume slider did not move the level (2026-10-07).
		 */
		test('asked for a range with an end, is answered once the read is done, in ranges', async () => {
			subsonic.state.streamSlowMs = 400;
			try {
				const started = Date.now();
				const response = await user.request('/api/stream/s11a?mode=mp3-192', { headers: { range: 'bytes=0-1' } });
				assert.ok(Date.now() - started >= 350, 'answered before the read was done');
				assert.equal(response.status, 206);
				assert.equal(response.headers.get('content-range'), 'bytes 0-1/1000');
				assert.equal(response.headers.get('content-length'), '2');
				assert.equal(response.headers.get('accept-ranges'), 'bytes');
				assert.deepEqual(Buffer.from(await response.arrayBuffer()), body.subarray(0, 2));
			} finally {
				subsonic.state.streamSlowMs = 0;
			}
		});

		/*
		 * Asked for an estimated length, Navidrome 0.64.2 declares one and
		 * closes the connection when the transcode comes to another size. The
		 * read then ended in an error and what had arrived was dropped.
		 */
		test('is read to its end from a music server whose estimated length is off', async () => {
			subsonic.state.estimateOff = true;
			try {
				const first = await user.request('/api/stream/s10a?mode=mp3-192');
				assert.deepEqual(Buffer.from(await first.arrayBuffer()), body);
				const again = await user.request('/api/stream/s10a?mode=mp3-192', { headers: { range: 'bytes=0-1' } });
				assert.equal(again.status, 206, 'the read was not kept');
				assert.equal(again.headers.get('content-range'), 'bytes 0-1/1000');
				await again.arrayBuffer();
			} finally {
				subsonic.state.estimateOff = false;
			}
		});
	});

	/*
	 * ffmpeg gives each Ogg stream it writes a random serial number, in every
	 * page under a checksum. Two reads of one Opus transcode from Jellyfin
	 * differed in those bytes alone, and a browser sent the rest of a track
	 * from a second read ended the track at that byte.
	 */
	describe('an Ogg transcode', () => {
		/** Ogg's checksum, a bit at a time: polynomial 0x04c11db7, initial value 0. */
		const crc = (bytes) => {
			let r = 0;
			for (const byte of bytes) {
				r ^= byte << 24;
				for (let bit = 0; bit < 8; bit++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
			}
			return r >>> 0;
		};
		/** One page as ffmpeg writes it: the stream's serial, and a checksum over the page. */
		const page = (serial, sequence, packet) => {
			const segments = [];
			for (let left = packet.length; left >= 0; left -= 255) segments.push(Math.min(left, 255));
			const header = Buffer.alloc(27 + segments.length);
			header.write('OggS', 0, 'latin1');
			header[5] = sequence === 0 ? 2 : 0;
			header.writeBigUInt64LE(BigInt(sequence * 960), 6);
			header.writeUInt32LE(serial, 14);
			header.writeUInt32LE(sequence, 18);
			header[26] = segments.length;
			Buffer.from(segments).copy(header, 27);
			const whole = Buffer.concat([header, packet]);
			whole.writeUInt32LE(crc(whole), 22);
			return whole;
		};
		const packets = [Buffer.alloc(19, 1), Buffer.alloc(600, 2), Buffer.alloc(255, 3), Buffer.alloc(4000, 4)];
		const stream = (serial) => Buffer.concat(packets.map((packet, i) => page(serial, i, packet)));
		const pagesOf = (bytes) => {
			const pages = [];
			for (let at = 0; at < bytes.length; ) {
				const segments = bytes[at + 26];
				let length = 27 + segments;
				for (let i = 0; i < segments; i++) length += bytes[at + 27 + i];
				pages.push(bytes.subarray(at, at + length));
				at += length;
			}
			return pages;
		};

		before(async () => {
			await user.json('/api/settings', 'PATCH', { transcode: true, transcodeCodec: 'opus', transcodeBitrateKbps: 128 });
			subsonic.state.ignoreRange = true;
		});

		after(async () => {
			subsonic.state.ignoreRange = false;
			subsonic.state.audio = null;
			await user.json('/api/settings', 'PATCH', { transcode: false, transcodeCodec: 'mp3', transcodeBitrateKbps: 192 });
		});

		test('is the same bytes from every read, whatever serial the music server gave it', async () => {
			let serial = 0x1000;
			const sent = [];
			subsonic.state.audio = {
				type: 'audio/ogg',
				body: () => {
					sent.push(stream((serial += 0x01010101)));
					return sent.at(-1);
				}
			};
			const first = Buffer.from(await (await user.request('/api/stream/s12a?mode=opus-128')).arrayBuffer());
			// Another bitrate is another copy here, so another read of the music server.
			await user.json('/api/settings', 'PATCH', { transcodeBitrateKbps: 96 });
			const second = Buffer.from(await (await user.request('/api/stream/s12a?mode=opus-96')).arrayBuffer());
			assert.equal(sent.length, 2, 'the second request was not a second read');
			assert.notDeepEqual(sent[0], sent[1]);
			assert.deepEqual(second, first, 'two reads of one transcode came out different');

			// Still the music server's stream: every packet as sent, one serial
			// throughout, and each page's checksum holding.
			const pages = pagesOf(first);
			assert.equal(pages.length, packets.length);
			pages.forEach((bytes, i) => {
				const original = pagesOf(sent[0])[i];
				assert.deepEqual(bytes.subarray(26), original.subarray(26), `page ${i} lost its packet`);
				assert.deepEqual(bytes.subarray(0, 14), original.subarray(0, 14));
				assert.equal(bytes.readUInt32LE(14), pages[0].readUInt32LE(14), 'the pages do not share a serial');
				const zeroed = Buffer.from(bytes);
				zeroed.writeUInt32LE(0, 22);
				assert.equal(bytes.readUInt32LE(22), crc(zeroed), `page ${i} has a checksum that does not hold`);
			});

			// A range of it, once whole, is cut from the same bytes.
			const range = await user.request('/api/stream/s12a?mode=opus-96', { headers: { range: 'bytes=700-' } });
			assert.equal(range.status, 206);
			assert.deepEqual(Buffer.from(await range.arrayBuffer()), first.subarray(700));
		});

		test('that is not Ogg after all is passed on as it came', async () => {
			const body = Buffer.concat([page(7, 0, Buffer.alloc(40, 9)), Buffer.from('not a page at all, and then some more bytes')]);
			subsonic.state.audio = { type: 'audio/ogg', body };
			const response = await user.request('/api/stream/s13a?mode=opus-96');
			const got = Buffer.from(await response.arrayBuffer());
			assert.equal(got.length, body.length);
			assert.deepEqual(got.subarray(body.length - 43), body.subarray(body.length - 43));
		});
	});

	/* A music server that ignores `Range` for an original file gets the same honesty. */
	describe('a file the music server will not range', () => {
		const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 253));

		before(() => {
			subsonic.state.audio = { type: 'audio/flac', body };
			subsonic.state.ignoreRange = true;
		});

		after(() => {
			subsonic.state.ignoreRange = false;
			subsonic.state.audio = null;
		});

		test('from byte 0: relayed without a claim of ranges', async () => {
			const response = await user.request('/api/stream/s3a?mode=raw', { headers: { range: 'bytes=0-1' } });
			assert.equal(response.status, 200);
			assert.equal(response.headers.get('accept-ranges'), null);
			assert.equal(response.headers.get('content-length'), '1000');
			await response.arrayBuffer();
		});

		test('from further in: the bytes asked for, not the start of the song', async () => {
			const response = await user.request('/api/stream/s3a?mode=raw', { headers: { range: 'bytes=500-599' } });
			assert.equal(response.status, 206);
			assert.equal(response.headers.get('content-range'), 'bytes 500-599/1000');
			assert.deepEqual(Buffer.from(await response.arrayBuffer()), body.subarray(500, 600));
		});
	});
});

describe('covers', () => {
	test('a cover is sandboxed, then served from the disk cache', async () => {
		subsonic.calls.reset();
		const first = await user.request('/api/cover/al-1?size=256');
		assert.equal(first.status, 200);
		assert.equal(first.headers.get('content-type'), 'image/png');
		assert.match(first.headers.get('content-security-policy') ?? '', /sandbox/);
		await first.arrayBuffer();

		// The write to disk happens after the response, so wait for it.
		let cached;
		let hit = false;
		for (let attempt = 0; attempt < 20 && !hit; attempt++) {
			await new Promise((done) => setTimeout(done, 50));
			const before = subsonic.calls.get('getCoverArt');
			cached = await user.request('/api/cover/al-1?size=256');
			await cached.arrayBuffer();
			hit = subsonic.calls.get('getCoverArt') === before;
		}
		assert.ok(hit, 'the cover was never served from the cache');
		assert.equal(cached.headers.get('content-type'), 'image/png');
		assert.match(cached.headers.get('content-security-policy') ?? '', /sandbox/);
		assert.equal(cached.headers.get('x-content-type-options'), 'nosniff');
	});

	test('a cover streamed on a miss is stored whole', async () => {
		const first = await user.request('/api/cover/al-2?size=256');
		const streamed = Buffer.from(await first.arrayBuffer());
		let cached;
		for (let attempt = 0; attempt < 20; attempt++) {
			await new Promise((done) => setTimeout(done, 50));
			const before = subsonic.calls.get('getCoverArt');
			const response = await user.request('/api/cover/al-2?size=256');
			const body = Buffer.from(await response.arrayBuffer());
			if (subsonic.calls.get('getCoverArt') === before) {
				cached = body;
				break;
			}
		}
		assert.ok(cached, 'the cover was never served from the cache');
		assert.ok(streamed.length > 0);
		assert.deepEqual(cached, streamed);
	});

	test('a cover a browser says came from another site is served but not stored', async () => {
		subsonic.calls.reset();
		const cross = await user.request('/api/cover/al-9?size=192', { headers: { 'sec-fetch-site': 'cross-site' } });
		assert.equal(cross.status, 200, 'the cover is not refused');
		await cross.arrayBuffer();
		// The write to disk happens after the response.
		await new Promise((done) => setTimeout(done, 300));
		const before = subsonic.calls.get('getCoverArt');
		const again = await user.request('/api/cover/al-9?size=192');
		await again.arrayBuffer();
		assert.equal(subsonic.calls.get('getCoverArt'), before + 1, 'the cross-site cover was stored');
	});

	test('a cover the music server calls HTML is not served as HTML', async () => {
		const response = await user.request('/api/cover/html?size=256');
		assert.equal(response.headers.get('content-type'), 'application/octet-stream');
		assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/);
	});

	/** Asks where the account's fill stands until it is no longer running. */
	async function fillEnd(client) {
		for (let attempt = 0; attempt < 300; attempt++) {
			const status = await (await client.request('/api/cover-fill')).json();
			if (status.state !== 'listing' && status.state !== 'running') return status;
			await new Promise((done) => setTimeout(done, 50));
		}
		assert.fail(explain('the fill did not end within 15s'));
	}

	test('an administrator caches every cover, and a page\'s covers are then answered from disk', async () => {
		const started = await user.request('/api/cover-fill', { method: 'POST' });
		assert.equal(started.status, 200, explain('the fill did not start'));
		const end = await fillEnd(user);
		// 12 albums at four sizes and 250 artists at two. The playlist has no cover.
		assert.deepEqual(
			{ state: end.state, total: end.total, done: end.done, failed: end.failed },
			{ state: 'done', total: 548, done: 548, failed: 0 },
			explain('the fill did not finish')
		);
		assert.ok(end.stored > 0);

		subsonic.calls.reset();
		// A card, the album page (640 is served as 512), the same at twice the density, and a row.
		for (const path of ['/api/cover/al-7?size=384', '/api/cover/al-7?size=640', '/api/cover/al-7?size=1280', '/api/cover/ar-200?size=96']) {
			const response = await user.request(path);
			assert.equal(response.status, 200, path);
			await response.arrayBuffer();
		}
		assert.equal(subsonic.calls.get('getCoverArt'), 0, 'a cover was fetched from the music server after the fill');

		// A second fill reads the library and finds every cover held.
		await user.request('/api/cover-fill', { method: 'POST' });
		const again = await fillEnd(user);
		assert.deepEqual({ state: again.state, done: again.done, stored: again.stored }, { state: 'done', done: 548, stored: 0 });
		assert.equal(subsonic.calls.get('getCoverArt'), 0);
		assert.match((await user.page('/settings?tab=storage')).html, /Cache every cover/);
	});

	test('an account the music server does not list as an administrator is refused a fill, and is not offered one', async () => {
		subsonic.state.admin = false;
		try {
			subsonic.calls.reset();
			const refused = await user.request('/api/cover-fill', { method: 'POST' });
			assert.equal(refused.status, 403);
			assert.equal(subsonic.calls.get('getAlbumList2'), 0, 'the library was read for an account that is not an administrator');
			assert.doesNotMatch((await user.page('/settings?tab=storage')).html, /Cache every cover/);
		} finally {
			subsonic.state.admin = true;
		}
	});

	test('kept filled, the server caches what is missing after a restart with nobody asking, and not once it is switched off', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-kept-'));
		const dir = join(dataDir, 'covers');
		const start = () => startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir });
		const signedIn = async (url) => {
			const client = new Client(url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			return client;
		};
		/** Stops the app, deletes ten covers and starts it again on the same data. */
		const restartWithTenMissing = async (running) => {
			await running.stop({ keepData: true });
			for (const name of readdirSync(dir).slice(0, 10)) rmSync(join(dir, name));
			return start();
		};
		let kept = await start();
		try {
			let client = await signedIn(kept.url);
			subsonic.state.admin = false;
			assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: true })).status, 403);
			subsonic.state.admin = true;
			assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: 'yes' })).status, 400);
			// Switching it on starts a fill.
			assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: true })).status, 200);
			assert.equal((await fillEnd(client)).state, 'done');
			assert.equal(readdirSync(dir).length, 548);

			kept = await restartWithTenMissing(kept);
			for (let attempt = 0; attempt < 200 && readdirSync(dir).length < 548; attempt++) {
				await new Promise((done) => setTimeout(done, 50));
			}
			assert.equal(readdirSync(dir).length, 548, `the covers were not fetched again\n${kept.output()}`);

			client = await signedIn(kept.url);
			assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: false })).status, 200);
			kept = await restartWithTenMissing(kept);
			await new Promise((done) => setTimeout(done, 1000));
			assert.equal(readdirSync(dir).length, 538);
		} finally {
			subsonic.state.admin = true;
			await kept.stop();
		}
	});

	test('a changed password switches off Keep it filled, and the account it runs as can switch it off without being an administrator', async () => {
		const dailyOn = async (client) =>
			/Keep it filled[\s\S]{0,1500}?role="switch"[^>]*aria-checked="true"/.test((await client.page('/settings?tab=storage')).html);
		await asFreshAccount('keeper', async (client) => {
			// Nobody has it on, so there is nothing of this account's to switch off.
			subsonic.state.admin = false;
			try {
				assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: false })).status, 403);
				subsonic.state.admin = true;
				assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: true })).status, 200);
				await fillEnd(client);
				assert.equal(await dailyOn(client), true);

				// No longer an administrator, and still able to take its own sign-in out of use.
				subsonic.state.admin = false;
				assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: false })).status, 200);
				subsonic.state.admin = true;
				assert.equal(await dailyOn(client), false);

				assert.equal((await client.json('/api/cover-fill', 'PUT', { daily: true })).status, 200);
				await fillEnd(client);
				// The name signs in with another password: the same person, or someone given the name.
				subsonic.state.password = 'another-password';
				const next = new Client(app.url);
				assert.equal((await next.signIn({ username: 'keeper', password: 'another-password', backend: 'subsonic' })).status, 303);
				assert.equal(await dailyOn(next), false, 'the daily fill stayed on for a credential that never switched it on');
			} finally {
				subsonic.state.admin = true;
			}
		});
	});

	test('a fill stops at the disk budget and keeps what it stored', async () => {
		subsonic.state.coverPadding = 40 * 1024;
		const small = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_COVER_CACHE_MB: '1' } });
		try {
			const client = new Client(small.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal((await client.request('/api/cover-fill', { method: 'POST' })).status, 200);
			const end = await fillEnd(client);
			assert.equal(end.state, 'full', `the fill ended ${end.state} after ${end.done} of ${end.total}`);
			// 40KB a cover into 1MB is 25 of them. Without the stop the sweep
			// deletes the first as the last are written, and the fill runs to 548.
			const dir = join(small.dataDir, 'covers');
			const files = readdirSync(dir);
			assert.equal(end.stored, 25);
			assert.equal(files.length, 25);
			assert.ok(files.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0) <= 1024 * 1024);
		} finally {
			subsonic.state.coverPadding = 0;
			await small.stop();
		}
	});
});

describe('genres', () => {
	test('the genre list is read once for the genres page and the genre pages after it', async () => {
		subsonic.calls.reset();
		assert.match((await user.page('/genres')).html, /Rock/);
		for (const path of ['/genres/Rock', '/genres/Rock?page=2']) {
			assert.equal((await user.page(path)).response.status, 200, path);
		}
		assert.equal((await user.page('/genres/Jazz')).response.status, 404);
		assert.equal(subsonic.calls.get('getGenres'), 1);
		assert.equal(subsonic.calls.get('getAlbumList2'), 3);
	});
});

describe('Jellyfin', () => {
	test('the artists page lists album artists only, with their album counts', async () => {
		const client = new Client(app.url);
		const signIn = await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		assert.equal(signIn.status, 303, explain('Jellyfin sign-in failed'));

		const { response, html } = await client.page('/artists');
		assert.equal(response.status, 200, explain('Jellyfin artists page failed'));
		for (const name of ['Artist A', 'Artist B', 'Various Artists']) assert.match(html, new RegExp(name));
		for (const name of ['Guest Singer', 'Compilation Track Artist']) assert.ok(!html.includes(name), name);
		assert.match(html, /Filter 3 artists/);
		assert.match(html, /2 albums/);
		assert.equal(jellyfin.calls.get('GET /Artists/AlbumArtists'), 0);
	});

	test('an upstream 429 on a stream or transcode says the music server is busy, keeps Retry-After, and keeps the session', async () => {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
		try {
			await client.json('/api/settings', 'PATCH', { transcode: true });
			jellyfin.state.onStream = (path, _req, res) => {
				if (!path.endsWith('/universal')) return false;
				res.writeHead(429, { 'retry-after': '7' });
				res.end('busy');
				return true;
			};
			const transcode = await client.request('/api/stream/t1?mode=mp3-192', { headers: { range: 'bytes=0-' } });
			assert.equal(transcode.status, 429, explain('a busy transcode was not reported as busy'));
			assert.equal(transcode.headers.get('retry-after'), '7');
			assert.match(transcode.headers.get('content-type') ?? '', /^application\/json/);
			assert.match(await transcode.text(), /busy/i);
			assert.equal((await client.request('/api/settings')).status, 200, 'a busy music server signed the account out');

			const head = await client.request('/api/stream/t2?mode=mp3-192', { method: 'HEAD' });
			assert.equal(head.status, 429);
			assert.equal(head.headers.get('retry-after'), '7');
			assert.equal(await head.text(), '');

			await client.json('/api/settings', 'PATCH', { transcode: false });
			jellyfin.state.onStream = (path, _req, res) => {
				if (!path.endsWith('/stream')) return false;
				res.statusCode = 429;
				res.end('busy');
				return true;
			};
			const plain = await client.request('/api/stream/t3');
			assert.equal(plain.status, 429, explain('a busy stream was not reported as busy'));
			assert.equal(plain.headers.get('retry-after'), null);
			assert.match(await plain.text(), /busy/i);
			assert.equal((await client.request('/api/settings')).status, 200, 'a busy music server signed the account out');
		} finally {
			jellyfin.state.onStream = null;
			await client.json('/api/settings', 'PATCH', { transcode: false }).catch(() => undefined);
		}
	});
});


describe('linking Last.fm and ListenBrainz', () => {
	/** Posts a settings form action as the enhanced form does, and returns SvelteKit's JSON result. */
	async function action(client, name, fields = {}) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				accept: 'application/json',
				'x-sveltekit-action': 'true'
			},
			body: new URLSearchParams(fields).toString()
		});
		const result = await response.json();
		// Action data is serialised with devalue: an array whose first entry maps
		// each key to the index of its value.
		const data = result.data ? JSON.parse(result.data) : null;
		const values = data ? Object.fromEntries(Object.entries(data[0]).map(([k, i]) => [k, data[i]])) : {};
		return { type: result.type, status: result.status, ...values };
	}

	const nd = () => subsonic.state.navidrome;

	test('a ListenBrainz token goes to Navidrome and is not kept here', async () => {
		subsonic.calls.reset();
		const malformed = await action(user, 'linkListenBrainz', { token: 'not a token!' });
		assert.equal(malformed.status, 400);
		assert.equal(subsonic.calls.get('/api/listenbrainz/link'), 0, 'a malformed token must not reach the server');

		const refused = await action(user, 'linkListenBrainz', { token: '0b6a6f3e-0000-4000-8000-000000000000' });
		assert.equal(refused.status, 400);
		assert.match(refused.scrobblerError, /did not accept/);
		assert.equal(nd().linked.listenbrainz, false);

		const linked = await action(user, 'linkListenBrainz', { token: subsonic.LISTENBRAINZ_TOKEN });
		assert.equal(linked.type, 'success', explain(JSON.stringify(linked)));
		assert.equal(nd().listenBrainzToken, subsonic.LISTENBRAINZ_TOKEN);

		const { readdirSync, readFileSync } = await import('node:fs');
		for (const file of readdirSync(app.dataDir)) {
			if (!file.endsWith('.db') && !file.endsWith('-wal')) continue;
			const bytes = readFileSync(`${app.dataDir}/${file}`);
			assert.ok(!bytes.includes(subsonic.LISTENBRAINZ_TOKEN), `the token is in ${file}`);
		}
		assert.ok(!app.output().includes(subsonic.LISTENBRAINZ_TOKEN), 'the token is in the log');

		const unlinked = await action(user, 'unlinkScrobbler', { service: 'listenbrainz' });
		assert.equal(unlinked.type, 'success');
		assert.equal(nd().linked.listenbrainz, false);
		// Navidrome allows 5 sign-ins per 20s from one address, so the session
		// token is reused across these calls (and may be held from the settings
		// page loaded earlier in this file).
		assert.ok(subsonic.calls.get('/auth/login') <= 1, `${subsonic.calls.get('/auth/login')} sign-ins`);
	});

	test('a session token Navidrome stopped accepting is replaced once', async () => {
		nd().acceptFrom = nd().issued + 1;
		subsonic.calls.reset();
		const linked = await action(user, 'linkListenBrainz', { token: subsonic.LISTENBRAINZ_TOKEN });
		assert.equal(linked.type, 'success');
		assert.equal(subsonic.calls.get('/auth/login'), 1);
		await action(user, 'unlinkScrobbler', { service: 'listenbrainz' });
	});

	test('Last.fm: approval on last.fm comes back here and is handed to Navidrome', async () => {
		const started = await action(user, 'startLastfm');
		assert.equal(started.type, 'success', explain(JSON.stringify(started)));
		const approval = new URL(started.lastfmUrl);
		assert.equal(approval.origin, 'https://www.last.fm');
		assert.equal(approval.searchParams.get('api_key'), 'mock-lastfm-key');
		const callback = new URL(approval.searchParams.get('cb'));
		assert.equal(callback.origin, app.url);
		assert.equal(callback.pathname, '/settings/lastfm');
		assert.ok(nd().linkTokens.has(callback.searchParams.get('uid')));

		// What last.fm does: append its token and send the browser back.
		const back = await user.request(`${callback.pathname}${callback.search}&token=lastfm-ok`, {
			headers: { accept: 'text/html' }
		});
		assert.equal(back.status, 303);
		assert.equal(back.headers.get('location'), '/settings?lastfm=linked');
		assert.equal(nd().linked.lastfm, true);

		const unlinked = await action(user, 'unlinkScrobbler', { service: 'lastfm' });
		assert.equal(unlinked.type, 'success');
		assert.equal(nd().linked.lastfm, false);
	});

	test('Last.fm: a return from another account, or with a changed state, is refused', async () => {
		const started = await action(user, 'startLastfm');
		const callback = new URL(new URL(started.lastfmUrl).searchParams.get('cb'));
		const path = `${callback.pathname}${callback.search}&token=lastfm-ok`;

		subsonic.state.username = 'second';
		subsonic.state.password = 'secondpass';
		const other = new Client(app.url);
		await other.signIn({ username: 'second', password: 'secondpass', backend: 'subsonic' });
		subsonic.state.username = 'testuser';
		subsonic.state.password = 'testpass';
		const stolen = await other.request(path, { headers: { accept: 'text/html' } });
		assert.equal(stolen.headers.get('location'), '/settings?lastfm=refused');

		const tampered = await user.request(path.replace(/state=[^&]+/, 'state=AAAA'), { headers: { accept: 'text/html' } });
		assert.equal(tampered.headers.get('location'), '/settings?lastfm=refused');
		assert.equal(nd().linked.lastfm, false, 'nothing reached Navidrome');

		const anonymous = await new Client(app.url).request(path, { headers: { accept: 'text/html' } });
		assert.equal(anonymous.status, 303);
		assert.match(anonymous.headers.get('location') ?? '', /^\/login\?next=/);
	});

	test('a server that is not Navidrome, and a Jellyfin account, offer neither', async () => {
		const saved = nd();
		subsonic.state.navidrome = null;
		try {
			const started = await action(user, 'startLastfm');
			assert.equal(started.status, 404);
		} finally {
			subsonic.state.navidrome = saved;
		}

		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const jellyfin = await action(client, 'linkListenBrainz', { token: subsonic.LISTENBRAINZ_TOKEN });
		assert.equal(jellyfin.status, 404);
	});
});


describe('instant mix', () => {
	const mix = async (client, of, id) => {
		const response = await client.json('/api/tracks', 'POST', { source: 'mix', of, id });
		return { status: response.status, songs: response.ok ? (await response.json()).songs : null };
	};

	test('a server with nothing similar answers with an empty mix, not an error', async () => {
		subsonic.state.mixSize = 0;
		const { status, songs } = await mix(user, 'album', 'al3');
		assert.equal(status, 200, explain('mix failed'));
		assert.deepEqual(songs, []);
	});

	test('a song\'s mix starts with the song, and albums and artists mix too', async () => {
		subsonic.state.mixSize = 5;
		try {
			const bySong = await mix(user, 'song', 's3a');
			assert.equal(bySong.status, 200, explain('song mix failed'));
			assert.equal(bySong.songs[0].id, 's3a', 'the mix does not start with its song');
			assert.equal(bySong.songs.length, 6);
			assert.equal(new Set(bySong.songs.map((song) => song.id)).size, 6, 'a song is in the mix twice');

			for (const [of, id] of [['album', 'al3'], ['artist', 'ar3']]) {
				const result = await mix(user, of, id);
				assert.equal(result.songs.length, 5, `${of} mix`);
			}
		} finally {
			subsonic.state.mixSize = 0;
		}
	});

	test('the kind of seed and its id are required', async () => {
		assert.equal((await mix(user, 'playlist', 'al3')).status, 400);
		assert.equal((await mix(user, 'album', undefined)).status, 400);
	});

	test('Jellyfin mixes from its own endpoint, with a song first and once', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const byAlbum = await mix(client, 'album', 'b1');
		assert.equal(byAlbum.status, 200, explain('Jellyfin mix failed'));
		assert.deepEqual(byAlbum.songs.map((song) => song.id), ['t1', 't2', 't3']);
		const bySong = await mix(client, 'song', 't2');
		assert.deepEqual(bySong.songs.map((song) => song.id), ['t2', 't1', 't3']);
		assert.deepEqual((await mix(client, 'artist', 'a1')).songs, []);
	});
});

describe('links to albums and playlists', () => {
	const share = async (body) => {
		const response = await user.json('/api/shares', 'POST', body);
		return { status: response.status, body: response.ok ? await response.json() : null };
	};
	const anonymous = () => new Client(app.url);

	// Issue #367: whether a link was played, for its sharer.
	test('a link counts the tracks started through it, once each, and shows its sharer the count', async () => {
		await asFreshAccount('sharecount', async (client) => {
			const made = await (await client.json('/api/shares', 'POST', { kind: 'album', id: 'al6', days: 1 })).json();
			const row = async () => {
				const { html } = await client.page('/settings?tab=sharing');
				return html.replace(/<!--[^>]*-->/g, '').replace(/\s+/g, ' ');
			};
			assert.match(await row(), /until <span class="hh-numeric[^"]*">[^<]+<\/span> · not played/);

			const visitor = new Client(app.url);
			const stream = (n, headers = {}) => visitor.request(`${made.path}/stream/${n}`, { headers }).then((r) => (r.body?.cancel(), r.status));
			assert.equal(await stream(0), 200);
			// The same track asked for again as it begins, and from further in as it seeks: not another play.
			assert.equal(await stream(0, { range: 'bytes=0-' }), 206);
			assert.equal(await stream(0, { range: 'bytes=500-' }), 206);
			assert.equal(await stream(1), 200);
			// The count is written after the answer.
			let shown = '';
			for (let i = 0; i < 20 && !/>2<\/span> plays/.test(shown); i++) {
				await new Promise((done) => setTimeout(done, 50));
				shown = await row();
			}
			assert.match(shown, /<span class="hh-numeric[^"]*">2<\/span> plays, last <span class="hh-numeric[^"]*">[^<]+<\/span>/);
		});
	});

	test('an album link lists its tracks and plays each by its position, and nothing past them', async () => {
		const made = await share({ kind: 'album', id: 'al5', days: 1 });
		assert.equal(made.status, 200, explain('album link failed'));
		const visitor = anonymous();
		const { response, html } = await visitor.page(made.body.path);
		assert.equal(response.status, 200);
		for (const text of ['Album 5', 'Song 5a', 'Song 5b']) assert.match(html, new RegExp(text));
		// The build's own file names are hashes, which can hold any three letters (`BJzBal5x.js`).
		const shown = html.replace(/\/_app\/immutable\/[\w./-]+/g, '');
		assert.ok(!shown.includes('al5') && !shown.includes('s5a'), 'an upstream id reached the page');

		// What a messaging app draws of the link: the title, the artist, and a
		// cover it can fetch with no session and no page to resolve it against.
		const meta = (name) => html.match(new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)"`))?.[1];
		assert.equal(meta('og:title'), 'Album 5');
		assert.equal(meta('og:description'), 'Artist 0005 · Album, 2 tracks');
		assert.equal(meta('og:type'), 'music.album');
		assert.equal(meta('og:image'), `${app.url}${made.body.path}/cover?size=512`);
		const preview = await fetch(meta('og:image'));
		assert.equal(preview.status, 200);
		assert.equal(preview.headers.get('content-type'), 'image/png');

		// A search engine is told to keep the page out of its index. A fetcher
		// that draws a preview is not: told the same, Discord drew none.
		assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
		assert.match(html, /<meta name="robots" content="noindex, nofollow"/);
		const asDiscord = await visitor.request(made.body.path, {
			headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' }
		});
		assert.equal(asDiscord.headers.get('x-robots-tag'), null);
		const drawn = await asDiscord.text();
		assert.doesNotMatch(drawn, /name="robots"/);
		assert.match(drawn, /property="og:title" content="Album 5"/);
		// And it may fetch the page: robots.txt answers without a session, and allows shared links only.
		const robots = await fetch(`${app.url}/robots.txt`, { redirect: 'manual' });
		assert.equal(robots.status, 200);
		assert.match(await robots.text(), /^User-agent: \*\nAllow: \/share\/\nDisallow: \/$/m);

		const status = async (path) => (await visitor.request(made.body.path + path)).status;
		assert.equal(await status('/stream/0'), 200);
		assert.equal(await status('/stream/1'), 200);
		assert.equal(await status('/cover'), 200);
		assert.equal(await status('/cover/1'), 200);
		for (const path of ['/stream/2', '/stream/01', '/stream/-1', '/stream/abc', '/stream/99999', '/cover/2']) {
			assert.equal(await status(path), 404, path);
		}

		// Withdrawn: every position stops.
		assert.equal((await user.request(`/api/shares/${made.body.id}`, { method: 'DELETE' })).status, 200);
		assert.equal(await status('/stream/1'), 404);
		// And the page no longer says what the link was to.
		assert.doesNotMatch((await visitor.page(made.body.path)).html, /og:title|Album 5/);
	});

	test('a playlist link plays the playlist as its owner has it', async () => {
		const made = await share({ kind: 'playlist', id: 'pl1' });
		assert.equal(made.status, 200, explain('playlist link failed'));
		const { html } = await anonymous().page(made.body.path);
		assert.match(html, /Mock Playlist/);
		assert.match(html, /Song 1a/);
		assert.match(html, /Song 2a/);
		await user.request(`/api/shares/${made.body.id}`, { method: 'DELETE' });
	});

	test('an album its owner can no longer see stops playing through the link', async () => {
		const made = await share({ kind: 'album', id: 'al6' });
		subsonic.state.missing.add('al6');
		try {
			const visitor = anonymous();
			assert.equal((await visitor.request(`${made.body.path}/stream/0`)).status, 404);
			const { html } = await visitor.page(made.body.path);
			assert.match(html, /This music is not available/);
		} finally {
			subsonic.state.missing.delete('al6');
			await user.request(`/api/shares/${made.body.id}`, { method: 'DELETE' });
		}
	});

	test('only a kind it knows, and an item the owner can see, becomes a link', async () => {
		assert.equal((await share({ kind: 'artist', id: 'ar5' })).status, 400);
		assert.equal((await share({ kind: 'album', id: 'al9999' })).status, 404);
		assert.equal((await share({ kind: 'playlist', id: 'nope' })).status, 404);
	});

	test('a song link made the old way still works, at position 0 only', async () => {
		const made = await share({ songId: 's7a' });
		assert.equal(made.status, 200);
		const visitor = anonymous();
		assert.equal((await visitor.request(`${made.body.path}/stream`)).status, 200);
		assert.equal((await visitor.request(`${made.body.path}/stream/0`)).status, 200);
		assert.equal((await visitor.request(`${made.body.path}/stream/1`)).status, 404);
		await user.request(`/api/shares/${made.body.id}`, { method: 'DELETE' });
	});

	test('Settings names each link by what it is to', async () => {
		const album = await share({ kind: 'album', id: 'al8' });
		const { html } = await user.page('/settings');
		assert.match(html, /Album 8/);
		assert.match(html, /Album ·/);
		await user.request(`/api/shares/${album.body.id}`, { method: 'DELETE' });
	});
});

describe('reordering a playlist', () => {
	const move = (client, id, body) => client.json(`/api/playlists/${id}/tracks`, 'PATCH', body);

	test('an entry moves, and the playlist is written back in the new order', async () => {
		subsonic.state.playlistEntries = ['s1a', 's2a', 's3a'];
		try {
			const response = await move(user, 'pl1', { from: 0, to: 2, songId: 's1a', count: 3 });
			assert.equal(response.status, 200, explain('move failed'));
			assert.deepEqual(subsonic.state.playlistEntries, ['s2a', 's3a', 's1a']);
			assert.equal(subsonic.state.lastWrite.post, false, 'a short playlist went as a form');
		} finally {
			subsonic.state.playlistEntries = ['s1a', 's2a'];
		}
	});

	test('a playlist changed since the page loaded is refused and left alone', async () => {
		subsonic.state.playlistEntries = ['s1a', 's2a', 's3a'];
		try {
			// Another song at `from` now, and one entry more than the page saw.
			for (const body of [
				{ from: 0, to: 1, songId: 's9a', count: 3 },
				{ from: 0, to: 1, songId: 's1a', count: 2 },
				{ from: 0, to: 5, songId: 's1a', count: 3 }
			]) {
				const response = await move(user, 'pl1', body);
				assert.equal(response.status, 409, JSON.stringify(body));
			}
			assert.deepEqual(subsonic.state.playlistEntries, ['s1a', 's2a', 's3a']);
		} finally {
			subsonic.state.playlistEntries = ['s1a', 's2a'];
		}
	});

	test('a long playlist is written as a form rather than a URL', async () => {
		const ids = Array.from({ length: 160 }, (_, i) => `s${i % 40}${String.fromCharCode(97 + Math.floor(i / 40))}`);
		subsonic.state.playlistEntries = [...ids];
		try {
			const response = await move(user, 'pl1', { from: 159, to: 0, songId: ids[159], count: 160 });
			assert.equal(response.status, 200, explain('long move failed'));
			assert.equal(subsonic.state.lastWrite.post, true, 'the rewrite went in the URL');
			assert.deepEqual(subsonic.state.playlistEntries, [ids[159], ...ids.slice(0, 159)]);
		} finally {
			subsonic.state.playlistEntries = ['s1a', 's2a'];
		}
	});

	test('the positions have to be two different places in the list', async () => {
		for (const body of [
			{ from: 1, to: 1, songId: 's2a', count: 2 },
			{ from: -1, to: 0, songId: 's1a', count: 2 },
			{ from: 0, to: 1.5, songId: 's1a', count: 2 },
			{ from: 0, to: 1, count: 2 }
		]) {
			assert.equal((await move(user, 'pl1', body)).status, 400, JSON.stringify(body));
		}
	});

	test('Jellyfin moves the entry in place, by its entry id', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const response = await move(client, 'jpl', { from: 0, to: 2, songId: 'jt1', count: 3 });
		assert.equal(response.status, 200, explain('Jellyfin move failed'));
		assert.equal(jellyfin.calls.get('POST /Playlists/jpl/Items/e1/Move/2'), 1);
		// The page's view is now stale: the first entry is jt2.
		const stale = await move(client, 'jpl', { from: 0, to: 1, songId: 'jt1', count: 3 });
		assert.equal(stale.status, 409);
		await move(client, 'jpl', { from: 2, to: 0, songId: 'jt1', count: 3 });
	});
});

describe('playlist files', () => {
	test('a playlist downloads as M3U by file or by artist and title, and as CSV', async () => {
		subsonic.state.playlistEntries = ['s1a', 's2b'];
		try {
			const m3u = await user.request('/api/playlists/pl1/export?format=m3u');
			assert.equal(m3u.status, 200, explain('the M3U export failed'));
			assert.match(m3u.headers.get('content-type'), /^audio\/x-mpegurl/);
			assert.equal(
				m3u.headers.get('content-disposition'),
				`attachment; filename="playlist.m3u8"; filename*=UTF-8''Mock%20Playlist.m3u8`
			);
			assert.equal(
				await m3u.text(),
				'#EXTM3U\n#PLAYLIST:Mock Playlist\n' +
					'#EXTINF:180,Artist 0001 - Song 1a\nArtist 0001/Album 1/01 - Song 1a.flac\n' +
					'#EXTINF:180,Artist 0002 - Song 2b\nArtist 0002/Album 2/02 - Song 2b.flac\n'
			);

			const titles = await (await user.request('/api/playlists/pl1/export?format=m3u-titles')).text();
			assert.match(titles, /#EXTINF:180,Artist 0001 - Song 1a\nArtist 0001 - Song 1a\n/);

			const csv = (await (await user.request('/api/playlists/pl1/export?format=csv')).text()).split('\r\n');
			assert.equal(csv[0], 'title,artist,album,album_artist,duration_seconds,year,song_id');
			assert.match(csv[1], /^Song 1a,Artist 0001,Album 1,.*,180,.*,s1a$/);
			assert.equal(csv.length, 4);

			assert.equal((await user.request('/api/playlists/pl1/export?format=pls')).status, 400);
			assert.equal((await user.request('/api/playlists/nope/export?format=csv')).status, 404);
		} finally {
			subsonic.state.playlistEntries = ['s1a', 's2a'];
		}
	});

	test('paths withheld from the Subsonic API are read from Navidrome\'s native API, or fall back to artist and title', async () => {
		subsonic.state.playlistEntries = ['s1a', 's2b'];
		subsonic.state.fakePaths = true;
		subsonic.state.realPaths.set('s1a', 'Folders/Artist 0001/01 - Song 1a.flac');
		subsonic.state.realPaths.set('s2b', '');
		try {
			const m3u = await user.request('/api/playlists/pl1/export?format=m3u');
			assert.equal(m3u.status, 200, explain('the M3U export failed'));
			assert.equal(
				await m3u.text(),
				'#EXTM3U\n#PLAYLIST:Mock Playlist\n' +
					'#EXTINF:180,Artist 0001 - Song 1a\nFolders/Artist 0001/01 - Song 1a.flac\n' +
					'#EXTINF:180,Artist 0002 - Song 2b\nArtist 0002 - Song 2b\n'
			);
		} finally {
			subsonic.state.fakePaths = false;
			subsonic.state.realPaths.clear();
			subsonic.state.playlistEntries = ['s1a', 's2a'];
		}
	});

	test('tracks read from a file are found in the library, closely, or not at all', async () => {
		const response = await user.json('/api/playlists/match', 'POST', {
			tracks: [
				{ title: 'Song 3a', artist: 'Artist 0003', duration: 181 },
				// Another version's title, and an artist with a guest.
				{ title: 'song 4b (Remastered 2011)', artist: 'Artist 0004 feat. Someone', album: 'Album 4' },
				// The title alone agrees: another song of that name.
				{ title: 'Song 5a', artist: 'Someone Else', duration: 240 },
				{ title: 'Nothing like it', artist: 'Nobody' }
			]
		});
		assert.equal(response.status, 200, explain('matching failed'));
		const { matches } = await response.json();
		assert.deepEqual(
			matches.map((match) => [match.quality, match.song?.id ?? null]),
			[
				['exact', 's3a'],
				['loose', 's4b'],
				['none', null],
				['none', null]
			]
		);

		for (const body of [{}, { tracks: [] }, { tracks: [{ artist: 'No title' }] }, { tracks: Array.from({ length: 1001 }, () => ({ title: 'x' })) }]) {
			assert.equal((await user.json('/api/playlists/match', 'POST', body)).status, 400, JSON.stringify(body).slice(0, 80));
		}
	});
});

describe('sessions ending', () => {
	test('a credential the music server stops accepting signs the account out', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		subsonic.state.password = 'changed-upstream';
		try {
			const { response } = await client.page('/albums');
			assert.equal(response.status, 401);
			const after = await client.request('/albums', { headers: { accept: 'text/html' } });
			assert.equal(after.status, 303);
			assert.match(after.headers.get('location') ?? '', /^\/login/);
		} finally {
			subsonic.state.password = 'testpass';
		}
	});

	test('every JSON handler ends the account’s sessions when the credential is refused', async () => {
		// The same rule as the page above, for the handlers that answer JSON and do
		// their own error mapping. Each is driven with what it accepts, so the
		// upstream is really asked.
		const calls = [
			['/api/songs', 'POST', { ids: ['s1a', 's2a'] }],
			['/api/lyrics/s1a', 'GET', undefined],
			['/api/playback', 'POST', { songId: 's1a', event: 'start', position: 0, completed: false }],
			['/api/tracks', 'POST', { source: 'artist', id: 'ar1', part: 'first' }],
			['/api/star', 'POST', { id: 's1a', kind: 'song', starred: true }],
			['/api/playlists', 'GET', undefined],
			['/api/playlists', 'POST', { name: 'Refused' }],
			['/api/playlists/pl1', 'PATCH', { name: 'Refused' }],
			['/api/playlists/pl1', 'DELETE', undefined],
			['/api/playlists/pl1/tracks', 'POST', { songIds: ['s1a'] }],
			['/api/playlists/pl1/tracks', 'DELETE', { indices: [0] }],
			['/api/playlists/pl1/export', 'GET', undefined],
			['/api/download/s1a', 'GET', undefined],
			// These four mapped the refusal by hand before the helper answered it.
			['/api/playlists/smart', 'POST', { name: 'Refused', rules: { match: 'all', rules: [{ field: 'playcount', op: 'gt', value: 3 }], sort: 'lastplayed', order: 'desc', limit: 50 } }],
			['/api/playlists/match', 'POST', { tracks: [{ title: 'Song', artist: 'Artist' }] }],
			['/api/shares', 'POST', { kind: 'song', id: 's1a', days: 1 }]
		];
		// Play reports are only sent when the account asks for them, so it is on
		// for this test whatever the ones before it left.
		const setting = async (reportPlayback) => {
			const client = new Client(app.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			return client.json('/api/settings', 'PATCH', { reportPlayback });
		};
		assert.equal((await setting(true)).status, 200);
		try {
			for (const [path, method, data] of calls) {
				const client = new Client(app.url);
				await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
				subsonic.state.password = 'changed-upstream';
				// Navidrome keeps a session token past a password change, so the
				// smart playlist call would go through on one held from earlier.
				subsonic.state.navidrome.acceptFrom = subsonic.state.navidrome.issued + 1;
				try {
					const answer = data === undefined ? await client.request(path, { method }) : await client.json(path, method, data);
					// The answer itself says so, or the player reads the refusal as the
					// music server failing and keeps going (#270).
					assert.equal(answer.status, 401, `${method} ${path} answered ${answer.status} for a refused credential`);
					// Settings is answered from this database, so it says whether the
					// session is still there without asking the music server. A handler
					// that left it alive answers 200 here.
					const after = await client.request('/api/settings');
					assert.equal(after.status, 401, `${method} ${path} left the session alive`);
				} finally {
					subsonic.state.password = 'testpass';
				}
			}
		} finally {
			assert.equal((await setting(false)).status, 200);
			// Every session for the account was ended here, this suite's own client
			// included: it signs in again so the tests after this one have one.
			await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		}
	});

	test('signing out ends the session', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		const response = await client.request('/logout', { method: 'POST' });
		assert.ok([200, 303].includes(response.status), `logout answered ${response.status}`);
		const after = await client.request('/', { headers: { accept: 'text/html' } });
		assert.equal(after.status, 303);
	});
});

describe('signed in on', () => {
	const FIREFOX_ANDROID = 'Mozilla/5.0 (Android 15; Mobile; rv:143.0) Gecko/143.0 Firefox/143.0';
	const SAFARI_IPHONE =
		'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';

	/** A client signed in with `userAgent`, as a browser of that kind would be. */
	async function signedIn(userAgent, account = { username: 'testuser', password: 'testpass', backend: 'subsonic' }) {
		const client = new Client(app.url);
		const response = await client.request('/login', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				accept: 'text/html',
				'user-agent': userAgent
			},
			body: new URLSearchParams({ ...account, next: '/' }).toString()
		});
		assert.equal(response.status, 303, explain('sign-in failed'));
		return client;
	}

	/** The handles the settings page offers to sign out, in its order. */
	async function handles(client) {
		const { html } = await client.page('/settings');
		return [...html.matchAll(/name="handle" value="([0-9a-f]{16})"/g)].map((match) => match[1]);
	}

	async function action(client, name, fields = {}) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				accept: 'application/json',
				'x-sveltekit-action': 'true'
			},
			body: new URLSearchParams(fields).toString()
		});
		return { status: response.status, result: await response.json() };
	}

	const signedOut = async (client) => (await client.request('/', { headers: { accept: 'text/html' } })).status === 303;

	test('settings lists each browser by name, and marks this one', async () => {
		const phone = await signedIn(FIREFOX_ANDROID);
		const iphone = await signedIn(SAFARI_IPHONE);
		const { html } = await phone.page('/settings');
		assert.match(html, /Firefox on Android/);
		assert.match(html, /Safari on iPhone/);
		assert.match(html, /This browser/);
		// A browser signs out only sessions older than its own: the iPhone, signed
		// in second, is offered the phone, and the phone is told to use the iPhone.
		assert.ok((await handles(iphone)).length >= 1);
		assert.match(html, /Signed in after this browser\.<\/span>/);
		assert.ok(!html.includes('Mozilla/5.0'), 'the whole user agent reached the page');
		await iphone.request('/logout', { method: 'POST' });
		await phone.request('/logout', { method: 'POST' });
	});

	test('a long list of signed-in browsers shows five, with the rest behind Show all', async () => {
		const browsers = [];
		for (let i = 0; i < 7; i++) browsers.push(await signedIn(i % 2 ? SAFARI_IPHONE : FIREFOX_ANDROID));
		try {
			const { html } = await browsers[0].page('/settings?tab=account');
			assert.equal([...html.matchAll(/<li class="session\b/g)].length, 5, 'the list is not shortened to five');
			const all = /Show all (\d+)</.exec(html);
			assert.ok(all, 'no Show all button for the rest of the list');
			assert.ok(Number(all[1]) >= 7, `Show all ${all[1]} counts fewer than the sessions signed in`);
			assert.match(html, /<ul class="shares sessions[^"]*" id="sessions-list">/);
			assert.match(html, /This browser/);
		} finally {
			for (const client of browsers) await client.request('/logout', { method: 'POST' });
		}
	});

	test('an older browser can be signed out, and only that one', async () => {
		const phone = await signedIn(FIREFOX_ANDROID);
		const iphone = await signedIn(SAFARI_IPHONE);
		// Each browser is offered the sessions older than its own, so the phone's
		// is the one the iPhone is offered and the phone is not.
		const phoneSees = new Set(await handles(phone));
		const target = (await handles(iphone)).find((handle) => !phoneSees.has(handle));
		assert.ok(target, 'no handle for the phone');

		const ended = await action(iphone, 'endSession', { handle: target });
		assert.equal(ended.result.type, 'success', JSON.stringify(ended.result));
		assert.equal(await signedOut(phone), true, 'the phone is still signed in');
		assert.equal(await signedOut(iphone), false, 'the iPhone signed itself out');
		await iphone.request('/logout', { method: 'POST' });
	});

	test('a stolen, older session cannot sign out the owner who signed in after it', async () => {
		const stolen = await signedIn(FIREFOX_ANDROID);
		const owner = await signedIn(SAFARI_IPHONE);
		const attempt = await action(stolen, 'endOtherSessions');
		assert.equal(attempt.result.type, 'success');
		assert.equal(await signedOut(owner), false, 'the owner was signed out');

		const ownerSees = await handles(owner);
		for (const handle of ownerSees) await action(owner, 'endSession', { handle });
		assert.equal(await signedOut(stolen), true, 'the owner could not end the older session');
		await owner.request('/logout', { method: 'POST' });
	});

	test('a handle that is not one of the account\'s own ends nothing', async () => {
		const phone = await signedIn(FIREFOX_ANDROID);
		const other = await signedIn(SAFARI_IPHONE, { username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		const otherHandles = await handles(await signedIn(FIREFOX_ANDROID, { username: 'jfuser', password: 'jfpass', backend: 'jellyfin' }));
		assert.ok(otherHandles.length > 0);

		for (const handle of [...otherHandles, 'ffffffffffffffff', 'not-a-handle', '']) {
			const attempt = await action(phone, 'endSession', { handle });
			assert.equal(attempt.result.type, 'failure', `${handle}: ${JSON.stringify(attempt.result)}`);
		}
		assert.equal(await signedOut(other), false, 'a session of another account ended');
		await other.request('/logout', { method: 'POST' });
		await phone.request('/logout', { method: 'POST' });
	});

	test('"everywhere else" leaves this browser signed in and the older ones out', async () => {
		const others = [await signedIn(SAFARI_IPHONE), await signedIn(SAFARI_IPHONE)];
		const here = await signedIn(FIREFOX_ANDROID);
		const later = await signedIn(SAFARI_IPHONE);
		const ended = await action(here, 'endOtherSessions');
		assert.equal(ended.result.type, 'success');
		for (const client of others) assert.equal(await signedOut(client), true, 'an older browser is still signed in');
		assert.equal(await signedOut(here), false, 'this browser was signed out');
		assert.equal(await signedOut(later), false, 'a browser that signed in later was signed out');
		assert.deepEqual(await handles(here), [], 'the list still offers another session');
		await later.request('/logout', { method: 'POST' });
		await here.request('/logout', { method: 'POST' });
	});

	test('a database from before the device column opens and records it', async () => {
		const { default: Database } = await import('better-sqlite3');
		const { mkdtempSync } = await import('node:fs');
		const { tmpdir } = await import('node:os');
		const { join } = await import('node:path');
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-old-'));
		const old = new Database(join(dataDir, 'heddohon.db'));
		old.exec(`CREATE TABLE sessions (
			token_digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, client_pseudonym TEXT)`);
		old.close();

		const upgraded = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir });
		try {
			const client = new Client(upgraded.url);
			const response = await client.request('/login', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', 'user-agent': FIREFOX_ANDROID },
				body: new URLSearchParams({ username: 'testuser', password: 'testpass', backend: 'subsonic', next: '/' }).toString()
			});
			assert.equal(response.status, 303, upgraded.output());
			const { html } = await client.page('/settings');
			assert.match(html, /Firefox on Android/);
		} finally {
			await upgraded.stop();
		}
	});
});

/*
 * The database as a ZIP, for an administrator, from Settings. The archive is
 * read here by the format, not by this tree's own writer: the directory at
 * the end, then each file's header, then its bytes inflated.
 */
/**
 * The derivation this build used before the key salt existed, written out here
 * because the tests have to hold exactly what an install from that build holds:
 * a constant salt per purpose, and nothing in the data directory.
 */
const E2E_SECRET = 'e2e-secret-0123456789abcdef0123456789';
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const saltOf = (text) => createHash('sha256').update(text).digest();

const constantKey = (purpose) => scryptSync(E2E_SECRET, saltOf(`heddohon:v1:${purpose}`), 32, SCRYPT);

const installKey = (hex, purpose) =>
	scryptSync(E2E_SECRET, createHash('sha256').update(Buffer.from(hex, 'hex')).update(`:v1:${purpose}`).digest(), 32, SCRYPT);

const sealWith = (key, text) => {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
	return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
};

const openWith = (key, blob) => {
	const [, iv, tag, body] = blob.split('.');
	const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
	decipher.setAuthTag(Buffer.from(tag, 'base64url'));
	return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
};

const digestWith = (key, token) => createHmac('sha256', key).update(token).digest('base64url');

/** Which salt a stopped install's SQLite database says it was sealed with. */
const saltRow = async (dir) => {
	const { default: Database } = await import('better-sqlite3');
	const database = new Database(join(dir, 'heddohon.db'), { readonly: true });
	try {
		return database.prepare("SELECT value FROM meta WHERE key = 'key_salt'").get()?.value ?? null;
	} finally {
		database.close();
	}
};

describe('the key salt', () => {
	test('a fresh data directory gets its own, and a restart keeps it', async () => {
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
		const client = new Client(app.url);
		try {
			assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			const file = join(app.dataDir, 'crypto-salt');
			const salt = readFileSync(file, 'utf8').trim();
			assert.match(salt, /^[0-9a-f]{64}$/, 'the salt is not 32 bytes written as hex');
			assert.equal(statSync(file).mode & 0o777, 0o600, 'the salt is readable by more than this user');

			await app.stop({ keepData: true });
			const again = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir: app.dataDir });
			// Same port is not promised, so the client moves with its cookies.
			client.base = again.url;
			try {
				assert.equal(readFileSync(join(again.dataDir, 'crypto-salt'), 'utf8').trim(), salt, 'the restart made a new salt');
				assert.equal((await client.request('/api/settings')).status, 200, 'the stored session no longer opens');
				// The sealed credential opens as well, which a changed salt stops.
				assert.equal(
					(await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar1', part: 'first' })).status,
					200,
					'the stored credential no longer opens'
				);
			} finally {
				await again.stop();
			}
		} finally {
			await app.stop();
		}
	});

	test('an install from before the salt keeps working, on the constant one', async () => {
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
		const client = new Client(app.url);
		let kept = null;
		try {
			assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			const salt = readFileSync(join(app.dataDir, 'crypto-salt'), 'utf8').trim();
			const token = client.cookies.get('heddohon_session');
			assert.ok(token, 'the sign-in left no session cookie');
			await app.stop({ keepData: true });
			kept = app.dataDir;

			// What that build held: the credential sealed with the constant salt,
			// the session digested with it, and no salt file at all.
			const { default: Database } = await import('better-sqlite3');
			const database = new Database(join(kept, 'heddohon.db'));
			try {
				const accounts = database.prepare('SELECT id, credential FROM accounts').all();
				assert.ok(accounts.length > 0, 'the sign-in left no account');
				for (const account of accounts) {
					const plain = openWith(installKey(salt, 'credential'), account.credential);
					database
						.prepare('UPDATE accounts SET credential = ? WHERE id = ?')
						.run(sealWith(constantKey('credential'), plain), account.id);
				}
				const stored = digestWith(installKey(salt, 'session'), token);
				const legacy = digestWith(constantKey('session'), token);
				assert.equal(database.prepare('UPDATE sessions SET token_digest = ? WHERE token_digest = ?').run(legacy, stored).changes, 1);
				// That build kept no record of the salt either.
				assert.equal(database.prepare("DELETE FROM meta WHERE key = 'key_salt'").run().changes, 1);
			} finally {
				database.close();
			}
			rmSync(join(kept, 'crypto-salt'));

			const again = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir: kept });
			client.base = again.url;
			try {
				assert.equal((await client.request('/api/settings')).status, 200, 'the stored session no longer opens');
				assert.equal(
					(await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar1', part: 'first' })).status,
					200,
					'the credential sealed by the earlier build no longer opens'
				);
				assert.equal(existsSync(join(kept, 'crypto-salt')), false, 'a salt was made for an install that predates it');
			} finally {
				await again.stop({ keepData: true });
			}
			assert.equal((await saltRow(kept)), 'constant', 'the constant salt was not recorded in the database');
		} finally {
			await app.stop();
			if (kept) rmSync(kept, { recursive: true, force: true });
		}
	});

	test('a salted install that has lost its salt is refused, and is not moved to the constant one', async () => {
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
		const client = new Client(app.url);
		let kept = null;
		try {
			assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			const salt = readFileSync(join(app.dataDir, 'crypto-salt'), 'utf8');
			await app.stop({ keepData: true });
			kept = app.dataDir;
			const recorded = (await saltRow(kept));
			assert.match(recorded, /^own:[0-9a-f]{64}$/, 'the database does not say which salt sealed it');

			// A restore of heddohon.db that left the salt behind.
			rmSync(join(kept, 'crypto-salt'));
			let again = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir: kept, healthy: false });
			client.base = again.url;
			try {
				assert.equal((await client.request('/api/settings')).status, 500);
				// Signing in again would seal the credential with a salt the database
				// was not sealed with.
				assert.equal((await new Client(again.url).signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 500);
				assert.equal((await (await fetch(`${again.url}/healthz`)).json()).status, 'misconfigured');
				assert.equal(existsSync(join(kept, 'crypto-salt')), false, 'a new salt was made in place of the lost one');
				assert.match(again.output(), /crypto-salt is missing/);
			} finally {
				await again.stop({ keepData: true });
			}
			assert.equal((await saltRow(kept)), recorded, 'the record of the salt was changed');

			// Another install's salt in its place is refused as well.
			writeFileSync(join(kept, 'crypto-salt'), `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
			again = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir: kept, healthy: false });
			client.base = again.url;
			try {
				assert.equal((await client.request('/api/settings')).status, 500);
			} finally {
				await again.stop({ keepData: true });
			}

			// The right one put back, everything opens as it did.
			writeFileSync(join(kept, 'crypto-salt'), salt, { mode: 0o600 });
			again = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir: kept });
			client.base = again.url;
			try {
				assert.equal((await client.request('/api/settings')).status, 200, 'the restored salt does not open the session');
				assert.equal(
					(await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar1', part: 'first' })).status,
					200,
					'the restored salt does not open the credential'
				);
			} finally {
				await again.stop();
			}
		} finally {
			await app.stop();
			if (kept) rmSync(kept, { recursive: true, force: true });
		}
	});

	/*
	 * PostgreSQL holds the accounts, and the data directory holds neither them
	 * nor setup.json. Run with HH_E2E_POSTGRES_URL pointing at an empty
	 * database the test may use; skipped without it.
	 */
	test('a PostgreSQL install from before the salt keeps the constant one', { skip: !process.env.HH_E2E_POSTGRES_URL }, async () => {
		const pgEnv = { HEDDOHON_DATABASE_URL: process.env.HH_E2E_POSTGRES_URL };
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: pgEnv });
		const client = new Client(app.url);
		let kept = null;
		const { default: pg } = await import('pg');
		const pool = new pg.Pool({ connectionString: process.env.HH_E2E_POSTGRES_URL, options: '-c search_path=heddohon' });
		try {
			assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			const salt = readFileSync(join(app.dataDir, 'crypto-salt'), 'utf8').trim();
			const token = client.cookies.get('heddohon_session');
			await app.stop({ keepData: true });
			kept = app.dataDir;

			// What that build held, as in the SQLite test above, with no record of
			// the salt and nothing of it in the data directory.
			for (const account of (await pool.query('SELECT id, credential FROM accounts')).rows) {
				const plain = openWith(installKey(salt, 'credential'), account.credential);
				await pool.query('UPDATE accounts SET credential = $1 WHERE id = $2', [sealWith(constantKey('credential'), plain), account.id]);
			}
			const moved = await pool.query('UPDATE sessions SET token_digest = $1 WHERE token_digest = $2', [
				digestWith(constantKey('session'), token),
				digestWith(installKey(salt, 'session'), token)
			]);
			assert.equal(moved.rowCount, 1);
			await pool.query("DELETE FROM meta WHERE key = 'key_salt'");
			rmSync(join(kept, 'crypto-salt'));

			const again = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: pgEnv, dataDir: kept });
			client.base = again.url;
			try {
				assert.equal((await client.request('/api/settings')).status, 200, 'the stored session no longer opens');
				assert.equal(
					(await client.json('/api/tracks', 'POST', { source: 'artist', id: 'ar1', part: 'first' })).status,
					200,
					'the credential sealed by the earlier build no longer opens'
				);
				assert.equal(existsSync(join(kept, 'crypto-salt')), false, 'a salt was made for an install that predates it');
			} finally {
				await again.stop();
			}
			const row = await pool.query("SELECT value FROM meta WHERE key = 'key_salt'");
			assert.equal(row.rows[0]?.value, 'constant');
		} finally {
			await app.stop();
			if (kept) rmSync(kept, { recursive: true, force: true });
			await pool.query('DROP SCHEMA IF EXISTS heddohon CASCADE').catch(() => {});
			await pool.end();
		}
	});

	test('a salt that cannot be read is not replaced by a new one', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-salt-'));
		try {
			writeFileSync(join(dir, 'crypto-salt'), 'not a salt\n');
			const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir: dir, healthy: false });
			try {
				// A presented session is digested before anything is read, so this is
				// the first derivation, and it has to fail rather than pick a new salt.
				const response = await new Client(app.url).request('/api/settings', {
					headers: { cookie: 'heddohon_session=nonsense' }
				});
				assert.equal(response.status, 500);
				assert.equal(readFileSync(join(dir, 'crypto-salt'), 'utf8'), 'not a salt\n', 'the bad salt was overwritten');
			} finally {
				await app.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('a backup of the database', () => {
	// The session tests above end every older session of the account, the shared
	// client's among them.
	before(async () => {
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});

	function unzip(bytes) {
		const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
		assert.ok(end >= 0, 'the archive has no end record');
		const count = bytes.readUInt16LE(end + 10);
		let at = bytes.readUInt32LE(end + 16);
		const files = new Map();
		for (let i = 0; i < count; i++) {
			assert.equal(bytes.readUInt32LE(at), 0x02014b50, 'not a directory entry');
			const packed = bytes.readUInt32LE(at + 20);
			const size = bytes.readUInt32LE(at + 24);
			const nameLength = bytes.readUInt16LE(at + 28);
			const local = bytes.readUInt32LE(at + 42);
			const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
			assert.equal(bytes.readUInt32LE(local), 0x04034b50, 'not a file header');
			const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
			const data = inflateRawSync(bytes.subarray(start, start + packed));
			assert.equal(data.length, size, `${name} is not the length the archive gives`);
			assert.equal(crc32(data), bytes.readUInt32LE(at + 16), `${name} does not match its checksum`);
			files.set(name, data);
			at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
		}
		return files;
	}

	/** Asks for a backup as the signed-in administrator and opens it. */
	async function backup() {
		const response = await user.request('/api/backup', { method: 'POST' });
		assert.equal(response.status, 200, explain('the backup was refused'));
		return { response, files: unzip(Buffer.from(await response.arrayBuffer())) };
	}

	test('is refused to nobody signed in, to another origin, and to an account that is not an administrator', async () => {
		assert.equal((await new Client(app.url).request('/api/backup', { method: 'POST' })).status, 401);
		assert.equal((await user.request('/api/backup', { method: 'POST', origin: 'https://evil.example' })).status, 403);
		assert.equal((await user.request('/api/backup')).status, 405, 'a GET is outside the origin check');

		subsonic.state.admin = false;
		try {
			const refused = await user.request('/api/backup', { method: 'POST' });
			assert.equal(refused.status, 403);
			assert.doesNotMatch(refused.headers.get('content-type') ?? '', /zip/);
			assert.doesNotMatch((await user.page('/settings?tab=storage')).html, /Database backup/);
		} finally {
			subsonic.state.admin = true;
		}
		assert.match((await user.page('/settings?tab=storage')).html, /Database backup/);
	});

	test('holds the database in one file, without the sign-ins, and leaves nothing behind', async () => {
		const { default: Database } = await import('better-sqlite3');
		const before = await (await user.request('/api/settings')).json();
		await user.json('/api/settings', 'PATCH', { gridSize: 'compact' });
		// A token, as one is kept: this app has the MCP endpoint off, so none can be made here.
		const live = new Database(join(app.dataDir, 'heddohon.db'));
		const owner = live.prepare("SELECT id FROM accounts WHERE username = 'testuser'").get().id;
		live.prepare("INSERT INTO mcp_tokens (id, token_digest, account_id, name, writes, created_at) VALUES ('backup-token', 'digest', ?, 'Backup', 1, 0)").run(owner);
		try {
			const { response, files } = await backup();
			assert.equal(response.headers.get('content-type'), 'application/zip');
			assert.equal(response.headers.get('cache-control'), 'private, no-store');
			assert.match(
				response.headers.get('content-disposition') ?? '',
				/^attachment; filename="heddohon-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.zip"$/
			);
			assert.deepEqual([...files.keys()], ['heddohon.db', 'crypto-salt', 'backup.json', 'README.txt']);

			const dir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-backup-'));
			writeFileSync(join(dir, 'heddohon.db'), files.get('heddohon.db'));
			const copy = new Database(join(dir, 'heddohon.db'), { readonly: true });
			try {
				const rows = (table) => copy.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
				assert.equal(copy.pragma('journal_mode', { simple: true }), 'delete', 'the copy needs a file beside it');
				assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
				assert.equal(rows('sessions'), 0, 'sign-ins are in the copy');
				assert.equal(rows('login_attempts'), 0);
				assert.equal(rows('mcp_tokens'), 0, 'MCP tokens are in the copy');
				const account = copy.prepare("SELECT id, credential FROM accounts WHERE backend = 'subsonic' AND username = 'testuser'").get();
				assert.ok(account, 'the account is not in the copy');
				assert.doesNotMatch(account.credential, /testpass/, 'the credential is not sealed');
				const saved = JSON.parse(copy.prepare('SELECT data FROM settings WHERE account_id = ?').get(account.id).data);
				assert.equal(saved.gridSize, 'compact');

				const manifest = JSON.parse(files.get('backup.json').toString());
				assert.equal(manifest.from, 'sqlite');
				assert.deepEqual(manifest.leftOut, ['sessions', 'mcp_tokens', 'login_attempts']);
				assert.equal(manifest.tables.accounts, rows('accounts'));
				assert.equal(manifest.tables.plays, rows('plays'));
			} finally {
				copy.close();
			}

			const readme = files.get('README.txt').toString();
			assert.match(readme, /HEDDOHON_SECRET/);
			assert.doesNotMatch(readme + files.get('backup.json'), /e2e-secret/, 'the secret is in the archive');

			assert.deepEqual(readdirSync(app.dataDir).filter((name) => name.startsWith('backup-')), [], 'the working copy was left in the data directory');
			assert.equal((await user.request('/api/settings')).status, 200, 'making a backup signed the account out');
			assert.match(app.output(), /backup-made/, 'the log does not say a backup was made');
		} finally {
			await user.json('/api/settings', 'PATCH', { gridSize: before.gridSize });
			live.prepare("DELETE FROM mcp_tokens WHERE id = 'backup-token'").run();
			live.close();
		}
	});

	test('one is made at a time, and a second is told to wait', async () => {
		const answers = await Promise.all(Array.from({ length: 4 }, () => user.request('/api/backup', { method: 'POST' })));
		for (const answer of answers) {
			assert.ok(answer.status === 200 || answer.status === 429, `a backup was answered ${answer.status}`);
			if (answer.status === 429) assert.equal(answer.headers.get('retry-after'), '5');
			await answer.arrayBuffer();
		}
		assert.ok(answers.some((answer) => answer.status === 200), 'none of four requests at once was answered');
	});

	/*
	 * The restore the archive's README gives for SQLite: the file in an empty
	 * data directory, and the same secret (the harness gives every app one).
	 */
	test('restores: the file in a data directory is the server it came from, and everyone signs in once', async () => {
		const before = await (await user.request('/api/settings')).json();
		await user.json('/api/settings', 'PATCH', { gridSize: 'compact' });
		let restored;
		try {
			const { files } = await backup();
			const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-restore-'));
			writeFileSync(join(dataDir, 'heddohon.db'), files.get('heddohon.db'));
			// Both, as the archive's README says: without the salt the restored
			// server refuses to start (the key salt tests above).
			writeFileSync(join(dataDir, 'crypto-salt'), files.get('crypto-salt'), { mode: 0o600 });
			restored = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir });

			// The session that made the backup is not in it.
			const carried = new Client(restored.url);
			for (const [name, value] of user.cookies) carried.cookies.set(name, value);
			assert.equal((await carried.request('/api/settings')).status, 401, 'a sign-in from before the backup works on the restored server');

			const client = new Client(restored.url);
			const signIn = await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal(signIn.status, 303, restored.output());
			assert.equal((await (await client.request('/api/settings')).json()).gridSize, 'compact', 'the settings did not come back');
			// The credential opened with the secret: a page that reads the library.
			assert.equal((await client.page('/albums')).response.status, 200, restored.output());
		} finally {
			await restored?.stop();
			await user.json('/api/settings', 'PATCH', { gridSize: before.gridSize });
		}
	});
});

describe('the security review of 2026-09-28', () => {
	// The session tests above end every older session of the account, the shared
	// client's among them.
	before(async () => {
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});

	const share = async (body, client = user) => {
		const response = await client.json('/api/shares', 'POST', body);
		return { status: response.status, body: response.ok ? await response.json() : null };
	};
	const withdraw = (id) => user.request(`/api/shares/${id}`, { method: 'DELETE' });

	test('a link reads its album from the music server once while it is held', async () => {
		const made = await share({ kind: 'album', id: 'al6', days: 1 });
		assert.equal(made.status, 200, explain('album link failed'));
		subsonic.calls.reset();
		const visitor = new Client(app.url);
		await visitor.page(made.body.path);
		for (let i = 0; i < 5; i++) {
			assert.equal((await visitor.request(`${made.body.path}/stream/${i % 2}`, { method: 'HEAD' })).status, 200);
			assert.equal((await visitor.request(`${made.body.path}/cover/${i % 2}`)).status, 200);
		}
		assert.equal(subsonic.calls.get('getAlbum'), 1);
		await withdraw(made.body.id);
	});

	test('a playlist edited here reaches its link at once', async () => {
		const made = await share({ kind: 'playlist', id: 'pl1' });
		assert.equal(made.status, 200, explain('playlist link failed'));
		const visitor = new Client(app.url);
		const order = (html) => html.indexOf('>Song 2a<') < html.indexOf('>Song 1a<');
		subsonic.state.playlistEntries = ['s1a', 's2a'];
		try {
			assert.equal(order((await visitor.page(made.body.path)).html), false);
			const moved = await user.json('/api/playlists/pl1/tracks', 'PATCH', { from: 0, to: 1, songId: 's1a', count: 2 });
			assert.equal(moved.status, 200, explain('move failed'));
			assert.equal(order((await visitor.page(made.body.path)).html), true, 'the link served the old order');
		} finally {
			subsonic.state.playlistEntries = ['s1a', 's2a'];
			await withdraw(made.body.id);
		}
	});

	test('a link withdrawn while its track is being looked up does not play it', async () => {
		const made = await share({ kind: 'album', id: 'al7', days: 1 });
		subsonic.state.delays.set('getAlbum', 1500);
		try {
			const pending = new Client(app.url).request(`${made.body.path}/stream/0`);
			await new Promise((done) => setTimeout(done, 300));
			assert.equal((await withdraw(made.body.id)).status, 200);
			const response = await pending;
			assert.equal(response.status, 404, 'the track played after the link was withdrawn');
		} finally {
			subsonic.state.delays.clear();
		}
	});

	test('a link to a playlist the account does not own is refused', async () => {
		subsonic.state.playlistOwner = 'someone-else';
		try {
			assert.equal((await share({ kind: 'playlist', id: 'pl1' })).status, 403);
		} finally {
			subsonic.state.playlistOwner = null;
		}
	});

	test('on Jellyfin a link is only made to an item of its kind', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		assert.equal((await share({ kind: 'album', id: 'jpl' }, client)).status, 404, 'an album link to a playlist');
		assert.equal((await share({ kind: 'song', id: 'b1' }, client)).status, 404, 'a song link to an album');
		const album = await share({ kind: 'album', id: 'b1' }, client);
		assert.equal(album.status, 200, explain('album link on Jellyfin failed'));
		await client.request(`/api/shares/${album.body.id}`, { method: 'DELETE' });
	});

	test('on Jellyfin an artist id that names no artist reads nothing', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		jellyfin.calls.reset();
		const response = await client.json('/api/tracks', 'POST', { source: 'artist', id: 'x' });
		assert.equal(response.status, 404);
		assert.equal(jellyfin.calls.get('GET /Items MusicAlbum'), 0, 'the albums were listed without a filter');
		assert.equal((await client.json('/api/tracks', 'POST', { source: 'artist', id: 'a2' })).status, 200);
	});

	test('a playlist with entries the server leaves out of its list is not rewritten', async () => {
		subsonic.state.playlistEntries = ['s1a', 's2a'];
		subsonic.state.hiddenEntries = 1;
		try {
			const response = await user.json('/api/playlists/pl1/tracks', 'PATCH', { from: 0, to: 1, songId: 's1a', count: 2 });
			assert.equal(response.status, 409);
			assert.deepEqual(subsonic.state.playlistEntries, ['s1a', 's2a'], 'the playlist was rewritten');
		} finally {
			subsonic.state.hiddenEntries = 0;
		}
	});

	test("the music server's own error text stays in the log", async () => {
		const response = await user.json('/api/tracks', 'POST', { source: 'album', id: 'broken' });
		assert.equal(response.status, 502);
		assert.ok(!(await response.text()).includes('navidrome.db'), 'the upstream text reached the browser');
		assert.match((await user.page('/albums/broken')).html, /Something went wrong|music server/);
		assert.ok(!(await user.page('/albums/broken')).html.includes('navidrome.db'));
	});

	test('an id of 256 characters or more is refused before the music server is asked', async () => {
		subsonic.calls.reset();
		assert.equal((await user.request(`/albums/${'a'.repeat(300)}`, { headers: { accept: 'text/html' } })).status, 404);
		assert.equal((await user.request(`/api/lyrics/${'a'.repeat(300)}`)).status, 404);
		assert.equal(subsonic.calls.get('getAlbum'), 0);
	});

	test('files served from disk carry the hardening headers', async () => {
		const anonymous = new Client(app.url);
		for (const path of ['/offline.html', '/offline.js', '/service-worker.js', '/_app/version.json']) {
			const response = await anonymous.request(path);
			assert.equal(response.status, 200, path);
			assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
			assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN', path);
			assert.match(response.headers.get('strict-transport-security') ?? '', /max-age/, path);
		}
		const page = await anonymous.request('/offline.html');
		assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
	});

	test("every response is marked as Heddohon's, for the offline page to tell it from a proxy's", async () => {
		const anonymous = new Client(app.url);
		for (const path of ['/login', '/offline.js', '/healthz', '/api/settings', '/nowhere']) {
			assert.equal((await anonymous.request(path)).headers.get('x-heddohon'), '1', path);
		}
	});

	test('signing out deletes the cookie as it was set', async () => {
		const client = new Client(app.url);
		await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		const response = await client.request('/logout', { method: 'POST', headers: { accept: 'text/html' } });
		const bare = response.headers.getSetCookie().find((line) => line.startsWith('heddohon_session='));
		assert.ok(bare, 'the cookie was not deleted');
		assert.doesNotMatch(bare, /;\s*Secure/i, 'a plain-http deletion marked Secure is ignored by the browser');
	});

	test('an account holds at most 50 sessions', async () => {
		const separate = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
		try {
			let last;
			for (let i = 0; i < 55; i++) {
				last = new Client(separate.url);
				assert.equal((await last.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			}
			const { html } = await last.page('/settings');
			assert.match(html, /Show all 50</, separate.output());
			const count = html.match(/<li class="session[\s"]/g)?.length;
			assert.equal(count, 5, separate.output());
		} finally {
			await separate.stop();
		}
	});

	test('a share token after stray characters is still taken out of the log', async () => {
		const logged = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_LOG_LEVEL: 'debug' } });
		try {
			const token = 'A'.repeat(20) + 'b'.repeat(23);
			const visitor = new Client(logged.url);
			for (const path of [`/share/%20${token}/stream/0`, `/share//${token}`, `/share/%22${token}`]) {
				await visitor.request(path);
			}
			assert.ok(!logged.output().includes(token), 'a token reached the log');
		} finally {
			await logged.stop();
		}
	});

	test('an unreachable music server is not named to the browser', async () => {
		const unreachable = await startApp({ subsonicUrl: 'http://127.0.0.1:9', jellyfinUrl: jellyfin.url });
		try {
			const client = new Client(unreachable.url);
			const response = await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const html = await response.text();
			assert.ok(!html.includes('127.0.0.1:9') && !html.includes('ECONNREFUSED'), html.slice(0, 400));
		} finally {
			await unreachable.stop();
		}
	});

	test('ending a session stops the audio it is receiving', async () => {
		const agent = (ua) => ({ 'user-agent': ua, 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' });
		const signed = async (ua) => {
			const client = new Client(app.url);
			const response = await client.request('/login', {
				method: 'POST',
				headers: agent(ua),
				body: new URLSearchParams({ username: 'testuser', password: 'testpass', backend: 'subsonic', next: '/' }).toString()
			});
			assert.equal(response.status, 303);
			return client;
		};
		const offered = async (client) =>
			[...(await client.page('/settings')).html.matchAll(/name="handle" value="([0-9a-f]{16})"/g)].map((m) => m[1]);

		subsonic.state.audio = { type: 'audio/flac', body: Buffer.alloc(200_000, 7) };
		// Half the file at once and the rest 1.5s later; the mock holds back only
		// where it ignores ranges.
		subsonic.state.ignoreRange = true;
		subsonic.state.streamSlowMs = 1500;
		try {
			const phone = await signed('Mozilla/5.0 (Android 15; Mobile; rv:143.0) Gecko/143.0 Firefox/143.0');
			const laptop = await signed('Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0');
			const phoneSees = new Set(await offered(phone));
			const target = (await offered(laptop)).find((handle) => !phoneSees.has(handle));
			assert.ok(target, 'no handle for the phone');

			const response = await phone.request('/api/stream/s1a?mode=raw');
			assert.equal(response.status, 200);
			const reader = response.body.getReader();
			let received = (await reader.read()).value?.byteLength ?? 0;

			const ended = await laptop.request('/settings?/endSession', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
				body: new URLSearchParams({ handle: target }).toString()
			});
			assert.equal((await ended.json()).type, 'success');

			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					received += value.byteLength;
				}
			} catch {
				// Cut mid-body, which is the point.
			}
			assert.ok(received < 200_000, `the whole file arrived after the session ended (${received} bytes)`);
			await laptop.request('/logout', { method: 'POST' });
		} finally {
			subsonic.state.audio = null;
			subsonic.state.ignoreRange = false;
			subsonic.state.streamSlowMs = 0;
		}
	});
});

describe('the security review of 2026-09-29', () => {
	test('a music server that stalls mid-answer is given up on', async () => {
		const bounded = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: { HEDDOHON_UPSTREAM_TIMEOUT_MS: '1000' }
		});
		const client = new Client(bounded.url);
		await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		subsonic.state.stalled.add('getAlbum');
		try {
			const started = Date.now();
			const response = await client.json('/api/tracks', 'POST', { source: 'album', id: 'al1' });
			assert.equal(response.status, 502, bounded.output());
			assert.ok(Date.now() - started < 5000, `answered after ${Date.now() - started}ms`);
		} finally {
			subsonic.state.stalled.clear();
			await bounded.stop();
		}
	});

	/*
	 * A forwarding header the operator did not name is not read, and its
	 * presence changes nothing: taken as a sign of a proxy, it once let a client
	 * reaching the server directly leave the sign-in backstop per address.
	 */
	test('a forwarding header ADDRESS_HEADER does not name is ignored, and the log says to set it', async () => {
		const attempt = (i, headers) =>
			new Client(app.url).request('/login', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', ...headers },
				body: new URLSearchParams({ username: `forwarded${i}`, password: 'wrong', backend: 'subsonic', next: '/' }).toString()
			});
		const response = await attempt(0, { 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '198.51.100.7', forwarded: 'for=198.51.100.7' });
		assert.notEqual(response.status, 500, explain('a forwarding header broke the sign-in'));
		assert.match(app.output(), /address-header-unset/);
		assert.doesNotMatch(app.output(), /198\.51\.100\.7/, 'the address in the header was read');
	});

	test('a listen-together link takes four streams from one visitor\'s address', async () => {
		const proxied = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: { ADDRESS_HEADER: 'x-real-ip' }
		});
		// With ADDRESS_HEADER set, a request without the header has no address and is refused.
		const hostClient = new Client(proxied.url);
		const request = hostClient.request.bind(hostClient);
		hostClient.request = (path, options = {}) => request(path, { ...options, headers: { 'x-real-ip': '198.51.100.1', ...(options.headers ?? {}) } });
		const open = [];
		try {
			await hostClient.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const { party } = await (await hostClient.json('/api/together', 'POST', {})).json();
			const stream = async (address) => {
				const controller = new AbortController();
				const response = await fetch(`${proxied.url}${party.url}/events`, { headers: { 'x-real-ip': address }, signal: controller.signal });
				open.push(controller);
				return response.status;
			};
			for (let i = 0; i < 4; i++) assert.equal(await stream('203.0.113.5'), 200, `stream ${i + 1} was refused`);
			assert.equal(await stream('203.0.113.5'), 404, 'a fifth stream from one address was let in');
			assert.equal(await stream('203.0.113.6'), 200, 'another address was refused');
			// An IPv6 address by its /64, the block routed to one customer.
			for (let i = 1; i <= 4; i++) assert.equal(await stream(`2001:db8:1:2::${i}`), 200, `IPv6 stream ${i} was refused`);
			assert.equal(await stream('2001:db8:1:2:ffff::1'), 404, 'a fifth address of one /64 was let in');
			assert.equal(await stream('2001:db8:1:3::1'), 200, 'the next /64 was refused');
		} finally {
			for (const controller of open) controller.abort();
			await proxied.stop();
		}
	});

	test('sign-in attempts from one IPv6 /64 share one address counter', async () => {
		const proxied = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: { ADDRESS_HEADER: 'x-real-ip' }
		});
		const attempt = (address, i) =>
			new Client(proxied.url).request('/login', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', 'x-real-ip': address },
				body: new URLSearchParams({ username: `spray${i}`, password: 'wrong', backend: 'subsonic', next: '/' }).toString()
			});
		try {
			for (let i = 0; i < 60; i++) {
				const response = await attempt(`2001:db8:1:2::${(i + 1).toString(16)}`, i);
				assert.notEqual(response.status, 429, `attempt ${i + 1} was throttled`);
			}
			assert.equal((await attempt('2001:db8:1:2:ffff::1', 60)).status, 429, proxied.output());
			assert.notEqual((await attempt('2001:db8:1:3::1', 61)).status, 429, 'the next /64 was throttled');
		} finally {
			await proxied.stop();
		}
	});

	test("SvelteKit's own error page carries a policy", async () => {
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		const response = await user.request('/api/lyrics/zzz', { headers: { accept: 'text/html' } });
		assert.equal(response.status, 404);
		assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
		assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
	});
});
describe('headphone corrections from AutoEq', () => {
	let autoeq;
	let on;
	let listener;

	before(async () => {
		autoeq = await startAutoEq();
		on = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: { HEDDOHON_AUTOEQ: 'true', HEDDOHON_AUTOEQ_URL: autoeq.url }
		});
		listener = new Client(on.url);
		await listener.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
	});

	after(async () => {
		await on?.stop();
		await autoeq?.close();
	});

	const search = async (query, client = listener) => {
		const response = await client.request(`/api/autoeq?q=${encodeURIComponent(query)}`);
		return { status: response.status, results: response.ok ? (await response.json()).results : null };
	};
	const profile = (id, client = listener) => client.request(`/api/autoeq/profile?id=${encodeURIComponent(id)}`);

	test('is off unless asked for', async () => {
		const off = new Client(app.url);
		await off.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		assert.equal((await search('hd 650', off)).status, 404);
		assert.equal((await profile('oratory1990/over-ear/Sennheiser HD 650', off)).status, 404);
	});

	test('needs a session', async () => {
		assert.equal((await search('hd 650', new Client(on.url))).status, 401);
	});

	test('a search finds each measurement of a headphone, and reads the index once', async () => {
		// The index holds a line of 400 KB that is not an entry. Read as one, it held the process for minutes.
		const started = Date.now();
		const found = await search('hd 650');
		assert.equal(found.status, 200);
		assert.ok(Date.now() - started < 5000, `the index was read in ${Date.now() - started} ms`);
		assert.deepEqual(
			found.results.map((entry) => [entry.id, entry.source, entry.rig]),
			[
				['oratory1990/over-ear/Sennheiser HD 650', 'oratory1990', null],
				['crinacle/GRAS 43AG-7 over-ear/Sennheiser HD 650', 'crinacle', 'GRAS 43AG-7'],
				['crinacle/GRAS 43AG-7 over-ear/Sennheiser HD 650 (2020)', 'crinacle', 'GRAS 43AG-7']
			]
		);
		assert.deepEqual((await search('aero anc')).results.map((entry) => entry.name), ['1MORE Aero (ANC Off)']);
		assert.deepEqual((await search('climber')).results, [], 'a path that climbs out of the directory is not listed');
		assert.deepEqual((await search('h')).results, [], 'one letter is not searched for');
		assert.equal(autoeq.calls.get('index'), 1);
	});

	test('a profile comes back as numbers, and is fetched once', async () => {
		autoeq.calls.reset();
		const response = await profile('oratory1990/over-ear/Sennheiser HD 650');
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), {
			id: 'oratory1990/over-ear/Sennheiser HD 650',
			name: 'Sennheiser HD 650',
			source: 'oratory1990',
			preamp: -6.1,
			filters: [
				{ type: 'lowshelf', frequency: 105, gain: 6.4, q: 0.7 },
				{ type: 'peaking', frequency: 8800, gain: 5.1, q: 1.42 },
				{ type: 'peaking', frequency: 118, gain: -3.1, q: 0.5 },
				{ type: 'highshelf', frequency: 10000, gain: -2.1, q: 0.7 }
			]
		});
		assert.equal((await profile('oratory1990/over-ear/Sennheiser HD 650')).status, 200);
		assert.equal(autoeq.calls.get('profile'), 1);
	});

	test('an id the index does not list is never asked for upstream', async () => {
		autoeq.calls.reset();
		for (const id of ['../../secret/Climber', 'oratory1990/over-ear/Nothing', 'oratory1990/over-ear/Sennheiser HD 650/../x']) {
			assert.equal((await profile(id)).status, 404, id);
		}
		assert.equal(autoeq.calls.get('profile'), 0);
	});

	test('a profile whose file is missing answers 502', async () => {
		assert.equal((await profile('crinacle/GRAS 43AG-7 over-ear/Sennheiser HD 650')).status, 502);
	});

	test('a restart reads the index from the data directory, and a failed fetch leaves it in use', async () => {
		// A data directory of its own with the index the first app stored: two
		// processes do not share a database.
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-'));
		const file = join(dataDir, 'autoeq-index.json');
		copyFileSync(join(on.dataDir, 'autoeq-index.json'), file);
		const stored = JSON.parse(readFileSync(file, 'utf8'));
		assert.equal(stored.etag, '"v1"');
		autoeq.calls.reset();
		const again = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			dataDir,
			env: { HEDDOHON_AUTOEQ: 'true', HEDDOHON_AUTOEQ_URL: autoeq.url }
		});
		try {
			const client = new Client(again.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal((await search('hd 650', client)).results.length, 3);
			assert.equal(autoeq.calls.get('index') + autoeq.calls.get('index304'), 0, 'a day has not passed');
		} finally {
			await again.stop();
		}

		// A day on, by the date in the file: the server asks with the ETag it kept.
		// Stopping an app removes its data directory, so it is made again each time.
		for (const [down, expected] of [
			[false, { index304: 1, results: 3 }],
			[true, { index304: 0, results: 3 }]
		]) {
			mkdirSync(dataDir, { recursive: true });
			writeFileSync(file, JSON.stringify({ ...stored, fetchedAt: Date.now() - 25 * 60 * 60 * 1000 }));
			autoeq.calls.reset();
			autoeq.state.down = down;
			const aged = await startApp({
				subsonicUrl: subsonic.url,
				jellyfinUrl: jellyfin.url,
				dataDir,
				env: { HEDDOHON_AUTOEQ: 'true', HEDDOHON_AUTOEQ_URL: autoeq.url }
			});
			try {
				const client = new Client(aged.url);
				await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
				assert.equal((await search('hd 650', client)).results.length, expected.results, `down=${down}`);
				assert.equal(autoeq.calls.get('index304'), expected.index304, `down=${down}`);
				assert.equal(autoeq.calls.get('index'), 0);
			} finally {
				autoeq.state.down = false;
				await aged.stop();
			}
		}
	});
});

describe('new releases', () => {
	let musicbrainz;
	let on;

	before(async () => {
		musicbrainz = await startMusicBrainz();
		on = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: { HEDDOHON_NEW_RELEASES: 'true', HEDDOHON_MUSICBRAINZ_URL: musicbrainz.url }
		});
	});

	after(async () => {
		await on?.stop();
		await musicbrainz?.close();
	});

	/**
	 * What the home page's data says of the shelf: its releases' groups, in
	 * order. Streamed, so drawn in the browser and not in the server's HTML.
	 */
	const shelf = async (client) => [...(await (await client.request('/__data.json')).text()).matchAll(/release-group\/([\w-]+)/g)].map((m) => m[1]);

	test('is off unless the server allows it, and then until an account turns it on', async () => {
		assert.doesNotMatch((await user.page('/settings?tab=history')).html, /New releases on the home page/);
		const listener = new Client(on.url);
		await listener.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		assert.match((await listener.page('/settings?tab=history')).html, /New releases on the home page/);
		for (const songId of ['s3a', 's3b', 's0a']) {
			await listener.json('/api/playback', 'POST', { songId, event: 'stop', position: 100, completed: true });
		}
		assert.deepEqual(await shelf(listener), []);
		assert.equal(musicbrainz.requests.length, 0, 'MusicBrainz was asked for an account that had not turned the shelf on');
	});

	test('lists the recent and announced albums of the artists played most that the library lacks, made as the shelf is turned on', async () => {
		const listener = new Client(on.url);
		await listener.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		assert.equal((await listener.json('/api/settings', 'PATCH', { newReleases: true })).status, 200);

		// Made from the moment it is turned on, without a visit to the home page:
		// three requests a second apart. The first visit then waits for nothing.
		for (let wait = 0; wait < 20 && musicbrainz.requests.length < 3; wait++) await new Promise((done) => setTimeout(done, 250));
		await new Promise((done) => setTimeout(done, 300));
		const started = Date.now();
		const found = await shelf(listener);
		assert.ok(Date.now() - started < 2000, `the first visit took ${Date.now() - started}ms`);
		// The announced EP first, then the album out 20 days ago; not the one the
		// library has, the live one, the old one or the single. And not the group
		// MusicBrainz gave without an id: its id goes into the shelf's link.
		assert.deepEqual(found, ['33333333-3333-4333-8333-000000000001', 'a10c0000-0000-4000-8000-000000000001']);
		assert.ok(!found.includes('rg-not-an-id'), 'a release group with no MusicBrainz id was listed');

		// Artist 0000's id came from the music server; only Artist 0003 was searched for.
		const searches = musicbrainz.requests.filter((request) => request.path === '/ws/2/artist');
		assert.deepEqual(searches.map((request) => request.query.query), ['artist:"Artist 0003"']);
		for (const request of musicbrainz.requests) assert.match(request.agent, /^Heddohon\/\S+ \( https:\/\/github\.com\/zorcerer\/heddohon \)$/);
		const gaps = musicbrainz.requests.slice(1).map((request, i) => request.at - musicbrainz.requests[i].at);
		assert.ok(gaps.every((gap) => gap >= 1000), `requests ${gaps.join(', ')}ms apart`);

		const asked = musicbrainz.requests.length;
		assert.deepEqual(await shelf(listener), ['33333333-3333-4333-8333-000000000001', 'a10c0000-0000-4000-8000-000000000001']);
		assert.equal(musicbrainz.requests.length, asked, 'the shelf was not held');
	});

	test('is kept across a restart, and a day-old shelf is shown at once while a new one is made', async () => {
		const file = join(on.dataDir, 'new-releases.json');
		for (let wait = 0; wait < 40 && !existsSync(file); wait++) await new Promise((done) => setTimeout(done, 250));
		const kept = JSON.parse(readFileSync(file, 'utf8'));
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(kept.shelves.length, 1);
		// Made two days ago, as far as the next start can tell.
		const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
		kept.shelves[0][1] = twoDaysAgo;
		writeFileSync(file, JSON.stringify(kept));

		await on.stop({ keepData: true });
		on = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			dataDir: on.dataDir,
			env: { HEDDOHON_NEW_RELEASES: 'true', HEDDOHON_MUSICBRAINZ_URL: musicbrainz.url }
		});
		const asked = musicbrainz.requests.length;
		const listener = new Client(on.url);
		await listener.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		const started = Date.now();
		assert.deepEqual(await shelf(listener), ['33333333-3333-4333-8333-000000000001', 'a10c0000-0000-4000-8000-000000000001']);
		assert.ok(Date.now() - started < 2000, `the visit after a restart took ${Date.now() - started}ms`);
		// What MusicBrainz said is kept too: the new shelf asked it nothing.
		for (let wait = 0; wait < 40 && JSON.parse(readFileSync(file, 'utf8')).shelves[0][1] === twoDaysAgo; wait++) {
			await new Promise((done) => setTimeout(done, 250));
		}
		assert.ok(JSON.parse(readFileSync(file, 'utf8')).shelves[0][1] > twoDaysAgo, 'no new shelf was made behind the old one');
		assert.equal(musicbrainz.requests.length, asked, 'MusicBrainz was asked again after a restart');
	});
});

describe('optional features', () => {
	async function action(client, name, fields = {}) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: new URLSearchParams(fields).toString()
		});
		const result = await response.json();
		const data = result.data ? JSON.parse(result.data) : null;
		const values = data ? Object.fromEntries(Object.entries(data[0]).map(([k, i]) => [k, data[i]])) : {};
		return { type: result.type, status: result.status, ...values };
	}
	/** Each switch on the Features tab, by name, with whether it is on and whether it can be changed. */
	const switches = async (client) => {
		const html = (await client.page('/settings?tab=features')).html;
		const section = html.split('id="features"')[1]?.split('</section>')[0] ?? '';
		return Object.fromEntries(
			[...section.matchAll(/<button\b(?=[^>]*\bid="switch-([a-zA-Z]+)")([^>]*)>/g)].map(([, name, rest]) => [
				name,
				`${/aria-checked="true"/.test(rest) ? 'on' : 'off'}${/aria-disabled="true"/.test(rest) ? ', locked' : ''}`
			])
		);
	};
	/** The titles of the features the home page's data tells of. */
	const notice = async (client) => {
		const data = await (await client.request('/__data.json')).text();
		return ['New releases from MusicBrainz', 'Lyrics from LRCLIB', 'Headphone corrections from AutoEq', 'Plays sent to Discord', 'Discord covers from this server', 'Plays sent to ListenBrainz', 'AI assistants (MCP)', 'Guests in listening together'].filter((title) => data.includes(title));
	};

	test('an administrator switches each under Settings, Features, where the environment does not set it', async () => {
		await asFreshAccount('featureadmin', async (client) => {
			assert.deepEqual(await switches(client), {
				newReleases: 'off',
				lrclib: 'off',
				autoeq: 'off',
				discord: 'off',
				discordCovers: 'off',
				listenbrainz: 'off',
				mcp: 'off',
				analysis: 'off',
				karaoke: 'off',
				// The one on until switched off.
				profiles: 'on',
				togetherGuests: 'off'
			});
			try {
				assert.equal((await action(client, 'saveFeatures', { newReleases: 'on', mcp: 'on' })).type, 'success');
				assert.equal((await switches(client)).newReleases, 'on');
				assert.equal((await switches(client)).mcp, 'on');
				// Taken at once: the account's own switch for the shelf is offered now.
				assert.match((await client.page('/settings?tab=history')).html, /New releases on the home page/);
				assert.match(app.output(), /features-switched/);

				subsonic.state.admin = false;
				try {
					assert.equal((await action(client, 'saveFeatures', {})).status, 403);
					assert.ok(!(await client.page('/settings')).html.includes('id="features"'), 'the tab is shown to an account that is not an administrator');
				} finally {
					subsonic.state.admin = true;
				}
			} finally {
				await action(client, 'saveFeatures', { profiles: 'on' });
			}
			assert.equal((await switches(client)).newReleases, 'off');
		});

		// Set in the environment, a switch is shown locked and saving leaves it.
		const set = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_DISCORD: 'true', HEDDOHON_LISTENBRAINZ: 'false' } });
		try {
			const client = new Client(set.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal((await switches(client)).discord, 'on, locked');
			assert.equal((await switches(client)).listenbrainz, 'off, locked');
			assert.match((await client.page('/settings?tab=features')).html, /Set by HEDDOHON_DISCORD in the environment\./);
			assert.equal((await action(client, 'saveFeatures', { listenbrainz: 'on' })).type, 'success');
			assert.equal((await switches(client)).discord, 'on, locked');
			assert.equal((await switches(client)).listenbrainz, 'off, locked');
		} finally {
			await set.stop();
		}
	});

	test('an administrator is told once on the home page of the features that are off', async () => {
		await asFreshAccount('featurenotice', async (client) => {
			assert.equal((await notice(client)).length, 8);
			subsonic.state.admin = false;
			try {
				assert.deepEqual(await notice(client), [], 'told an account that is not an administrator');
			} finally {
				subsonic.state.admin = true;
			}
			// Dismissed: the features named are seen.
			const saved = await (await client.json('/api/settings', 'PATCH', { featuresSeen: ['mcp', 'nonsense', 'newReleases', 'lrclib', 'autoeq', 'discord', 'discordCovers', 'listenbrainz', 'mcp', 'togetherGuests'] })).json();
			// Known ids alone, each once.
			assert.deepEqual(saved.featuresSeen, ['newReleases', 'lrclib', 'autoeq', 'discord', 'discordCovers', 'listenbrainz', 'mcp', 'togetherGuests']);
			assert.deepEqual(await notice(client), []);
			// One not seen yet is told of alone.
			await client.json('/api/settings', 'PATCH', { featuresSeen: ['lrclib', 'autoeq', 'discord', 'discordCovers', 'listenbrainz', 'mcp', 'togetherGuests'] });
			assert.deepEqual(await notice(client), ['New releases from MusicBrainz']);
			// Saving under Settings, Features marks every one seen.
			assert.equal((await action(client, 'saveFeatures', { profiles: 'on' })).type, 'success');
			assert.deepEqual(await notice(client), []);
		});
	});
});

describe('a now-playing link', () => {
	async function action(client, name) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: ''
		});
		const result = await response.json();
		const data = result.data ? JSON.parse(result.data) : null;
		const values = data ? Object.fromEntries(Object.entries(data[0]).map(([k, i]) => [k, data[i]])) : {};
		return { type: result.type, status: result.status, ...values };
	}

	test('shows what the account plays, without a sign-in, until it is replaced or withdrawn', async () => {
		await asFreshAccount('streamer', async (client) => {
			const made = await action(client, 'makeNowPlaying');
			assert.equal(made.type, 'success', explain('the link was not made'));
			const token = made.nowPlayingToken;
			assert.match(token, /^hhnp_[\w-]{43}$/);
			assert.match((await client.page('/settings?tab=account')).html, /Link made /);

			// Nobody signed in.
			const visitor = new Client(app.url);
			const read = async (link = token) => {
				const response = await visitor.request(`/api/now-playing/${link}`);
				return { status: response.status, body: response.ok ? await response.json() : null, cache: response.headers.get('cache-control') };
			};
			assert.deepEqual((await read()).body, { playing: false });

			const browser = await listen(client);
			try {
				await browser.next('peers');
				const state = { songId: 's3a', title: 'Song 3a', artist: 'Artist 0003', album: 'Album 3', albumId: 'al3', coverArt: 'al-3', position: 12, duration: 180, playing: true, volume: 1 };
				assert.equal((await client.json('/api/remote/state', 'POST', { peer: browser.id, state })).status, 200);

				const playing = await read();
				assert.equal(playing.cache, 'no-store');
				const { position, ...rest } = playing.body;
				assert.deepEqual(rest, { playing: true, title: 'Song 3a', artist: 'Artist 0003', album: 'Album 3', duration: 180, cover: true });
				assert.ok(position >= 12 && position <= 14, `position ${position}`);

				// The cover, through the account's own credential.
				const cover = await visitor.request(`/api/now-playing/${token}/cover`);
				assert.equal(cover.status, 200);
				assert.match(cover.headers.get('content-type'), /^image\//);

				// The page for OBS: the track, without the app around it.
				const { response, html } = await visitor.page(`/now/${token}`);
				assert.equal(response.status, 200);
				assert.match(html, /Song 3a/);
				assert.doesNotMatch(html, /class="app\b/);

				// Paused: nothing, and no cover.
				await client.json('/api/remote/state', 'POST', { peer: browser.id, state: { ...state, playing: false } });
				assert.deepEqual((await read()).body, { playing: false });
				assert.equal((await visitor.request(`/api/now-playing/${token}/cover`)).status, 404);
			} finally {
				browser.cancel();
			}

			// A new link stops the old one, and withdrawing stops the new.
			const again = (await action(client, 'makeNowPlaying')).nowPlayingToken;
			assert.equal((await read()).status, 404, 'the replaced link still works');
			assert.equal((await read(again)).status, 200);
			assert.equal((await action(client, 'withdrawNowPlaying')).type, 'success');
			assert.equal((await read(again)).status, 404);
			for (const link of ['nothing', `hhnp_${'A'.repeat(43)}`, `hhnp_${'x'.repeat(200)}`]) assert.equal((await read(link)).status, 404, link);
			assert.equal((await visitor.page(`/now/${again}`)).response.status, 404);
		});
	});

	test('ends with the account\'s sessions', async () => {
		await asFreshAccount('streamer2', async (client) => {
			const token = (await action(client, 'makeNowPlaying')).nowPlayingToken;
			const visitor = new Client(app.url);
			assert.equal((await visitor.request(`/api/now-playing/${token}`)).status, 200);
			// The password changed on the music server: every session ends, and the link with them.
			subsonic.state.password = 'changed';
			try {
				// A page that reads the library, which ends the sessions on a refusal.
				await client.page('/albums/al1');
			} finally {
				subsonic.state.password = 'streamer2pass';
			}
			assert.equal((await visitor.request(`/api/now-playing/${token}`)).status, 404);
		});
	});

	test('a link\'s token stays out of the log', async () => {
		// Every request line is written at `debug`.
		const logged = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_LOG_LEVEL: 'debug' } });
		try {
			const client = new Client(logged.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const made = await client.request('/settings?/makeNowPlaying', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
				body: ''
			});
			const data = JSON.parse((await made.json()).data);
			const token = data[data[0].nowPlayingToken];
			for (const path of [`/now/${token}`, `/api/now-playing/${token}`, `/api/now-playing/${token}/cover`]) await fetch(logged.url + path);
			assert.match(logged.output(), /\/now-playing\//, 'no request line was written');
			assert.ok(!logged.output().includes(token.slice(5, 40)), 'the token reached the log');
		} finally {
			await logged.stop();
		}
	});
});


describe('log files', () => {
	const day = (daysAgo) => new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	/** A data directory with log files of these ages, in days, and a file that is not a log. */
	function seeded(ages) {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-'));
		mkdirSync(join(dataDir, 'logs'));
		for (const age of ages) writeFileSync(join(dataDir, 'logs', `heddohon-${day(age)}.log`), 'old\n');
		writeFileSync(join(dataDir, 'logs', 'notes.txt'), 'kept\n');
		return dataDir;
	}
	const start = (dataDir, env) =>
		startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir, env: { HEDDOHON_LOG_LEVEL: 'info', ...env } });
	/** Lines are appended asynchronously; wait for the write the check reads. */
	async function until(check) {
		const deadline = Date.now() + 5000;
		while (!check()) {
			if (Date.now() > deadline) return false;
			await new Promise((done) => setTimeout(done, 20));
		}
		return true;
	}

	test('one file a day under the data directory, and files more than 7 days old are deleted', async () => {
		const dataDir = seeded([3, 7, 8, 400]);
		const logged = await start(dataDir, {});
		try {
			const client = new Client(logged.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const todayFile = join(dataDir, 'logs', `heddohon-${day(0)}.log`);
			assert.ok(
				await until(() => existsSync(todayFile) && readFileSync(todayFile, 'utf8').includes('signed-in username=testuser')),
				'the signed-in line was not written'
			);
			assert.deepEqual(
				readdirSync(join(dataDir, 'logs')).sort(),
				[`heddohon-${day(0)}.log`, `heddohon-${day(3)}.log`, `heddohon-${day(7)}.log`, 'notes.txt'].sort()
			);
			const today = readFileSync(todayFile, 'utf8');
			assert.match(today, / info  started .*logFiles=7d/);
			assert.match(today, / info  signed-in username=testuser /);
			// What the file holds is what the logger sent to stdout and stderr
			// (the line the Node adapter prints as it starts to listen is not its own).
			const printed = logged.output().trim().split('\n').filter((line) => /^\d{4}-\d{2}-\d{2}T/.test(line));
			assert.deepEqual(today.trim().split('\n'), printed);
			assert.ok(!today.includes('testpass'));
		} finally {
			await logged.stop();
		}
	});

	test('HEDDOHON_LOG_KEEP_DAYS sets how many days are kept, and 0 writes no files', async () => {
		const longer = seeded([8, 29, 31]);
		const kept = await start(longer, { HEDDOHON_LOG_KEEP_DAYS: '30' });
		try {
			assert.ok(
				await until(() => !existsSync(join(longer, 'logs', `heddohon-${day(31)}.log`))),
				'a file past the kept days was not deleted'
			);
			assert.deepEqual(
				readdirSync(join(longer, 'logs')).sort(),
				[`heddohon-${day(0)}.log`, `heddohon-${day(8)}.log`, `heddohon-${day(29)}.log`, 'notes.txt'].sort()
			);
		} finally {
			await kept.stop();
		}

		const none = seeded([400]);
		const off = await start(none, { HEDDOHON_LOG_KEEP_DAYS: '0' });
		try {
			assert.deepEqual(readdirSync(join(none, 'logs')).sort(), [`heddohon-${day(400)}.log`, 'notes.txt'].sort(), 'nothing written, nothing deleted');
			assert.match(off.output(), /started .*logFiles=off/);
		} finally {
			await off.stop();
		}
	});

	test('a logs directory that cannot be written is reported once, and the server runs', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-'));
		// A file where the directory should be.
		writeFileSync(join(dataDir, 'logs'), '');
		const blocked = await start(dataDir, {});
		try {
			assert.equal((await fetch(`${blocked.url}/healthz`)).status, 200);
			assert.ok(
				await until(() => blocked.output().includes('log-file-failed')),
				'the failure was not logged'
			);
			assert.equal(blocked.output().split('\n').filter((line) => line.includes('log-file-failed')).length, 1);
			assert.ok(await until(() => / info  started /.test(blocked.output())), 'the started line was not written');
		} finally {
			await blocked.stop();
		}
	});
});

describe('internet radio', () => {
	let host;
	let on;
	let listener;
	const station = (id, path, extra = {}) => ({ id, name: `Station ${id}`, streamUrl: `${host.url}${path}`, ...extra });

	before(async () => {
		host = await startStationHost();
		subsonic.state.radio = [
			station('1', '/live', { homePageUrl: 'https://radio.example/one' }),
			station('2', '/moved', { homePageUrl: 'javascript:alert(1)' }),
			station('3', '/list.m3u'),
			station('4', '/list.pls'),
			station('5', '/hls.m3u8'),
			station('6', '/page'),
			station('7', '/loop'),
			{ id: '8', name: 'By name', streamUrl: `http://localhost:${new URL(host.url).port}/live` },
			{ id: '9', name: 'A file', streamUrl: 'file:///etc/passwd' },
			{ id: '10', name: 'With a password', streamUrl: `http://user:pass@127.0.0.1:${new URL(host.url).port}/live` }
		];
		// The mock host is on loopback, which a station may not be unless this is set.
		on = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_RADIO_PRIVATE: 'true' } });
		listener = new Client(on.url);
		await listener.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
	});

	after(async () => {
		subsonic.state.radio = [];
		await on?.stop();
		await host?.close();
	});

	const stream = (id, client = listener) => client.request(`/api/radio/${id}/stream`);

	test('the page lists the stations, with a link only to an http or https page, and never the stream address', async () => {
		const { response, html } = await listener.page('/radio');
		assert.equal(response.status, 200);
		assert.match(html, /Station 1/);
		assert.match(html, /href="https:\/\/radio\.example\/one"/);
		assert.ok(!html.includes('javascript:'), 'a page address that is not http or https is dropped');
		assert.ok(!html.includes(host.url), 'the stream address stays on the server');
	});

	test('a station plays through the server: directly, after a redirect, and from an .m3u or a .pls', async () => {
		for (const id of ['1', '2', '3', '4']) {
			host.calls.reset();
			const response = await stream(id);
			assert.equal(response.status, 200, `station ${id}`);
			assert.equal(response.headers.get('content-type'), 'audio/mpeg');
			assert.equal(response.headers.get('cache-control'), 'no-store');
			assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox", `station ${id}`);
			assert.equal((await response.arrayBuffer()).byteLength, 2000, `station ${id}`);
			assert.equal(host.calls.get('/live'), 1, `station ${id}`);
		}
	});

	test('what is not an audio stream is not passed on', async () => {
		for (const id of ['5', '6']) {
			const response = await stream(id);
			assert.equal(response.status, 502, `station ${id}`);
			assert.ok(!(await response.text()).includes('secret'));
		}
		assert.equal((await stream('7')).status, 502, 'a redirect to itself stops after three hops');
		assert.equal(host.calls.get('/loop'), 4);
	});

	test('an address that is not plain http or https, or carries a password, is refused without a request', async () => {
		host.calls.reset();
		assert.equal((await stream('9')).status, 502);
		assert.equal((await stream('10')).status, 502);
		assert.equal(host.calls.get('/live'), 0);
	});

	test('an id the music server does not list is a 404, and a session is needed', async () => {
		assert.equal((await stream('nope')).status, 404);
		assert.equal((await stream('1', new Client(on.url))).status, 401);
	});

	test('a station on a private address is refused unless HEDDOHON_RADIO_PRIVATE is set, by address and by name', async () => {
		const guarded = new Client(app.url);
		await guarded.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		host.calls.reset();
		assert.equal((await stream('1', guarded)).status, 502, 'a loopback address');
		assert.equal((await stream('8', guarded)).status, 502, 'a name that resolves to loopback');
		assert.equal(host.calls.get('/live'), 0, 'nothing was sent to it');
		// With the setting, the same name is reached.
		assert.equal((await stream('8')).status, 200);
	});

	test('the address rules: what is not public, and a hop served from a public address leads only to public ones', async (t) => {
		// The rules are a TypeScript file with no imports of the app's own, which Node runs as it stands from 22.18.
		if (!process.features.typescript) return t.skip('this Node does not run TypeScript');
		const { isPublic, privateAllowedAfter } = await import('../../src/lib/server/radio-guard.ts');
		const family = (address) => (address.includes(':') ? 6 : 4);
		const notPublic = [
			'127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
			'::1', '::', 'fe80::1', 'fd00::1', 'fec0::1', 'ff02::1',
			// An IPv4 address carried in an IPv6 one: mapped, compatible, NAT64, 6to4 and Teredo.
			'::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::7f00:1', '64:ff9b::a00:1', '64:ff9b:1::a00:1', '2002:7f00:1::', '2001:0:4136:e378:8000:63bf:3fff:fdd2'
		];
		for (const address of notPublic) assert.equal(isPublic(address, family(address)), false, address);
		for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2a01:4f9:2b:2feb::2', '::ffff:1.1.1.1']) {
			assert.equal(isPublic(address, family(address)), true, address);
		}

		// Private addresses were allowed and this hop was on one: the next may be too.
		assert.equal(privateAllowedAfter(true, '127.0.0.1'), true);
		assert.equal(privateAllowedAfter(true, '::ffff:192.168.1.20'), true);
		// This hop was on the internet: where it leads has to be public, whatever the setting.
		assert.equal(privateAllowedAfter(true, '93.184.216.34'), false);
		assert.equal(privateAllowedAfter(true, '2606:4700:4700::1111'), false);
		// Never allowed, or a connection that is gone before its address was read.
		assert.equal(privateAllowedAfter(false, '127.0.0.1'), false);
		assert.equal(privateAllowedAfter(true, undefined), false);
	});

	test('HEDDOHON_RADIO=false takes the page and the route away, and Jellyfin has neither', async () => {
		const off = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_RADIO: 'false' } });
		try {
			const client = new Client(off.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal((await client.page('/radio')).response.status, 404);
			assert.equal((await stream('1', client)).status, 404);
		} finally {
			await off.stop();
		}
		const jf = new Client(on.url);
		await jf.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' });
		assert.equal((await jf.page('/radio')).response.status, 404);
		assert.equal((await stream('1', jf)).status, 404);
	});
});

describe('an artist\'s releases by kind', () => {
	/** The headings of the release sections on an artist page, in order, each with its albums. */
	async function sections(client, artistId) {
		const { response, html } = await client.page(`/artists/${artistId}`);
		assert.equal(response.status, 200);
		const found = [];
		for (const part of html.split('<section').slice(1)) {
			const title = /<h2[^>]*>([^<]+)<\/h2>/.exec(part)?.[1];
			const albums = [...part.matchAll(/href="\/albums\/([^"]+)"/g)].map((match) => match[1]);
			if (title && ['Albums', 'EPs', 'Singles', 'Live', 'Compilations'].includes(title)) found.push([title, [...new Set(albums)]]);
		}
		return found;
	}

	test('what the server calls a release decides, and its size where the server does not say', async () => {
		// An account of its own: an artist read in the last minute is held per account.
		await asFreshAccount('releases', async (client) => {
		try {
			subsonic.state.releaseTypes.set('al0', ['Album']);
			subsonic.state.releaseTypes.set('al5', ['EP']);
			subsonic.state.releaseTypes.set('al6', ['Album', 'Live']);
			subsonic.state.releaseTypes.set('al7', ['Single', 'Compilation']);
			subsonic.state.albumShapes.set('al8', { songCount: 12, duration: 45 * 60 });
			subsonic.state.albumShapes.set('al9', { songCount: 5, duration: 20 * 60 });
			subsonic.state.albumShapes.set('al10', { songCount: 3, duration: 60 * 60 });
			subsonic.state.albumShapes.set('al11', { isCompilation: true });

			// Artist 0 has two records: one the server calls an album, one it says nothing about (two tracks, six minutes).
			assert.deepEqual(await sections(client, 'ar0'), [
				['Albums', ['al0']],
				['Singles', ['al0x']]
			]);
			assert.deepEqual(await sections(client, 'ar5'), [['EPs', ['al5']]]);
			assert.deepEqual(await sections(client, 'ar6'), [['Live', ['al6']]], 'a live album is listed as live');
			assert.deepEqual(await sections(client, 'ar7'), [['Compilations', ['al7']]]);
			assert.deepEqual(await sections(client, 'ar8'), [['Albums', ['al8']]], '12 tracks, 45 minutes');
			assert.deepEqual(await sections(client, 'ar9'), [['EPs', ['al9']]], '5 tracks, 20 minutes');
			assert.deepEqual(await sections(client, 'ar10'), [['Albums', ['al10']]], '3 tracks of 20 minutes are not a single');
			assert.deepEqual(await sections(client, 'ar11'), [['Compilations', ['al11']]], 'isCompilation');
		} finally {
			subsonic.state.releaseTypes.clear();
			subsonic.state.albumShapes.clear();
		}
		});
	});

	// Issue #366: the ALBUMVERSION tag, as OpenSubsonic's `version`.
	test('an album\'s version is shown with its name, on its page and its card, and not twice', async () => {
		await asFreshAccount('version', async (client) => {
			try {
				subsonic.state.albumShapes.set('al12', { version: 'Deluxe Edition' });
				subsonic.state.albumShapes.set('al13', { name: 'Album 13 (2011 Remaster)', version: '2011 Remaster' });
				const page = (await client.page('/albums/al12')).html;
				assert.match(page, /<title>Album 12 \(Deluxe Edition\) · Heddohon<\/title>/);
				// The artist page's card.
				assert.match((await client.page('/artists/ar12')).html, /Album 12 \(Deluxe Edition\)/);
				// A name that already carries it is shown as it is.
				assert.match((await client.page('/albums/al13')).html, /<title>Album 13 \(2011 Remaster\) · Heddohon<\/title>/);
				// An album without one is its name alone.
				assert.match((await client.page('/albums/al14')).html, /<title>Album 14 · Heddohon<\/title>/);
			} finally {
				subsonic.state.albumShapes.clear();
			}
		});
	});

	test('an album\'s rows carry only what differs from the album', async () => {
		// An account of its own: an album read in the last minute is held per account.
		const rows = async (id) => {
			let drawn;
			await asFreshAccount(`rows-${id}-${subsonic.state.albumShapes.size}-${subsonic.state.lossy.size}`, async (client) => {
				const { html } = await client.page(`/albums/${id}`);
				drawn = { artist: /class="sub[ "]/.test(html), quality: /class="quality[ "]/.test(html) };
			});
			return drawn;
		};
		try {
			assert.deepEqual(await rows('al1'), { artist: false, quality: false }, 'one artist, one format');
			subsonic.state.albumShapes.set('al2', { artist: 'Various Artists' });
			assert.deepEqual(await rows('al2'), { artist: true, quality: false }, 'a compilation names each artist');
			subsonic.state.lossy.add(3);
			assert.deepEqual(await rows('al3'), { artist: false, quality: true }, 'mixed formats are shown per track');
		} finally {
			subsonic.state.albumShapes.clear();
			subsonic.state.lossy.clear();
		}
	});
});

describe('the folder view', () => {
	const hubLink = async (client) => /href="\/folders"/.test((await client.page('/library')).html);

	test('is there unless HEDDOHON_FOLDERS=false, which takes the page, its link and playing a folder away', async () => {
		const on = new Client(app.url);
		await on.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
		assert.equal((await on.page('/folders')).response.status, 200);
		assert.equal(await hubLink(on), true);

		const off = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_FOLDERS: 'false' } });
		try {
			const client = new Client(off.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			assert.equal((await client.page('/folders')).response.status, 404);
			assert.equal((await client.page('/folders/anything')).response.status, 404);
			assert.equal((await client.json('/api/tracks', 'POST', { source: 'folder', id: 'anything' })).status, 404);
			assert.equal(await hubLink(client), false, 'no link under Library');
			assert.ok(!/href="\/folders"/.test((await client.page('/albums')).html), 'not in the rail or an album trail');
			// The rest of the library is as it was.
			assert.equal((await client.page('/albums')).response.status, 200);
			assert.equal((await client.json('/api/tracks', 'POST', { source: 'album', id: 'al1' })).status, 200);
		} finally {
			await off.stop();
		}
	});
});

describe('plays sent to a Discord channel and to ListenBrainz', () => {
	let outside;
	let on;

	before(async () => {
		outside = await startOutside();
		on = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: {
				HEDDOHON_DISCORD: 'true',
				HEDDOHON_DISCORD_URL: outside.url,
				HEDDOHON_LISTENBRAINZ: 'true',
				HEDDOHON_LISTENBRAINZ_URL: outside.url,
				// Everything the server can write, for the test that looks for a secret in it.
				HEDDOHON_LOG_LEVEL: 'debug'
			}
		});
	});

	after(async () => {
		await on?.stop();
		await outside?.close();
	});

	// Each test counts the posts from none, whatever the one before it left.
	beforeEach(() => {
		outside.posts.length = 0;
		outside.state.webhookGone = false;
	});

	/** Posts a settings form action as the enhanced form does, and returns its status and the failure it names. */
	async function action(client, name, fields = {}) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: new URLSearchParams(fields).toString()
		});
		const result = await response.json();
		const data = result.data ? JSON.parse(result.data) : null;
		const values = data ? Object.fromEntries(Object.entries(data[0]).map(([k, i]) => [k, data[i]])) : {};
		return { status: result.status ?? response.status, error: values.integrationError ?? null };
	}
	const signedIn = async (url, username, password, backend) => {
		const client = new Client(url);
		await client.signIn({ username, password, backend });
		return client;
	};
	const play = (client, songId, extra) => client.json('/api/playback', 'POST', { songId, event: 'stop', position: 90, completed: true, ...extra });
	/** Waits for `count` posts, and fails with what arrived. */
	async function posts(count) {
		for (let attempt = 0; attempt < 100 && outside.posts.length < count; attempt++) await new Promise((done) => setTimeout(done, 20));
		assert.equal(outside.posts.length, count, explain(`posts: ${JSON.stringify(outside.posts)}`));
		return outside.posts;
	}
	const section = async (client) => (await client.page('/settings?tab=account')).html.split('Your plays, elsewhere')[1]?.split('</section>')[0] ?? '';

	test('a Discord webhook is checked with Discord, kept out of the page, and posted to once per counted play', async () => {
		const client = await signedIn(on.url, 'testuser', 'testpass', 'subsonic');
		const address = `https://discord.com${OUTSIDE.webhook}`;

		// The host an account types is not where the server connects.
		const elsewhere = await action(client, 'linkIntegration', { kind: 'discord', value: `https://evil.example${OUTSIDE.webhook}` });
		assert.equal(elsewhere.status, 400);
		assert.match(elsewhere.error, /not a Discord webhook address/);
		assert.equal(outside.calls.get(`GET ${OUTSIDE.webhook}`), 0);
		const unknown = await action(client, 'linkIntegration', { kind: 'discord', value: address.replace(/w{68}$/, 'x'.repeat(68)) });
		assert.deepEqual(unknown, { status: 400, error: 'Discord has no webhook at that address.' });
		// ListenBrainz is one setting for an account. Where Navidrome links it
		// itself, under Scrobbling, this server's own is not shown and not taken:
		// the page had two token fields for it.
		const viaNavidrome = subsonic.state.navidrome.linked;
		const second = await action(client, 'linkIntegration', { kind: 'listenbrainz', value: OUTSIDE.listenBrainzToken });
		assert.equal(second.status, 409);
		assert.match(second.error, /under Scrobbling/);
		assert.doesNotMatch(await section(client), /ListenBrainz/, 'a second ListenBrainz setting is on the page');
		// A Navidrome with ListenBrainz turned off leaves it to this server.
		subsonic.state.navidrome.enabled.listenbrainz = false;
		try {
			assert.match(await section(client), /ListenBrainz user token/);
			assert.equal((await action(client, 'linkIntegration', { kind: 'listenbrainz', value: OUTSIDE.listenBrainzToken })).status, 200);
			assert.match(await section(client), /hint[^>]*>listener</);
		} finally {
			subsonic.state.navidrome.enabled.listenbrainz = true;
		}
		// Linked here from before: the row stays, to unlink it, and Navidrome is
		// not given a token while this server holds one.
		assert.match(await section(client), /hint[^>]*>listener<[\s\S]*Unlink/);
		const other = await client.request('/settings?/linkListenBrainz', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: new URLSearchParams({ token: OUTSIDE.listenBrainzToken }).toString()
		});
		assert.equal((await other.json()).status, 409);
		assert.equal(viaNavidrome.listenbrainz, false);
		assert.equal((await action(client, 'unlinkIntegration', { kind: 'listenbrainz' })).status, 200);

		assert.equal((await action(client, 'linkIntegration', { kind: 'discord', value: address })).status, 200);
		const linked = await section(client);
		assert.match(linked, /hint[^>]*>Now playing</);
		assert.ok(!(await client.page('/settings?tab=account')).html.includes('w'.repeat(20)), 'the webhook token reached the page');

		// A title written to be a link, and a mention: shown as text, pinging nobody.
		subsonic.state.songTitles.set('s3a', '[free](https://evil.example) @everyone');
		try {
			assert.equal((await play(client, 's3a')).status, 200);
			const [first] = await posts(1);
			assert.equal(first.to, 'discord');
			assert.deepEqual(first.body.allowed_mentions, { parse: [] });
			const [embed] = first.body.embeds;
			assert.equal(embed.title, '\\[free\\]\\(https://evil.example\\) @everyone');
			assert.equal(embed.description, 'Artist 0003\nAlbum 3');
			// The cover goes with the post as a file under a name of this server's
			// choosing, since a cover here has no address Discord could fetch.
			assert.deepEqual(embed.thumbnail, { url: 'attachment://cover.png' });
			assert.deepEqual(first.body.attachments, [{ id: 0, filename: 'cover.png' }]);
			assert.deepEqual(first.files.map((file) => [file.filename, file.type]), [['cover.png', 'image/png']]);
			const served = Buffer.from(await (await client.request('/api/cover/al-3?size=256')).arrayBuffer());
			assert.ok(served.length > 0);
			assert.deepEqual(first.files[0].bytes, served);
			// The user name is what the sign-in page accepts, and is not posted.
			assert.ok(!JSON.stringify(first.body).includes('testuser'), 'the account\'s user name was posted');
		} finally {
			subsonic.state.songTitles.clear();
		}

		// A stop that does not count, and a play with "Report playback" off, post nothing.
		await play(client, 's3a', { completed: false });
		await client.json('/api/settings', 'PATCH', { reportPlayback: false });
		await play(client, 's3a');
		await client.json('/api/settings', 'PATCH', { reportPlayback: true });
		// A cover the music server calls SVG is not passed on. The post goes without one.
		subsonic.state.coverTypes.set('al-4', 'image/svg+xml');
		try {
			await play(client, 's4a');
			const second = (await posts(2))[1];
			assert.equal(second.body.embeds[0].title, 'Song 4a');
			assert.equal(second.body.embeds[0].thumbnail, undefined);
			assert.equal(second.body.attachments, undefined);
			assert.deepEqual(second.files, []);
		} finally {
			subsonic.state.coverTypes.clear();
		}

		// Deleted on Discord: the first play that finds it gone unlinks it.
		outside.state.webhookGone = true;
		try {
			await play(client, 's4a');
			let html = await section(client);
			for (let attempt = 0; attempt < 50 && /hint[^>]*>Now playing</.test(html); attempt++) {
				await new Promise((done) => setTimeout(done, 20));
				html = await section(client);
			}
			assert.doesNotMatch(html, /hint[^>]*>Now playing</);
		} finally {
			outside.state.webhookGone = false;
			outside.posts.length = 0;
		}
	});

	test('a changed password unlinks what the account had linked', async () => {
		subsonic.state.username = 'outlet';
		subsonic.state.password = 'outletpass';
		try {
			const client = await signedIn(on.url, 'outlet', 'outletpass', 'subsonic');
			assert.equal((await action(client, 'linkIntegration', { kind: 'discord', value: `https://discord.com${OUTSIDE.webhook}` })).status, 200);
			subsonic.state.password = 'another-password';
			const next = await signedIn(on.url, 'outlet', 'another-password', 'subsonic');
			assert.doesNotMatch(await section(next), /hint[^>]*>Now playing</);
			await play(next, 's3a');
			await new Promise((done) => setTimeout(done, 200));
			assert.equal(outside.posts.length, 0, 'a play went to the channel of whoever held the name before');
		} finally {
			subsonic.state.username = 'testuser';
			subsonic.state.password = 'testpass';
		}
	});

	test('ListenBrainz on Jellyfin: what is playing at the start of a track, and a listen once the play counts', async () => {
		const client = await signedIn(on.url, 'jfuser', 'jfpass', 'jellyfin');
		assert.deepEqual(await action(client, 'linkIntegration', { kind: 'listenbrainz', value: 'not-the-token' }), {
			status: 400,
			error: 'ListenBrainz did not accept that token.'
		});
		assert.equal((await action(client, 'linkIntegration', { kind: 'listenbrainz', value: OUTSIDE.listenBrainzToken })).status, 200);
		const html = (await client.page('/settings?tab=account')).html;
		assert.match(html, /hint[^>]*>listener</);
		assert.ok(!html.includes(OUTSIDE.listenBrainzToken), 'the token reached the page');

		await client.json('/api/playback', 'POST', { songId: 't1', event: 'start', position: 0 });
		const [now] = await posts(1);
		assert.equal(now.body.listen_type, 'playing_now');
		assert.equal(now.body.payload[0].listened_at, undefined);
		assert.deepEqual(
			[now.body.payload[0].track_metadata.track_name, now.body.payload[0].track_metadata.artist_name, now.body.payload[0].track_metadata.release_name],
			['Track 1', 'Artist B', 'Second']
		);

		const before = Math.floor(Date.now() / 1000);
		await play(client, 't1');
		const listen = (await posts(2))[1];
		assert.equal(listen.body.listen_type, 'single');
		// Counted 90 seconds in, so the listen started 90 seconds before.
		const at = listen.body.payload[0].listened_at;
		assert.ok(at >= before - 91 && at <= before - 88, `listened_at is ${at - before}s from now`);

		assert.equal((await action(client, 'unlinkIntegration', { kind: 'listenbrainz' })).status, 200);
		await play(client, 't1');
		await new Promise((done) => setTimeout(done, 200));
		assert.equal(outside.posts.length, 2);
		outside.posts.length = 0;
	});

	test('an account that reports plays, or tries addresses, faster than anyone listens is held to a burst of 5', async () => {
		subsonic.state.username = 'burst';
		subsonic.state.password = 'burstpass';
		try {
			const client = await signedIn(on.url, 'burst', 'burstpass', 'subsonic');
			const address = `https://discord.com${OUTSIDE.webhook}`;
			assert.equal((await action(client, 'linkIntegration', { kind: 'discord', value: address })).status, 200);
			for (let n = 0; n < 12; n++) await play(client, 's3a');
			await new Promise((done) => setTimeout(done, 300));
			assert.equal(outside.posts.length, 5, 'every reported play was posted');

			// The link above was the first attempt; four more reach Discord, and the sixth does not.
			const unknown = address.replace(/w{68}$/, 'y'.repeat(68));
			outside.calls.reset();
			const statuses = [];
			for (let n = 0; n < 6; n++) statuses.push((await action(client, 'linkIntegration', { kind: 'discord', value: unknown })).status);
			assert.deepEqual(statuses, [400, 400, 400, 400, 429, 429]);
			assert.equal(outside.calls.get(`GET ${new URL(unknown).pathname}`), 4);
		} finally {
			subsonic.state.username = 'testuser';
			subsonic.state.password = 'testpass';
		}
	});

	test('a ListenBrainz token and a webhook address are in nothing the server answers with, logs or stores unsealed', async () => {
		subsonic.state.username = 'keeps';
		subsonic.state.password = 'keepspass';
		try {
			const client = await signedIn(on.url, 'keeps', 'keepspass', 'subsonic');
			const secrets = { 'ListenBrainz token': OUTSIDE.listenBrainzToken, 'webhook token': 'w'.repeat(68) };
			/** Every body the server answered with, by what was asked. */
			const answers = [];
			const ask = async (what, response) => void answers.push([what, await (await response).text()]);
			const form = (name, fields) =>
				client.request(`/settings?/${name}`, {
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
					body: new URLSearchParams(fields).toString()
				});

			// Linked, linked again over the first, and refused: each answer is kept.
			// On a Navidrome with ListenBrainz turned off, where this server's own is offered.
			subsonic.state.navidrome.enabled.listenbrainz = false;
			for (let n = 0; n < 2; n++) {
				await ask('linking ListenBrainz', form('linkIntegration', { kind: 'listenbrainz', value: OUTSIDE.listenBrainzToken }));
				await ask('linking Discord', form('linkIntegration', { kind: 'discord', value: `https://discord.com${OUTSIDE.webhook}` }));
			}
			subsonic.state.navidrome.enabled.listenbrainz = true;
			await ask('linking ListenBrainz twice over', form('linkIntegration', { kind: 'listenbrainz', value: OUTSIDE.listenBrainzToken }));

			await ask('a start', client.json('/api/playback', 'POST', { songId: 's3a', event: 'start', position: 0 }));
			await ask('a play', play(client, 's3a'));
			// Both were used: "playing now", the post and the listen arrived, with the token where ListenBrainz reads it.
			assert.deepEqual((await posts(3)).map((post) => post.to).sort(), ['discord', 'listenbrainz', 'listenbrainz']);

			for (const path of ['/settings?tab=account', '/settings/__data.json', '/', '/__data.json', '/history', '/stats']) {
				await ask(path, client.request(path, { headers: { accept: 'text/html' } }));
			}
			// A second account on the same server sees neither.
			const other = await signedIn(on.url, 'testuser', 'testpass', 'subsonic');
			await ask('another account\'s settings', other.request('/settings?tab=account', { headers: { accept: 'text/html' } }));

			/** Every file under the data directory: the database, its journal, the logs. */
			const files = (dir) =>
				readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
					entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]
				);
			const stored = files(on.dataDir);
			assert.ok(stored.some((file) => file.endsWith('.db')) && stored.some((file) => file.includes('/logs/')), `files: ${stored}`);

			for (const [name, secret] of Object.entries(secrets)) {
				for (const [what, body] of answers) assert.ok(!body.includes(secret), `the ${name} is in the answer to ${what}`);
				assert.ok(!on.output().includes(secret), `the ${name} is in the log`);
				for (const file of stored) assert.ok(!readFileSync(file).includes(secret), `the ${name} is in ${file}`);
			}
			// The log was written at debug, so the lines that could have carried one are there.
			assert.match(on.output(), /integration-linked/);
			assert.match(on.output(), /debug request .*path=\/settings/);

			await ask('unlinking', form('unlinkIntegration', { kind: 'listenbrainz' }));
			await form('unlinkIntegration', { kind: 'discord' });
		} finally {
			subsonic.state.navidrome.enabled.listenbrainz = true;
			subsonic.state.username = 'testuser';
			subsonic.state.password = 'testpass';
		}
	});

	test('neither is offered, or can be linked, unless the operator turned it on', async () => {
		assert.doesNotMatch((await user.page('/settings?tab=account')).html, /Your plays, elsewhere/);
		const response = await user.request('/settings?/linkIntegration', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: new URLSearchParams({ kind: 'discord', value: `https://discord.com${OUTSIDE.webhook}` }).toString()
		});
		assert.equal((await response.json()).status, 404);
	});
});

describe('plays from other apps, through the Navidrome plugin', () => {
	const TOKEN = 'plugin-token-0123456789abcdef0123456789';
	let on;

	before(async () => {
		on = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			env: {
				HEDDOHON_NAVIDROME_PLUGIN_TOKEN: TOKEN,
				// For the test that holds the music server's answer back.
				HEDDOHON_UPSTREAM_TIMEOUT_MS: '1000',
				// Everything the server can write, for the test that looks for the token in it.
				HEDDOHON_LOG_LEVEL: 'debug'
			}
		});
	});

	after(async () => {
		await on?.stop();
	});

	const told = (message) => `${message}\n--- app output ---\n${on.output()}`;

	/** A message as the plugin posts it: its token, the app's own address as `Origin`, version 1. */
	const plugin = (message, { token = TOKEN, origin = on.url, headers = {} } = {}) =>
		fetch(`${on.url}/api/plugin/navidrome`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(origin ? { origin } : {}),
				...(token ? { authorization: `Bearer ${token}` } : {}),
				...headers
			},
			body: JSON.stringify({ v: 1, ...message })
		});
	/** Unix seconds, `ago` milliseconds back. */
	const seconds = (ago = 0) => Math.floor((Date.now() - ago) / 1000);
	const DAY = 24 * 60 * 60 * 1000;
	const titles = (html) => [...html.matchAll(/class="title hh-truncate[^"]*">([^<]+)</g)].map((m) => m[1]);
	const history = async (client) => titles((await client.page('/history')).html);

	/** As `asFreshAccount`, on the app with the plugin's endpoint. */
	async function asListener(username, run) {
		subsonic.state.username = username;
		subsonic.state.password = `${username}pass`;
		try {
			const client = new Client(on.url);
			const signedIn = await client.signIn({ username, password: `${username}pass`, backend: 'subsonic' });
			assert.equal(signedIn.status, 303, told('the sign-in failed'));
			subsonic.calls.reset();
			subsonic.state.scrobbles.length = 0;
			await run(client);
		} finally {
			subsonic.state.username = 'testuser';
			subsonic.state.password = 'testpass';
		}
	}

	/** What a form action answered, out of devalue's flat form. */
	async function action(client, name) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: ''
		});
		const result = await response.json();
		const flat = JSON.parse(result.data);
		const revive = (at) => {
			const value = flat[at];
			if (Array.isArray(value)) return value.map(revive);
			if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, to]) => [key, revive(to)]));
			return value;
		};
		return { type: result.type, status: result.status, data: revive(0) };
	}

	/** Polls as the plugin does until the account's history is wanted, and returns what is asked of it. */
	async function untilWanted(username) {
		for (let tries = 0; tries < 100; tries++) {
			const { wanted } = await (await plugin({ type: 'poll' })).json();
			const mine = wanted.find((want) => want.username === username);
			if (mine) return mine;
			await new Promise((done) => setTimeout(done, 20));
		}
		assert.fail(told(`the history of ${username} was never asked for`));
	}

	test('the endpoint takes the plugin\'s token and nothing in its place', async () => {
		const poll = { type: 'poll' };
		for (const token of [null, 'x', TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase()]) {
			const response = await plugin(poll, { token });
			assert.equal(response.status, 401, `token ${token}`);
			assert.deepEqual(await response.json(), { error: 'not_authenticated' });
		}
		// A signed-in browser is not the plugin.
		const session = [...user.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
		assert.equal((await plugin(poll, { token: null, headers: { cookie: session } })).status, 401);
		// The token does not stand in for the origin check.
		for (const origin of [null, 'https://evil.example']) {
			const response = await plugin(poll, { origin });
			assert.equal(response.status, 403, `origin ${origin}`);
			assert.deepEqual(await response.json(), { error: 'cross_origin_forbidden' });
		}

		const taken = await plugin(poll);
		assert.equal(taken.status, 200, told('the poll was refused'));
		assert.deepEqual(await taken.json(), { wanted: [] });
		assert.match(taken.headers.get('cache-control') ?? '', /no-store/);

		// The app of the other tests has no token set.
		const off = await fetch(`${app.url}/api/plugin/navidrome`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: app.url, authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify({ v: 1, ...poll })
		});
		assert.equal(off.status, 404);
	});

	test('a message that is not one the plugin sends is refused whole', async () => {
		const play = { username: 'testuser', songId: 's3a', at: seconds() };
		const refused = [
			[{ v: 2, type: 'poll' }, 'unsupported_version'],
			[{ type: 'nope' }, 'invalid_message'],
			[{ type: 'plays' }, 'invalid_message'],
			[{ type: 'plays', plays: [play, { ...play, at: String(play.at) }] }, 'invalid_message'],
			[{ type: 'plays', plays: [{ ...play, at: play.at + 0.5 }] }, 'invalid_message'],
			[{ type: 'plays', plays: [{ ...play, at: -1 }] }, 'invalid_message'],
			// An hour ahead of this server's clock.
			[{ type: 'plays', plays: [{ ...play, at: play.at + 3600 }] }, 'invalid_message'],
			[{ type: 'plays', plays: [{ ...play, songId: 'x'.repeat(256) }] }, 'invalid_message'],
			[{ type: 'plays', plays: [{ ...play, username: '' }] }, 'invalid_message'],
			[{ type: 'plays', plays: [null] }, 'invalid_message'],
			[{ type: 'plays', plays: Array.from({ length: 101 }, () => play) }, 'invalid_message'],
			[{ type: 'history', plays: [] }, 'invalid_message'],
			[{ type: 'history', username: 'testuser', plays: Array.from({ length: 2001 }, () => ({ songId: 's3a', at: play.at })) }, 'invalid_message']
		];
		for (const [message, error] of refused) {
			const response = await plugin(message);
			assert.equal(response.status, 400, told(JSON.stringify(message).slice(0, 120)));
			assert.deepEqual(await response.json(), { error });
		}
		const notJson = await fetch(`${on.url}/api/plugin/navidrome`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: on.url, authorization: `Bearer ${TOKEN}` },
			body: 'v=1'
		});
		assert.equal(notJson.status, 400);
		assert.deepEqual(await history(user), [], 'a refused message left a play behind');
	});

	test('a play in another app is noted for the account its user name signs in to, once', async () => {
		await asListener('roamer', async (client) => {
			// Navidrome matches a user name in any case, and so does this.
			const play = { username: 'Roamer', songId: 's3a', at: seconds(60_000) };
			const taken = await plugin({ type: 'plays', plays: [play] });
			assert.equal(taken.status, 200, told('the play was refused'));
			assert.deepEqual(await history(client), ['Song 3a']);
			// The track as the music server describes it, which the stats are made of.
			assert.match((await client.page('/stats?period=all')).html, /Artist 0003/);
			assert.equal(subsonic.calls.get('scrobble'), 0, 'a play Navidrome reported was reported back to it');

			// Sent again, as after an answer the plugin did not get.
			await plugin({ type: 'plays', plays: [play] });
			assert.deepEqual(await history(client), ['Song 3a']);

			// A user who has never signed in here has no history to go into.
			assert.equal((await plugin({ type: 'plays', plays: [{ ...play, username: 'stranger', songId: 's4a' }] })).status, 200);
			assert.deepEqual(await history(client), ['Song 3a']);

			// Several in one message, each to its own account.
			await plugin({ type: 'plays', plays: [{ ...play, songId: 's4a', at: seconds(30_000) }, { ...play, username: 'stranger' }] });
			assert.deepEqual(await history(client), ['Song 4a', 'Song 3a']);

			// One play in two requests at once: the look for it and its insert are
			// not split by the other request's.
			const twice = { type: 'plays', plays: [{ username: 'roamer', songId: 's5a', at: seconds(90_000) }] };
			await Promise.all([plugin(twice), plugin(twice), plugin(twice)]);
			assert.deepEqual(await history(client), ['Song 4a', 'Song 3a', 'Song 5a']);
		});
	});

	test('an account turns plays from other apps off, and its own plays are still noted', async () => {
		await asListener('homebody', async (client) => {
			const settings = (await client.page('/settings?tab=history')).html;
			assert.match(settings, /Plays from other apps/);
			assert.equal((await (await client.json('/api/settings', 'PATCH', {})).json()).historyOtherApps, true, 'on unless turned off');
			await client.json('/api/settings', 'PATCH', { historyOtherApps: false });
			assert.equal((await plugin({ type: 'plays', plays: [{ username: 'homebody', songId: 's3a', at: seconds(60_000) }] })).status, 200);
			assert.deepEqual(await history(client), []);
			await client.json('/api/playback', 'POST', { songId: 's4a', event: 'stop', position: 100, completed: true });
			assert.deepEqual(await history(client), ['Song 4a']);
		});
		// Where the plugin's endpoint is off, the page does not offer the switch.
		assert.doesNotMatch((await user.page('/settings?tab=history')).html, /Plays from other apps/);
	});

	test('a play made here is scrobbled with its time, and is not noted again when Navidrome reports it', async () => {
		await asListener('athome', async (client) => {
			await client.json('/api/playback', 'POST', { songId: 's4a', event: 'start', position: 0, completed: false });
			const before = Date.now();
			await client.json('/api/playback', 'POST', { songId: 's4a', event: 'stop', position: 100, completed: true });
			const [started, played] = subsonic.state.scrobbles;
			assert.deepEqual(started, { id: 's4a', submission: 'false', time: null });
			assert.equal(played.submission, 'true');
			const time = Number(played.time);
			assert.ok(time >= before && time <= Date.now(), `scrobbled with time ${played.time}`);

			// Navidrome hands the plugin that time, in seconds.
			await plugin({ type: 'plays', plays: [{ username: 'athome', songId: 's4a', at: Math.floor(time / 1000) }] });
			assert.deepEqual(await history(client), ['Song 4a']);
			// From before the time was sent, Navidrome dated the scrobble a moment after the play.
			await plugin({ type: 'plays', plays: [{ username: 'athome', songId: 's4a', at: Math.floor(time / 1000) + 20 }] });
			assert.deepEqual(await history(client), ['Song 4a']);
			// The same song a minute earlier is another play.
			await plugin({ type: 'plays', plays: [{ username: 'athome', songId: 's4a', at: Math.floor(time / 1000) - 60 }] });
			assert.deepEqual(await history(client), ['Song 4a', 'Song 4a']);
		});
	});

	test('a play is dropped for a song the account cannot read or a credential that no longer signs in, and kept back while the music server is silent', async () => {
		await asListener('guarded', async (client) => {
			const play = (songId, ago = 60_000) => plugin({ type: 'plays', plays: [{ username: 'guarded', songId, at: seconds(ago) }] });

			subsonic.state.hidden.set('guarded', new Set(['s5a']));
			try {
				assert.equal((await play('s5a')).status, 200);
				assert.equal((await play('nothing-by-this-id')).status, 200);
				assert.deepEqual(await history(client), []);
			} finally {
				subsonic.state.hidden.delete('guarded');
			}

			// The password changed on the music server: what is stored here is no
			// longer that user's, and nothing is noted on its word.
			subsonic.state.password = 'changed-upstream';
			try {
				assert.equal((await play('s3a')).status, 200, told('a rejected credential failed the request'));
			} finally {
				subsonic.state.password = 'guardedpass';
			}
			assert.equal((await client.request('/api/settings')).status, 200, 'the plugin signed the account out');
			assert.deepEqual(await history(client), []);

			// No answer from the music server: the plugin is told to send the play again.
			subsonic.state.stalled.add('getSong');
			try {
				const held = await play('s3a');
				assert.equal(held.status, 503, told('a play whose song could not be read was taken'));
				assert.deepEqual(await held.json(), { error: 'upstream_unavailable' });
			} finally {
				subsonic.state.stalled.delete('getSong');
			}
			assert.equal((await play('s3a')).status, 200);
			assert.deepEqual(await history(client), ['Song 3a']);
		});
	});

	test('an import brings in every play Navidrome kept, a page at a time, for the account that asked', async () => {
		await asListener('collector', async (client) => {
			await client.json('/api/playback', 'POST', { songId: 's3a', event: 'stop', position: 100, completed: true });
			const here = Math.floor(Number(subsonic.state.scrobbles.at(-1).time) / 1000);
			// The songs come from the library's played tracks, as for the import without the plugin.
			for (const id of ['s3a', 's4b', 's5a']) subsonic.state.played.set(id, new Date().toISOString());
			try {
				await plugin({ type: 'poll' });
				assert.doesNotMatch((await client.page('/settings?tab=history')).html, /has not been heard from/);
				const asked = action(client, 'importHistory');
				assert.deepEqual(await untilWanted('collector'), { username: 'collector', from: 0 });

				// A page for a user who asked for nothing is not taken.
				await plugin({ type: 'history', username: 'testuser', plays: [{ songId: 's6a', at: seconds(DAY) }], more: false });

				const second = seconds(10 * DAY);
				const first = await plugin({
					type: 'history',
					username: 'collector',
					plays: [
						{ songId: 's4b', at: seconds(30 * DAY) },
						// Two plays of one song, which the last-play import has one of.
						{ songId: 's5a', at: seconds(20 * DAY) },
						{ songId: 's5a', at: second }
					],
					more: true
				});
				// The next page is asked for from the last second of this one.
				assert.deepEqual((await first.json()).wanted, [{ username: 'collector', from: second }]);
				const last = await plugin({
					type: 'history',
					username: 'collector',
					plays: [
						// That second again, a track no longer in the library, and the play made here.
						{ songId: 's5a', at: second },
						{ songId: 'deleted-since', at: seconds(9 * DAY) },
						{ songId: 's3a', at: here }
					],
					more: false
				});
				assert.deepEqual((await last.json()).wanted, []);

				const result = await asked;
				assert.equal(result.type, 'success', told('the import failed'));
				assert.deepEqual(result.data, { historyImported: { found: 5, imported: 3 }, historyImportFull: true });
				assert.deepEqual(await history(client), ['Song 3a', 'Song 5a', 'Song 5a', 'Song 4b']);
				assert.deepEqual(await history(user), [], 'a page went into the history of an account that had not asked');

				// A page after the last is for no import, and adds nothing.
				await plugin({ type: 'history', username: 'collector', plays: [{ songId: 's4b', at: seconds(5 * DAY) }], more: false });
				assert.deepEqual(await history(client), ['Song 3a', 'Song 5a', 'Song 5a', 'Song 4b']);
			} finally {
				subsonic.state.played.clear();
			}
		});
	});

	test('an import asks only for what the account keeps, and says so when Navidrome will not send it', async () => {
		await asListener('keeper', async (client) => {
			await client.json('/api/settings', 'PATCH', { historyDays: 90 });
			await plugin({ type: 'poll' });
			const asked = action(client, 'importHistory');
			const want = await untilWanted('keeper');
			assert.ok(Math.abs(want.from - seconds(90 * DAY)) <= 5, `asked from ${want.from}`);
			// A second click while it runs.
			const again = await action(client, 'importHistory');
			assert.deepEqual([again.type, again.status], ['failure', 409]);

			await plugin({ type: 'history', username: 'keeper', failed: true });
			const result = await asked;
			assert.deepEqual([result.type, result.status], ['failure', 502]);
			assert.match(result.data.historyImportError, /has to be allowed your user/);
			assert.deepEqual((await (await plugin({ type: 'poll' })).json()).wanted, []);
		});
	});

	test('until the plugin is heard from, the import is the last play of each song', async () => {
		const quiet = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_NAVIDROME_PLUGIN_TOKEN: TOKEN } });
		subsonic.state.played.set('s3a', new Date(Date.now() - DAY).toISOString());
		try {
			const client = new Client(quiet.url);
			await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' });
			const settings = (await client.page('/settings?tab=history')).html;
			assert.match(settings, /has not been heard from in the last minute/);
			const result = await action(client, 'importHistory');
			assert.deepEqual(result.data, { historyImported: { found: 1, imported: 1 } });
		} finally {
			subsonic.state.played.clear();
			await quiet.stop();
		}
	});

	/** What Navidrome reports an app doing, as the plugin passes it on. */
	const playback = (username, state, more = {}) =>
		plugin({ type: 'playback', username, songId: 's3a', state, positionMs: 0, player: 'player-1', playerName: 'Symfonium', ...more });
	const signedInAs = async (username, password) => {
		const client = new Client(on.url);
		assert.equal((await client.signIn({ username, password, backend: 'subsonic' })).status, 303);
		return client;
	};

	test('what another app plays is shown to the account\'s own browsers, with whether the app says where it is', async () => {
		const client = await signedInAs('testuser', 'testpass');
		const other = await signedInAs('seconduser', 'secondpass');
		const mine = await listen(client);
		const theirs = await listen(other);
		try {
			assert.deepEqual((await mine.next('peers')).apps, []);
			await theirs.next('peers');

			// A client that only says a track started: playing, at 0.
			assert.equal((await playback('testuser', 'playing')).status, 200, told('the report was refused'));
			const [app] = (await mine.next('peers')).apps;
			const { at, ...state } = app.state;
			assert.equal(typeof at, 'number');
			// The track as the music server describes it to the account, and of
			// the request only the app's name.
			assert.deepEqual(state, {
				songId: 's3a',
				title: 'Song 3a',
				artist: 'Artist 0003',
				coverArt: 'al-3',
				album: 'Album 3',
				albumId: 'al3',
				position: 0,
				duration: 180,
				playing: true,
				volume: 1
			});
			assert.equal(app.name, 'Symfonium');
			assert.equal(app.exact, false);
			// Navidrome's id for the player stays on the server.
			assert.match(app.id, /^[0-9a-f]{16}$/);
			// One account's app is told to no other account's browsers.
			await assert.rejects(theirs.next('peers', 300), /no peers event/);

			// One that says where it is, and that it paused.
			await playback('testuser', 'playing', { positionMs: 42_000 });
			const moved = (await mine.next('peers')).apps[0];
			assert.deepEqual([moved.state.position, moved.exact, moved.id], [42, true, app.id]);
			await playback('testuser', 'paused', { positionMs: 50_000 });
			const paused = (await mine.next('peers')).apps[0];
			assert.deepEqual([paused.state.position, paused.state.playing, paused.exact], [50, false, true]);

			// A second app beside it, the most recently heard first, under a name
			// cut to 32 characters with what would turn the text around removed.
			await playback('testuser', 'starting', { player: 'player-2', songId: 's4a', playerName: `Evil\u202e\u0007 ${'x'.repeat(100)}` });
			const both = (await mine.next('peers')).apps;
			assert.deepEqual(both.map((one) => one.state.title), ['Song 4a', 'Song 3a']);
			assert.equal(both[0].name, `Evil ${'x'.repeat(27)}`);
			assert.equal(both[0].exact, true);

			// Stopped, and a session Navidrome gave up on, each take their app out.
			await playback('testuser', 'stopped', { player: 'player-2', songId: 's4a' });
			assert.equal((await mine.next('peers')).apps.length, 1);
			await playback('testuser', 'expired');
			assert.deepEqual((await mine.next('peers')).apps, []);

			// This server's own plays come back from Navidrome too, under the name
			// it gives as a client, and its browsers have already said them.
			await playback('testuser', 'playing', { playerName: 'Heddohon' });
			// A song the account cannot read, and a user with no account here.
			subsonic.state.hidden.set('testuser', new Set(['s5a']));
			await playback('testuser', 'playing', { songId: 's5a' });
			subsonic.state.hidden.delete('testuser');
			assert.equal((await playback('stranger', 'playing')).status, 200);
			await assert.rejects(mine.next('peers', 300), /no peers event/);

			for (const wrong of [{ state: 'dancing' }, { positionMs: -1 }, { positionMs: '5' }, { player: '' }, { songId: 'x'.repeat(256) }, { playerName: 7 }]) {
				const response = await playback('testuser', wrong.state ?? 'playing', wrong);
				assert.equal(response.status, 400, JSON.stringify(wrong));
			}
		} finally {
			mine.cancel();
			theirs.cancel();
			await playback('testuser', 'stopped');
			await playback('testuser', 'stopped', { player: 'player-2', songId: 's4a' });
		}
	});

	test('what an account plays in another app is shown to the others only once it has said so, and with no browser of its own open', async () => {
		const first = await signedInAs('testuser', 'testpass');
		const second = await signedInAs('seconduser', 'secondpass');
		const a = await listen(first);
		const b = await listen(second);
		const shown = async () => (await b.next('listeners')).listeners.map((listener) => [listener.name, listener.title]);
		try {
			assert.equal((await (await first.request('/api/settings')).json()).listeningOtherApps, false, 'off until the account turns it on');
			assert.match((await first.page('/settings?tab=account')).html, /Include what I play in other apps/);
			await b.next('listeners');
			await a.next('peers');
			await first.json('/api/profile', 'PATCH', { shown: true });
			assert.deepEqual(await shown(), []);

			// Shown, and playing in another app: its own browsers see it, the others do not.
			await playback('testuser', 'playing');
			assert.equal((await a.next('peers')).apps.length, 1);
			await assert.rejects(b.next('listeners', 300), /no listeners event/);

			// Turned on, the app playing now is shown at once, under the track the
			// music server describes.
			assert.equal((await first.json('/api/settings', 'PATCH', { listeningOtherApps: true })).status, 200);
			assert.deepEqual(await shown(), [['testuser', 'Song 3a']]);

			// With every browser of the account closed it is still listening.
			a.cancel();
			await assert.rejects(b.next('listeners', 300), /no listeners event/);
			const late = await listen(await signedInAs('seconduser', 'secondpass'));
			assert.equal((await late.next('listeners')).listeners.length, 1, 'gone from the list with its browser');
			late.cancel();

			// A pause takes it out and playing puts it back, as in a browser.
			await playback('testuser', 'paused', { positionMs: 10_000 });
			assert.deepEqual(await shown(), []);
			await playback('testuser', 'playing', { positionMs: 10_000 });
			assert.deepEqual(await shown(), [['testuser', 'Song 3a']]);
			// The next track.
			await playback('testuser', 'playing', { songId: 's4a' });
			assert.deepEqual(await shown(), [['testuser', 'Song 4a']]);

			// Turned off while it plays, either switch takes it out at once.
			await first.json('/api/settings', 'PATCH', { listeningOtherApps: false });
			assert.deepEqual(await shown(), []);
			await first.json('/api/settings', 'PATCH', { listeningOtherApps: true });
			assert.deepEqual(await shown(), [['testuser', 'Song 4a']]);
			await first.json('/api/profile', 'PATCH', { shown: false });
			assert.deepEqual(await shown(), []);
			await first.json('/api/profile', 'PATCH', { shown: true });
			assert.deepEqual(await shown(), [['testuser', 'Song 4a']]);

			await playback('testuser', 'stopped', { songId: 's4a' });
			assert.deepEqual(await shown(), []);
		} finally {
			a.cancel();
			b.cancel();
			await playback('testuser', 'stopped');
			await first.json('/api/profile', 'PATCH', { shown: false });
			await first.json('/api/settings', 'PATCH', { listeningOtherApps: false });
		}
	});

	test('the token is in no answer, no line of the log and no file', async () => {
		const page = (await user.page('/settings?tab=history')).html;
		assert.ok(!page.includes(TOKEN));
		assert.ok(!on.output().includes(TOKEN), 'the token is in the log');
		// The log was written at debug, so the lines that could have carried it are there.
		assert.match(on.output(), /debug request .*path=\/api\/plugin\/navidrome/);
		assert.match(on.output(), /plugin-refused/);
		const files = readdirSync(on.dataDir, { recursive: true })
			.map((name) => join(on.dataDir, String(name)))
			.filter((file) => statSync(file).isFile());
		assert.ok(files.some((file) => file.endsWith('.db')), `files: ${files}`);
		for (const file of files) assert.ok(!readFileSync(file).includes(TOKEN), `the token is in ${file}`);
	});
});

describe('an AI assistant, through the MCP endpoint', () => {
	let on;

	before(async () => {
		// The session tests above end every older session of the shared client.
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		on = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			// Everything the server can write, for the test that looks for a token in it.
			env: { HEDDOHON_MCP: 'true', HEDDOHON_LOG_LEVEL: 'debug' }
		});
	});

	after(async () => {
		await on?.stop();
	});

	const told = (message) => `${message}\n--- app output ---\n${on.output()}`;

	/** A form action of the settings page, with what it answered out of devalue's flat form. */
	async function action(client, name, fields = {}) {
		const response = await client.request(`/settings?/${name}`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-sveltekit-action': 'true' },
			body: new URLSearchParams(fields).toString()
		});
		const result = await response.json();
		const flat = JSON.parse(result.data);
		const revive = (at) => {
			const value = flat[at];
			if (Array.isArray(value)) return value.map(revive);
			if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, to]) => [key, revive(to)]));
			return value;
		};
		return { type: result.type, status: result.status, data: revive(0) };
	}

	/** Makes a token from Settings, as a person does, and returns it. */
	async function makeToken(client, { name = 'Test assistant', writes = true } = {}) {
		const made = await action(client, 'makeMcpToken', writes ? { name, writes: 'on' } : { name });
		assert.equal(made.type, 'success', told(`no token was made: ${JSON.stringify(made)}`));
		assert.match(made.data.mcpToken.token, /^hhmcp_[\w-]{43}$/);
		return made.data.mcpToken;
	}

	let id = 0;
	/** One JSON-RPC message as a client posts it: no `Origin`, the token as a bearer. */
	const post = (token, message, { origin = null, headers = {}, url = on.url } = {}) =>
		fetch(`${url}/api/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				...(origin ? { origin } : {}),
				...(token ? { authorization: `Bearer ${token}` } : {}),
				...headers
			},
			body: typeof message === 'string' ? message : JSON.stringify(message)
		});
	const rpc = async (token, method, params = {}, options) => {
		const response = await post(token, { jsonrpc: '2.0', id: ++id, method, params }, options);
		assert.equal(response.status, 200, told(`${method} answered ${response.status}`));
		const body = await response.json();
		assert.equal(body.id, id);
		return body;
	};
	/** A tool's answer: what it returned, or its message where it failed. */
	const call = async (token, name, args = {}) => {
		const { result, error } = await rpc(token, 'tools/call', { name, arguments: args });
		if (error) return { error };
		const text = result.content[0].text;
		return result.isError ? { failed: text } : JSON.parse(text);
	};

	let client;
	let token;

	test('is not there unless turned on', async () => {
		// The shared app has no HEDDOHON_MCP.
		const response = await post('hhmcp_anything', { jsonrpc: '2.0', id: 1, method: 'initialize' }, { url: app.url });
		assert.equal(response.status, 404);
		assert.deepEqual(await response.json(), { error: 'not_found' });
		const page = (await user.page('/settings?tab=ai')).html;
		assert.ok(!page.includes('?/makeMcpToken'), 'Settings offers tokens on a server without the endpoint');
		// An administrator is shown the switch, off.
		assert.match(page, /Allow AI assistants[\s\S]*?<button\b(?=[^>]*\bid="switch-mcp")(?=[^>]*aria-checked="false")/);

		client = new Client(on.url);
		assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
		const fromEnvironment = (await client.page('/settings?tab=ai')).html;
		assert.ok(fromEnvironment.includes('?/makeMcpToken'));
		assert.ok(fromEnvironment.includes('Set by HEDDOHON_MCP in the environment.'));
	});

	test('is turned on and off by an administrator under Settings, where the environment does not decide it', async () => {
		const switchTo = (client, on) => action(client, 'saveMcp', on ? { mcp: 'on' } : {});
		const ping = (url, token = 'hhmcp_nothing') => post(token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { url });
		try {
			// The shared app has no HEDDOHON_MCP in its environment.
			assert.equal((await switchTo(user, true)).type, 'success');
			assert.equal((await ping(app.url)).status, 401, 'switched on, the endpoint is not there');
			const made = await makeToken(user, { name: 'Switched' });
			assert.equal((await ping(app.url, made.token)).status, 200);

			assert.equal((await switchTo(user, false)).type, 'success');
			assert.equal((await ping(app.url, made.token)).status, 404, 'switched off, a token still opens it');
			// The token stays listed, to be withdrawn.
			assert.ok((await user.page('/settings?tab=ai')).html.includes('Switched'));
			assert.match(app.output(), /mcp-switched/);

			subsonic.state.admin = false;
			try {
				assert.equal((await switchTo(user, true)).status, 403);
				assert.equal((await ping(app.url)).status, 404);
			} finally {
				subsonic.state.admin = true;
			}
			// Where the environment sets it, Settings does not change it.
			assert.equal((await switchTo(client, false)).status, 409);
			assert.equal((await ping(on.url)).status, 401);
			assert.equal((await action(user, 'withdrawMcpToken', { id: made.id })).type, 'success');
		} finally {
			await switchTo(user, false);
		}
	});

	test('takes a token made under Settings, and neither a session nor anything else in its place', async () => {
		({ token } = await makeToken(client));
		const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
		for (const [label, bearer, headers] of [
			['nothing', null, {}],
			['a made-up token', `hhmcp_${'A'.repeat(43)}`, {}],
			['the token without its prefix', token.slice(6), {}]
		]) {
			const response = await post(bearer, initialize, { headers });
			assert.equal(response.status, 401, label);
			assert.deepEqual(await response.json(), { error: 'not_authenticated' }, label);
		}
		// A signed-in browser's own request, its cookie and its own Origin, is not a client.
		const browser = await client.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(initialize) });
		assert.equal(browser.status, 401);

		const { result } = await rpc(token, 'initialize', initialize.params);
		assert.equal(result.protocolVersion, '2025-06-18');
		assert.equal(result.serverInfo.name, 'heddohon');
		assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
		// A version it does not know is answered with the newest.
		assert.equal((await rpc(token, 'initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25');
		assert.deepEqual((await rpc(token, 'ping')).result, {});
	});

	test('answers a client that sends no Origin, and refuses one from another origin', async () => {
		const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
		assert.equal((await post(token, ping)).status, 200);
		assert.equal((await post(token, ping, { origin: on.url })).status, 200);
		const elsewhere = await post(token, ping, { origin: 'https://evil.example' });
		assert.equal(elsewhere.status, 403);
		assert.deepEqual(await elsewhere.json(), { error: 'cross_origin_forbidden' });
		// Spelled another way, the path goes through the checks every route does,
		// and a client's request without `Origin` is refused there.
		const spelled = await fetch(`${on.url}/api/%6Dcp`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
			body: JSON.stringify(ping)
		});
		assert.equal(spelled.status, 403);
	});

	test('keeps to the transport: one message a request, and no stream', async () => {
		const auth = { authorization: `Bearer ${token}` };
		assert.equal((await fetch(`${on.url}/api/mcp`, { headers: auth })).status, 405);
		assert.equal((await fetch(`${on.url}/api/mcp`, { method: 'DELETE', headers: { ...auth, origin: on.url } })).status, 405);
		// SvelteKit 3 refuses a write with no Content-Type and no Origin of the
		// app's as a form could send it, ahead of the route.
		assert.equal((await fetch(`${on.url}/api/mcp`, { method: 'DELETE', headers: auth })).status, 403);
		// Without the token, those are refused as everything else is.
		assert.equal((await fetch(`${on.url}/api/mcp`)).status, 401);
		assert.equal((await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
		assert.equal((await post(token, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status, 400);
		assert.equal((await post(token, '{not json')).status, 400);
		assert.equal((await post(token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'mcp-protocol-version': '1999-01-01' } })).status, 400);
		// With its own Origin: without one, SvelteKit's own check refuses a body a form could send, with 403.
		assert.equal((await post(token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: on.url, headers: { 'content-type': 'text/plain' } })).status, 415);
		assert.equal((await rpc(token, 'resources/list')).error.code, -32601);
	});

	test('reads the library through the tools it lists', async () => {
		const { tools } = (await rpc(token, 'tools/list')).result;
		const names = tools.map((tool) => tool.name);
		for (const name of ['search', 'get_album', 'get_playlist', 'get_favourites', 'create_playlist', 'set_rating']) {
			assert.ok(names.includes(name), `${name} is not listed: ${names}`);
		}
		const search = tools.find((tool) => tool.name === 'search');
		assert.equal(search.annotations.readOnlyHint, true);
		assert.deepEqual(search.inputSchema.required, ['query']);
		assert.equal(tools.find((tool) => tool.name === 'delete_playlist').annotations.destructiveHint, true);

		const found = await call(token, 'search', { query: 'Artist 0003' });
		assert.ok(found.songs.some((song) => song.id === 's3a' && song.artist === 'Artist 0003' && song.quality === 'flac 16-bit 44.1kHz'), JSON.stringify(found));
		// Nothing a page needs and an assistant does not: no cover ids, no nulls.
		assert.ok(!JSON.stringify(found).includes('coverArt') && !JSON.stringify(found).includes('null'), JSON.stringify(found));

		const album = await call(token, 'get_album', { id: 'al3' });
		assert.equal(album.name, 'Album 3');
		assert.deepEqual(album.tracks.map((track) => track.id), ['s3a', 's3b']);

		subsonic.state.playlistEntries = ['s1a', 's2a', 's1a'];
		const playlist = await call(token, 'get_playlist', { id: 'pl1' });
		assert.deepEqual(playlist.entries.map((entry) => [entry.position, entry.id]), [[0, 's1a'], [1, 's2a'], [2, 's1a']]);
		subsonic.state.playlistEntries = ['s1a', 's2a'];

		assert.deepEqual(await call(token, 'get_album', { id: 'al99999' }), { failed: 'The music server has nothing with that id for this account.' });
		assert.deepEqual(await call(token, 'search', { query: 'x' }), { failed: 'query must be 2 to 200 characters' });
		assert.deepEqual(await call(token, 'list_albums', { sort: 'loudest' }), {
			failed: 'sort must be one of recentlyAdded, recentlyPlayed, mostPlayed, alphabetical, byArtist, byYear, random, starred'
		});
		assert.equal((await call(token, 'play_everything')).error.code, -32602);
	});

	test('writes to the music server, and the pages show it at once', async () => {
		subsonic.state.starred.delete('s5a');
		// Read once, so the favourites are held (`listings.ts`) when the write lands.
		assert.ok(!(await call(token, 'get_favourites')).songs?.some((song) => song.id === 's5a'));
		assert.deepEqual(await call(token, 'set_favourite', { kind: 'song', id: 's5a', favourite: true }), { id: 's5a', favourite: true });
		assert.ok(subsonic.state.starred.has('s5a'));
		assert.ok((await call(token, 'get_favourites')).songs.some((song) => song.id === 's5a' && song.favourite));

		assert.deepEqual(await call(token, 'set_rating', { id: 's5a', rating: 4 }), { id: 's5a', rating: 4 });
		assert.equal(subsonic.state.ratings.get('s5a'), 4);
		assert.deepEqual(await call(token, 'set_rating', { id: 's5a', rating: 6 }), { failed: 'rating must be a whole number from 0 to 5' });
		subsonic.state.ratings.delete('s5a');
		subsonic.state.starred.delete('s5a');

		subsonic.state.playlistUpdates.length = 0;
		assert.deepEqual(await call(token, 'add_to_playlist', { id: 'pl1', songIds: ['s7a', 's8a'] }), { id: 'pl1', added: 2 });
		assert.deepEqual(await call(token, 'remove_from_playlist', { id: 'pl1', positions: [0, 2, 2] }), { id: 'pl1', removed: 2 });
		assert.deepEqual(subsonic.state.playlistUpdates, [
			{ id: 'pl1', add: ['s7a', 's8a'], remove: [] },
			{ id: 'pl1', add: [], remove: [2, 0] }
		]);
		assert.deepEqual(await call(token, 'add_to_playlist', { id: 'pl1', songIds: [] }), { failed: 'songIds must hold at least one song id' });
		assert.equal(subsonic.state.playlistUpdates.length, 2);
	});

	test('with a token that only reads, is offered no write and takes none', async () => {
		const reader = (await makeToken(client, { name: 'Reads only', writes: false })).token;
		const { tools } = (await rpc(reader, 'tools/list')).result;
		assert.ok(tools.length >= 10);
		assert.ok(tools.every((tool) => tool.annotations.readOnlyHint), tools.map((tool) => tool.name).join());
		const starred = new Map(subsonic.state.starred);
		assert.equal((await call(reader, 'set_favourite', { kind: 'song', id: 's6a', favourite: true })).error.code, -32602);
		assert.deepEqual(subsonic.state.starred, starred);
		assert.ok(!(await rpc(reader, 'initialize')).result.instructions.includes('removed by position'));
	});

	test('lists its tokens under Settings, where each is withdrawn', async () => {
		const page = (await client.page('/settings?tab=account')).html;
		assert.ok(page.includes('Test assistant') && page.includes('Reads only'), 'the tokens are not listed');
		assert.ok(!page.includes(token), 'the page shows a token after it was made');

		const withdrawn = await makeToken(client, { name: 'Withdrawn' });
		assert.equal((await post(withdrawn.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
		assert.equal((await action(client, 'withdrawMcpToken', { id: withdrawn.id })).type, 'success');
		assert.equal((await post(withdrawn.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
		assert.equal((await action(client, 'withdrawMcpToken', { id: withdrawn.id })).status, 404);
		// Another account's token is out of reach.
		const other = new Client(on.url);
		assert.equal((await other.signIn({ username: 'seconduser', password: 'secondpass', backend: 'subsonic' })).status, 303);
		const theirs = await makeToken(other, { name: 'Theirs' });
		assert.equal((await action(client, 'withdrawMcpToken', { id: theirs.id })).status, 404);
		assert.equal((await post(theirs.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
	});

	test('ends with the account\'s sessions, as when the password changes', async () => {
		subsonic.state.username = 'mcpuser';
		subsonic.state.password = 'mcppass';
		try {
			const listener = new Client(on.url);
			assert.equal((await listener.signIn({ username: 'mcpuser', password: 'mcppass', backend: 'subsonic' })).status, 303);
			const { token: theirs } = await makeToken(listener);
			assert.equal((await post(theirs, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);

			// The music server rejects the stored credential: the token ends with the sessions.
			subsonic.state.password = 'changed';
			assert.deepEqual(await call(theirs, 'list_playlists'), {
				failed: 'The music server no longer accepts this account. Sign in to Heddohon again and make a new token under Settings.'
			});
			assert.equal((await post(theirs, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);

			// A sign-in with the new password, which `storeAccount` takes for a
			// changed one, ends a token made before it.
			const again = new Client(on.url);
			assert.equal((await again.signIn({ username: 'mcpuser', password: 'changed', backend: 'subsonic' })).status, 303);
			const { token: next } = await makeToken(again);
			subsonic.state.password = 'changed-again';
			const third = new Client(on.url);
			assert.equal((await third.signIn({ username: 'mcpuser', password: 'changed-again', backend: 'subsonic' })).status, 303);
			assert.equal((await post(next, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
		} finally {
			subsonic.state.username = 'testuser';
			subsonic.state.password = 'testpass';
		}
	});

	test('leaves no token in the database or the log', async () => {
		assert.ok(!on.output().includes(token), 'the token is in the log');
		const files = readdirSync(on.dataDir, { recursive: true })
			.map((name) => join(on.dataDir, name))
			.filter((file) => statSync(file).isFile());
		assert.ok(files.some((file) => file.endsWith('.db')), `files: ${files}`);
		for (const file of files) assert.ok(!readFileSync(file).includes(token), `the token is in ${file}`);
	});
});

describe('whose a playlist is, and who sees it', () => {
	// The session tests above end every older session of the shared client.
	before(async () => {
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});

	const listed = async (client) => (await (await client.request('/api/playlists')).json()).playlists;
	const patch = (client, id, body) => client.json(`/api/playlists/${id}`, 'PATCH', body);
	const share = (client, id) => client.json('/api/shares', 'POST', { kind: 'playlist', id });

	test('on Navidrome lists the account\'s own and the public ones, never another\'s private one', async () => {
		const playlists = await listed(user);
		assert.deepEqual(
			playlists.map(({ id, editable, isPublic, owner }) => ({ id, editable, isPublic, owner })),
			[
				{ id: 'pl1', editable: true, isPublic: false, owner: 'testuser' },
				{ id: 'pl2', editable: false, isPublic: true, owner: 'seconduser' }
			]
		);
	});

	test('makes the account\'s own public and private again', async () => {
		try {
			const made = await patch(user, 'pl1', { public: true });
			assert.equal(made.status, 200, explain('making it public failed'));
			assert.deepEqual(await made.json(), { id: 'pl1', public: true });
			assert.equal(subsonic.state.playlistPublic, true);
			assert.equal((await listed(user))[0].isPublic, true);
			assert.match((await user.page('/playlists/pl1')).html, /Make private/);
			assert.equal((await patch(user, 'pl1', { public: 'yes' })).status, 400);
		} finally {
			await patch(user, 'pl1', { public: false });
		}
		assert.equal(subsonic.state.playlistPublic, false);
	});

	test('another user\'s is read only, cannot be shared, and a refused change signs nobody out', async () => {
		const page = (await user.page('/playlists/pl2')).html;
		assert.match(page, /By seconduser, read only/);
		assert.doesNotMatch(page, /Make public|Make private|>\s*Rename\s*</);

		const refused = await patch(user, 'pl2', { name: 'Mine now' });
		assert.equal(refused.status, 403);
		// Navidrome's code 50 was taken for a rejected password, which ended every
		// session of the account.
		assert.equal((await user.request('/api/settings')).status, 200, 'a refused change signed the account out');
		assert.equal((await share(user, 'pl2')).status, 403);
	});

	test('on Jellyfin, which names no owner, tells its own from another\'s public one', async () => {
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
		const playlists = await listed(client);
		assert.deepEqual(
			playlists.map(({ id, editable, isPublic }) => ({ id, editable, isPublic })),
			[
				{ id: 'jpl', editable: true, isPublic: true },
				{ id: 'jother', editable: false, isPublic: true }
			]
		);
		// Held: the picker lists them each time it opens.
		const asked = jellyfin.calls.get('GET /Playlists/jpl/Users');
		await listed(client);
		assert.equal(jellyfin.calls.get('GET /Playlists/jpl/Users'), asked, 'whose a playlist is was asked again');
		try {
			assert.equal((await patch(client, 'jpl', { public: false })).status, 200);
			assert.equal(jellyfin.state.playlistPublic, false);
			// A change made here shows at once.
			assert.equal((await listed(client)).find((playlist) => playlist.id === 'jpl').isPublic, false);
		} finally {
			jellyfin.state.playlistPublic = true;
		}
		// Taken for the account's own while Jellyfin named no owner.
		assert.equal((await share(client, 'jother')).status, 403);
		assert.equal((await patch(client, 'jother', { public: false })).status, 403);
		assert.equal((await client.request('/api/settings')).status, 200, 'a refused change signed the account out');
	});
});

describe('smart playlists', () => {
	before(async () => {
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});
	afterEach(() => {
		subsonic.state.smart.clear();
		subsonic.state.smartWrites.length = 0;
	});

	const make = (client, name, rules) => client.json('/api/playlists/smart', 'POST', { name, rules });
	const setRules = (client, id, rules) => client.json(`/api/playlists/${id}/rules`, 'PUT', { rules });
	const listed = async (client) => (await (await client.request('/api/playlists')).json()).playlists;
	const valid = () => ({
		match: 'all',
		rules: [
			{ field: 'playcount', op: 'gt', value: 3 },
			{ field: 'lastplayed', op: 'notInTheLast', value: 90 }
		],
		sort: 'lastplayed',
		order: 'desc',
		limit: 50
	});
	/** A smart playlist put on the mock as Navidrome or an `.nsp` file left it. */
	const held = (id, entry) => subsonic.state.smart.set(id, { name: id, owner: null, public: false, path: '', ...entry });
	/** A page's words, without the marks Svelte leaves between the parts of a block. */
	const words = async (client, path) => {
		let html = (await client.page(path)).html;
		// Again until nothing changes, so a mark that removing another one joins up goes too.
		for (let before = ''; before !== html; ) [before, html] = [html, html.replace(/<!--[\s\S]*?-->/g, '')];
		return html;
	};

	test('a new one is checked here and sent in Navidrome\'s format', async () => {
		const refused = [
			{ ...valid(), rules: [] },
			{ ...valid(), rules: Array.from({ length: 21 }, () => ({ field: 'year', op: 'gt', value: 1990 })) },
			{ ...valid(), match: 'none' },
			{ ...valid(), rules: [{ field: 'nosuchfield', op: 'gt', value: 1 }] },
			{ ...valid(), rules: [{ field: 'year', op: 'bogus', value: 1 }] },
			{ ...valid(), rules: [{ field: 'year', op: 'contains', value: '19' }] },
			{ ...valid(), rules: [{ field: 'genre', op: 'contains', value: '  ' }] },
			{ ...valid(), rules: [{ field: 'genre', op: 'is', value: 'x'.repeat(201) }] },
			{ ...valid(), rules: [{ field: 'year', op: 'inTheRange', value: [2000, 1990] }] },
			{ ...valid(), rules: [{ field: 'rating', op: 'gt', value: 6 }] },
			{ ...valid(), rules: [{ field: 'year', op: 'gt', value: 1990.5 }] },
			{ ...valid(), rules: [{ field: 'lastplayed', op: 'inTheLast', value: 0 }] },
			{ ...valid(), rules: [{ field: 'loved', op: 'is', value: 'yes' }] },
			{ ...valid(), rules: [{ field: 'genre', op: 'is', value: { $ne: 1 } }] },
			{ ...valid(), sort: 'path' },
			{ ...valid(), order: 'up' },
			{ ...valid(), limit: 1001 },
			{ ...valid(), limit: 0 },
			null
		];
		for (const rules of refused) {
			const answer = await make(user, 'Not made', rules);
			assert.equal(answer.status, 400, `taken: ${JSON.stringify(rules)}`);
		}
		assert.equal((await make(user, '', valid())).status, 400);
		assert.equal((await make(user, 'x'.repeat(201), valid())).status, 400);
		assert.equal(subsonic.state.smartMade, 0, 'a refused rule set reached the music server');

		const made = await make(user, '  Forgotten favourites ', valid());
		assert.equal(made.status, 201, explain('the smart playlist was not made'));
		const { id } = await made.json();
		const kept = subsonic.state.smart.get(id);
		assert.equal(kept.name, 'Forgotten favourites');
		assert.equal(kept.public, false);
		assert.deepEqual(kept.rules, {
			all: [{ gt: { playcount: 3 } }, { notInTheLast: { lastplayed: 90 } }],
			sort: 'lastplayed',
			order: 'desc',
			limit: 50
		});

		// No limit is every song that matches; a range is two numbers.
		const open = await make(user, 'Nineties', { match: 'any', rules: [{ field: 'year', op: 'inTheRange', value: [1990, 1999] }, { field: 'loved', op: 'is', value: true }], sort: 'random', order: 'asc', limit: null });
		assert.equal(open.status, 201);
		assert.deepEqual(subsonic.state.smart.get((await open.json()).id).rules, {
			any: [{ inTheRange: { year: [1990, 1999] } }, { is: { loved: true } }],
			sort: 'random',
			order: 'asc'
		});
	});

	test('is listed as smart, plays, and takes no songs added, removed or moved', async () => {
		held('sm-own', { name: 'Forgotten', rules: { all: [{ gt: { playcount: 3 } }], sort: 'playcount', order: 'desc', limit: 25 } });
		const playlists = await listed(user);
		assert.deepEqual(
			playlists.filter(({ id }) => id === 'pl1' || id === 'sm-own').map(({ id, editable, tracksEditable }) => ({ id, editable, tracksEditable })),
			[
				{ id: 'pl1', editable: true, tracksEditable: true },
				{ id: 'sm-own', editable: true, tracksEditable: false }
			]
		);

		const list = (await user.page('/playlists')).html;
		assert.match(list, /New smart playlist/);
		assert.match(list, /smart · 3 tracks/);

		const page = await user.page('/playlists/sm-own');
		assert.equal(page.response.status, 200, explain('the smart playlist page failed'));
		assert.match(page.html, /Smart, private/);
		assert.match(page.html, /Play count is more than 3; by play count, descending, 25 songs at most\./);
		assert.match(page.html, />\s*Edit rules\s*</);
		assert.match(page.html, /Song 5a/);

		const songs = await user.json('/api/tracks', 'POST', { source: 'playlist', id: 'sm-own' });
		assert.equal(songs.status, 200);
		assert.deepEqual((await songs.json()).songs.map((song) => song.id), ['s5a', 's6a', 's7a']);

		// The music server refuses, and the account stays signed in.
		assert.equal((await user.json('/api/playlists/sm-own/tracks', 'POST', { songIds: ['s1a'] })).status, 403);
		assert.equal((await user.json('/api/playlists/sm-own/tracks', 'DELETE', { indices: [0] })).status, 403);
		assert.equal((await user.request('/api/settings')).status, 200, 'a refused change signed the account out');
	});

	test('its rules change, and nothing else is sent with them', async () => {
		held('sm-own', { rules: { all: [{ gt: { playcount: 3 } }] } });
		assert.equal((await setRules(user, 'sm-own', { ...valid(), rules: [{ field: 'genre', op: 'zz', value: 'x' }] })).status, 400);
		assert.equal(subsonic.state.smartWrites.length, 0);

		const next = { match: 'any', rules: [{ field: 'genre', op: 'contains', value: 'jazz' }, { field: 'year', op: 'lt', value: 1970 }], sort: 'year', order: 'asc', limit: 100 };
		const changed = await setRules(user, 'sm-own', next);
		assert.equal(changed.status, 200, explain('the rules were not saved'));
		assert.deepEqual(subsonic.state.smartWrites, [
			{ rules: { any: [{ contains: { genre: 'jazz' } }, { lt: { year: 1970 } }], sort: 'year', order: 'asc', limit: 100 } }
		]);
		assert.match((await user.page('/playlists/sm-own')).html, /Genre contains “jazz”, or year is less than 1970; by year, ascending, 100 songs at most\./);

		// A playlist made by hand is not made smart, and an unknown one is not found.
		assert.equal((await setRules(user, 'pl1', valid())).status, 404);
		assert.equal((await setRules(user, 'nosuch', valid())).status, 404);
		assert.equal(subsonic.state.smartWrites.length, 1);
	});

	test('rules from a file, or beyond what the editor edits, are shown and left alone', async () => {
		held('sm-file', { path: '/music/playlists/recent.nsp', rules: { all: [{ inTheLast: { dateadded: 30 } }], sort: 'dateadded', order: 'desc' } });
		const fromFile = await words(user, '/playlists/sm-file');
		assert.match(fromFile, /Added in the last 30 days; by added, descending\. +A file on the music server defines them\./);
		assert.doesNotMatch(fromFile, /Edit rules/);
		assert.equal((await setRules(user, 'sm-file', valid())).status, 409);

		// Groups in groups, a tag, another playlist, a limit in percent.
		const beyond = [
			{ all: [{ any: [{ is: { loved: true } }, { gt: { rating: 3 } }] }] },
			{ all: [{ contains: { mood: 'calm' } }] },
			{ all: [{ inPlaylist: { id: 'pl1' } }] },
			{ all: [{ gt: { year: 1990 } }], limitPercent: 10 },
			{ all: [{ is: { loved: true, genre: 'Rock' } }] }
		];
		for (const [n, rules] of beyond.entries()) {
			held(`sm-beyond-${n}`, { rules });
			const page = (await user.page(`/playlists/sm-beyond-${n}`)).html;
			assert.match(page, /Its rules use more than Heddohon edits; change them in Navidrome\./, JSON.stringify(rules));
			assert.doesNotMatch(page, /Edit rules/, JSON.stringify(rules));
		}
		assert.equal(subsonic.state.smartWrites.length, 0);

		// As an `.nsp` file may write them: keys in any case, numbers as strings, no limit as 0.
		held('sm-loose', { rules: { ALL: [{ GT: { PlayCount: '3' } }, { is: { loved: 'true' } }], Sort: 'Random', limit: 0 } });
		assert.match((await user.page('/playlists/sm-loose')).html, /Play count is more than 3, and favourite is yes; in random order\./);

		// Navidrome 0.66.0's signed and comma-separated sort strings are the editor's.
		held('sm-signed', { rules: { all: [{ gt: { year: 1990 } }], sort: '-album,+title' } });
		const signed = await words(user, '/playlists/sm-signed');
		assert.match(signed, /Year is more than 1990; by album, descending, then by title, ascending\./);
		assert.match(signed, /Edit rules/);
		const saved = await setRules(user, 'sm-signed', {
			match: 'all',
			rules: [{ field: 'year', op: 'gt', value: 1990 }],
			sort: 'album',
			order: 'desc',
			then: [{ field: 'title', order: 'asc' }],
			limit: null
		});
		assert.equal(saved.status, 200, explain('the signed sort was not saved'));
		assert.deepEqual(subsonic.state.smartWrites.at(-1).rules, {
			all: [{ gt: { year: 1990 } }],
			sort: '-album,title'
		});
	});

	test('another user\'s public one is read only', async () => {
		held('sm-theirs', { owner: 'seconduser', public: true, rules: { all: [{ gt: { playcount: 1 } }] } });
		const page = (await user.page('/playlists/sm-theirs')).html;
		assert.match(page, /Smart, by seconduser, read only/);
		assert.doesNotMatch(page, /Edit rules|>\s*Rename\s*</);
		assert.equal((await setRules(user, 'sm-theirs', valid())).status, 403);
		assert.equal((await user.request('/api/settings')).status, 200, 'a refused change signed the account out');
	});

	test('is renamed, made public and deleted as any other', async () => {
		held('sm-own', { name: 'Before', rules: { all: [{ gt: { playcount: 3 } }] } });
		assert.equal((await user.json('/api/playlists/sm-own', 'PATCH', { name: 'After', public: true })).status, 200);
		assert.equal(subsonic.state.smart.get('sm-own').name, 'After');
		assert.equal(subsonic.state.smart.get('sm-own').public, true);
		assert.equal((await user.request('/api/playlists/sm-own', { method: 'DELETE' })).status, 200);
		assert.equal(subsonic.state.smart.has('sm-own'), false);
	});

	test('a Subsonic server that is not Navidrome offers none, and Jellyfin offers the ones Heddohon keeps', async () => {
		const navidrome = subsonic.state.navidrome;
		subsonic.state.navidrome = null;
		try {
			await asFreshAccount('plainsubsonic', async (client) => {
				const page = await client.page('/playlists');
				assert.equal(page.response.status, 200);
				assert.doesNotMatch(page.html, /New smart playlist/);
				assert.equal((await make(client, 'Nope', valid())).status, 404);
			});
		} finally {
			subsonic.state.navidrome = navidrome;
		}
		const client = new Client(app.url);
		assert.equal((await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
		// Jellyfin has none of its own; Heddohon keeps them (`smart playlists on
		// Jellyfin` below). A playlist made by hand still has no rules to change.
		assert.match((await client.page('/playlists')).html, /New smart playlist/);
		assert.equal((await setRules(client, 'jpl', valid())).status, 404);
		// The picker still lists the playlists songs can be added to.
		assert.deepEqual((await listed(client)).map(({ id, tracksEditable }) => ({ id, tracksEditable })), [
			{ id: 'jpl', tracksEditable: true },
			{ id: 'jother', tracksEditable: false }
		]);
	});
});

describe('smart playlists on Jellyfin', () => {
	// Jellyfin has none of its own (#237): Heddohon keeps the rules, works the
	// songs out from the library read with the account's credential, and writes
	// them into a real Jellyfin playlist.
	const client = new Client('');
	const album = (name) => ({ match: 'all', rules: [{ field: 'album', op: 'is', value: name }], sort: 'title', order: 'asc', limit: null });
	const entries = (id) => jellyfin.state.made.get(id)?.entries.map((entry) => entry.songId);
	before(async () => {
		client.base = app.url;
		assert.equal((await client.signIn({ username: 'jfuser', password: 'jfpass', backend: 'jellyfin' })).status, 303);
	});
	afterEach(() => {
		jellyfin.state.played = [];
	});
	after(() => {
		// Later checks list this user's Jellyfin playlists.
		jellyfin.state.made.clear();
	});

	test('a new one is a Jellyfin playlist holding the songs its rules match, in their order', async () => {
		const made = await client.json('/api/playlists/smart', 'POST', { name: 'Second album', rules: album('Second') });
		assert.equal(made.status, 201);
		const { id } = await made.json();
		assert.match(id, /^jsm\d+$/, 'no playlist was made on Jellyfin');
		assert.deepEqual(entries(id), ['t1', 't2', 't3']);

		// Listed as smart, and its page shows the rules and takes no edits by hand.
		assert.match((await client.page('/playlists')).html, /smart/);
		const { response, html } = await client.page(`/playlists/${id}`);
		assert.equal(response.status, 200);
		assert.match(html, /Album is “Second”/);
		const edit = await client.json(`/api/playlists/${id}/tracks`, 'POST', { songIds: ['jt1'] });
		assert.equal(edit.status, 409, 'a hand edit would be undone by the next evaluation');
		assert.deepEqual(entries(id), ['t1', 't2', 't3']);
	});

	test('new rules rewrite its songs, and a rule on a field Jellyfin lacks is refused', async () => {
		const { id } = await (await client.json('/api/playlists/smart', 'POST', { name: 'To change', rules: album('Second') })).json();
		const changed = await client.json(`/api/playlists/${id}/rules`, 'PUT', { rules: album('First') });
		assert.equal(changed.status, 200);
		assert.deepEqual(entries(id), ['jt1', 'jt2', 'jt3']);

		// Jellyfin keeps no ratings, so a rating rule would match nothing.
		const rated = await client.json(`/api/playlists/${id}/rules`, 'PUT', {
			rules: { match: 'all', rules: [{ field: 'rating', op: 'gt', value: 3 }], sort: 'title', order: 'asc', limit: null }
		});
		assert.equal(rated.status, 400);
		assert.deepEqual(entries(id), ['jt1', 'jt2', 'jt3']);
	});

	test('its songs are worked out again when its page opens past the refresh time', async () => {
		const played = { match: 'all', rules: [{ field: 'playcount', op: 'gt', value: 0 }], sort: 'playcount', order: 'desc', limit: null };
		const { id } = await (await client.json('/api/playlists/smart', 'POST', { name: 'Played', rules: played })).json();
		assert.deepEqual(entries(id), []);

		jellyfin.state.played = [{ Id: 't2', AlbumId: 'b2', PlayCount: 4, LastPlayedDate: '2026-11-01T10:00:00Z' }];
		// Within the refresh time the page shows what was written.
		await client.page(`/playlists/${id}`);
		assert.deepEqual(entries(id), []);

		const { default: Database } = await import('better-sqlite3');
		const database = new Database(join(app.dataDir, 'heddohon.db'));
		try {
			assert.equal(database.prepare('UPDATE smart_playlists SET evaluated_at = 0 WHERE playlist_id = ?').run(id).changes, 1);
		} finally {
			database.close();
		}
		await client.page(`/playlists/${id}`);
		assert.deepEqual(entries(id), ['t2']);
	});

	test('a deleted one takes its rules with it', async () => {
		const { id } = await (await client.json('/api/playlists/smart', 'POST', { name: 'Gone', rules: album('Second') })).json();
		assert.equal((await client.request(`/api/playlists/${id}`, { method: 'DELETE' })).status, 200);
		assert.equal(jellyfin.state.made.has(id), false);
		assert.equal((await client.json(`/api/playlists/${id}/rules`, 'PUT', { rules: album('First') })).status, 404);
	});

	test('descending album order reverses discs and tracks inside an album', async () => {
		jellyfin.state.multiDisc = true;
		try {
			const rules = {
				match: 'all',
				rules: [{ field: 'album', op: 'is', value: 'Discs' }],
				sort: 'album',
				order: 'desc',
				limit: null
			};
			const made = await client.json('/api/playlists/smart', 'POST', { name: 'Discs backwards', rules });
			assert.equal(made.status, 201, explain('the multi-disc smart playlist was not made'));
			assert.deepEqual(entries((await made.json()).id), ['md4', 'md3', 'md2', 'md1']);
		} finally {
			jellyfin.state.multiDisc = false;
		}
	});

	test('a title sort uses Jellyfin\'s SortName where it sends one', async () => {
		jellyfin.state.sortNames.set('t1', 'zzz');
		jellyfin.state.sortNames.set('t2', 'aaa');
		try {
			const made = await client.json('/api/playlists/smart', 'POST', {
				name: 'By sort name',
				rules: {
					match: 'all',
					rules: [{ field: 'album', op: 'is', value: 'Second' }],
					sort: 'title',
					order: 'asc',
					limit: null
				}
			});
			assert.equal(made.status, 201);
			assert.deepEqual(entries((await made.json()).id), ['t2', 't3', 't1']);
		} finally {
			jellyfin.state.sortNames.clear();
		}
	});
});

describe('daily mixes', () => {
	const play = (client, songId) => client.json('/api/playback', 'POST', { songId, event: 'stop', position: 100, completed: true });
	const mix = async (client, n) => {
		const response = await client.json('/api/tracks', 'POST', { source: 'daily', id: String(n) });
		return { status: response.status, songs: response.ok ? (await response.json()).songs : null };
	};
	const artistOf = (id) => Number(/^s(\d+)/.exec(id)[1]);

	test('are none for an account with nothing played, until it plays something', async () => {
		subsonic.state.mixSize = 20;
		try {
			await asFreshAccount('mixnone', async (client) => {
				assert.equal((await mix(client, 1)).status, 404);
				assert.equal((await client.page('/mixes/1')).response.status, 404);
				// The same day: the empty answer was not kept for it.
				for (const id of ['s20a', 's20a']) await play(client, id);
				assert.equal((await mix(client, 1)).status, 200, 'the first plays of the day made no mix until the next day');
			});
		} finally {
			subsonic.state.mixSize = 0;
		}
	});

	test('are made from the artists played most, leave out what was just played, and hold all day', async () => {
		subsonic.state.mixSize = 20;
		try {
			await asFreshAccount('mixer', async (client) => {
				// Artist 5 played most, then 9, then 12.
				for (const id of ['s5a', 's5a', 's5b', 's9a', 's9a', 's12a']) assert.equal((await play(client, id)).status, 200);
				subsonic.calls.reset();

				const first = await mix(client, 1);
				assert.equal(first.status, 200, explain('the first mix was not made'));
				const ids = first.songs.map((song) => song.id);
				assert.ok(ids.length >= 10 && ids.length <= 40, `${ids.length} songs`);
				for (const played of ['s5a', 's5b', 's9a', 's12a']) assert.ok(!ids.includes(played), `${played} was played today and is in the mix`);
				// What is like artist 5 is artists 6 onwards in the mock.
				assert.ok(ids.every((id) => artistOf(id) > 5 && artistOf(id) <= 25), ids.join());
				const perArtist = Object.values(Object.groupBy(ids, artistOf)).map((list) => list.length);
				assert.ok(Math.max(...perArtist) <= 3, 'more than three songs of one artist');
				// One mix for each of the three artists. What is like 9 overlaps what is
				// like 5, and the songs mix 1 has go to the end of mix 2.
				const second = await mix(client, 2);
				const third = await mix(client, 3);
				assert.equal(second.status, 200);
				assert.equal(third.status, 200);
				assert.equal((await mix(client, 4)).status, 404);
				const inFirst = new Set(ids);
				const repeats = second.songs.map((song) => inFirst.has(song.id));
				assert.ok(repeats.indexOf(true) === -1 || !repeats.slice(repeats.indexOf(true)).includes(false), 'a song of mix 1 came before a new one in mix 2');
				assert.ok(!inFirst.has(second.songs[0].id), 'mix 2 starts with a song of mix 1');

				// Held: asked again, the music server is not.
				const made = subsonic.calls.get('getSimilarSongs');
				assert.deepEqual((await mix(client, 1)).songs.map((song) => song.id), ids);
				assert.equal(subsonic.calls.get('getSimilarSongs'), made);

				const page = (await client.page('/mixes/1')).html;
				assert.match(page, /Daily mix 1/);

				// The next day, they are made again.
				const { default: Database } = await import('better-sqlite3');
				const database = new Database(join(app.dataDir, 'heddohon.db'));
				try {
					database.prepare("UPDATE daily_mixes SET made_on = '2000-01-01'").run();
				} finally {
					database.close();
				}
				assert.equal((await mix(client, 1)).status, 200);
				assert.ok(subsonic.calls.get('getSimilarSongs') > made, 'yesterday\'s mixes were served today');
			});
		} finally {
			subsonic.state.mixSize = 0;
		}
	});

	test('on a Navidrome that finds nothing alike, are filled from the artist\'s genre', async () => {
		subsonic.state.songGenre = 'Jazz';
		try {
			await asFreshAccount('mixgenre', async (client) => {
				for (const id of ['s7a', 's7a']) await play(client, id);
				const made = await mix(client, 1);
				assert.equal(made.status, 200, explain('no mix without similar songs'));
				assert.ok(made.songs.every((song) => artistOf(song.id) >= 100), made.songs.map((song) => song.id).join());
				const perArtist = Object.values(Object.groupBy(made.songs, (song) => artistOf(song.id))).map((list) => list.length);
				assert.deepEqual(perArtist, [3, 3, 3, 3, 3, 3], 'not three of each of the six artists');
			});
		} finally {
			subsonic.state.songGenre = null;
		}
	});
});

describe('the library report', () => {
	// The session tests above end every older session of the shared client.
	before(async () => {
		assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});

	async function made(client) {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const status = await (await client.request('/api/library-report')).json();
			if (status.state !== 'running') return status;
			assert.ok(Date.now() < deadline, 'the report was not made in 10s');
			await new Promise((done) => setTimeout(done, 100));
		}
	}

	test('is an administrator\'s', async () => {
		subsonic.state.admin = false;
		try {
			assert.equal((await user.request('/api/library-report', { method: 'POST' })).status, 403);
			assert.doesNotMatch((await user.page('/settings?tab=storage')).html, /Library report/);
		} finally {
			subsonic.state.admin = true;
		}
		assert.match((await user.page('/settings?tab=storage')).html, /Library report/);
	});

	test('counts the whole library by format, and finds albums in two formats and held twice', async () => {
		subsonic.state.lossy.add(3);
		subsonic.state.copied.add(4);
		try {
			const started = await user.request('/api/library-report', { method: 'POST' });
			assert.equal(started.status, 200, explain('the report did not start'));
			const status = await made(user);
			assert.equal(status.state, 'done', explain(JSON.stringify(status)));
			const r = status.report;
			// 250 artists of two songs each, in one page of 500 and an empty one.
			assert.equal(r.tracks, 500);
			assert.equal(r.artists, 250);
			assert.deepEqual(r.formats.map(({ format, tracks }) => ({ format, tracks })), [
				{ format: 'flac', tracks: 499 },
				{ format: 'mp3', tracks: 1 }
			]);
			assert.equal(r.lossless, 499);
			assert.deepEqual(r.resolutions, [{ label: '16-bit 44.1kHz', tracks: 499 }]);
			assert.deepEqual(r.mixed.map((album) => [album.id, album.formats]), [['al3', ['flac', 'mp3']]]);
			assert.equal(r.duplicateCount, 1);
			assert.deepEqual(r.duplicates[0].albums.map((album) => album.id).sort(), ['al4', 'al4-copy']);
			// The mock sends no ReplayGain, genre or year.
			assert.equal(r.withoutReplayGain, 500);
			assert.equal(r.withoutReplayGainAlbums.length, 50);

			const page = (await user.page('/settings?tab=storage')).html;
			assert.match(page, /Formats/);
			assert.match(page, /1 album in more than one format/);
		} finally {
			subsonic.state.lossy.clear();
			subsonic.state.copied.clear();
		}
	});
});
