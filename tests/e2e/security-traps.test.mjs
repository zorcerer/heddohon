/**
 * Common bypass traps in one place: encoded paths at the session gate,
 * cross-origin and missing-Origin writes, MCP and plugin token boundaries,
 * open-redirect spellings of `next`, login form fields that change the
 * action, prototype-shaped settings payloads, token confusion, and cast and
 * share address tampering and revocation.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, startApp } from './harness.mjs';
import { startJellyfin, startSubsonic } from './mocks.mjs';

const PLUGIN_TOKEN = 'p'.repeat(64);

let subsonic;
let jellyfin;
let app;
let user;

before(async () => {
	subsonic = await startSubsonic({ artistCount: 5 });
	jellyfin = await startJellyfin();
	app = await startApp({
		subsonicUrl: subsonic.url,
		jellyfinUrl: jellyfin.url,
		env: { HEDDOHON_MCP: 'true', HEDDOHON_NAVIDROME_PLUGIN_TOKEN: PLUGIN_TOKEN }
	});
	user = new Client(app.url);
	assert.equal((await user.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
});

after(async () => {
	await app?.stop();
	await subsonic?.close();
	await jellyfin?.close();
});

test('encoded paths and dot segments do not slip past the session gate', async () => {
	const paths = [
		'/api/settings',
		'/%61pi/settings',
		'/api/%73ettings',
		'/api/settings/',
		'/share/%2e%2e/api/settings',
		'/share/..%2fapi/settings',
		'/settings%2F..%2Fapi%2Fsettings',
		'/api/mcp/../settings',
		'/api/%6Dcp'
	];
	for (const path of paths) {
		const response = await new Client(app.url).request(path, { headers: { accept: 'text/html' } });
		assert.notEqual(response.status, 200, `${path} answered 200 without a session`);
		assert.notEqual(response.status, 500, `${path} failed open`);
	}
});

test('writes are refused for a missing, null, foreign or suffixed Origin, on encoded paths too', async () => {
	const before = await (await user.request('/api/settings')).json();
	const attempts = [
		{ origin: null },
		{ origin: 'null' },
		{ origin: 'https://evil.example' },
		{ origin: `${app.url}.evil.example` },
		{ origin: `${app.url}/` },
		{ path: '/%61pi/settings', origin: 'https://evil.example' }
	];
	for (const { path = '/api/settings', origin } of attempts) {
		const response = await user.json(path, 'PATCH', { theme: 'light' }, origin === null ? { origin: null } : { origin });
		assert.equal(response.status, 403, `${path} from ${origin}`);
	}
	const after = await (await user.request('/api/settings')).json();
	assert.equal(after.theme, before.theme, 'a refused write changed the setting');
});

test('a cross-origin preflight is not answered with CORS permission', async () => {
	const response = await new Client(app.url).request('/api/settings', {
		method: 'OPTIONS',
		origin: null,
		headers: { origin: 'https://evil.example', 'access-control-request-method': 'PATCH' }
	});
	assert.equal(response.headers.get('access-control-allow-origin'), null);
	assert.equal(response.headers.get('access-control-allow-methods'), null);
	assert.equal(response.status, 401);
});

test('the plugin route takes its bearer token plus same-origin, and nothing in its place', async () => {
	const plugin = (headers, origin = app.url, query = '') =>
		fetch(`${app.url}/api/plugin/navidrome${query}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json', ...(origin ? { origin } : {}), ...headers },
			body: JSON.stringify({ v: 1, type: 'poll' })
		});
	assert.equal((await plugin({}, null)).status, 403, 'no Origin');
	assert.equal((await plugin({ authorization: `Bearer ${PLUGIN_TOKEN}` }, 'https://evil.example')).status, 403);
	const offered = await plugin({ authorization: `Bearer ${PLUGIN_TOKEN}` });
	assert.equal(offered.status, 200);
	const wrong = await plugin({ authorization: 'Bearer wrong-token' });
	assert.equal(wrong.status, 401);
	const queryOnly = await plugin({}, app.url, `?token=${PLUGIN_TOKEN}`);
	assert.equal(queryOnly.status, 401);
	const wrongScheme = await plugin({ authorization: `Basic ${PLUGIN_TOKEN}` });
	assert.equal(wrongScheme.status, 401);
});

test('the MCP route reads its token alone, never a session cookie, and checks any Origin sent', async () => {
	const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
	const post = (headers, origin = null) =>
		fetch(`${app.url}/api/mcp`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json', ...(origin ? { origin } : {}), ...headers },
			body
		});
	const session = `heddohon_session=${user.cookies.get('heddohon_session')}`;
	assert.equal((await post({ cookie: session })).status, 401, 'a session cookie opened MCP');
	assert.equal((await post({ cookie: session, authorization: 'Bearer hhmcp_invalid' })).status, 401);
	assert.equal((await post({ cookie: session }, 'https://evil.example')).status, 403);
	assert.equal((await post({}, null)).status, 401);
	// The exact-path exception does not reach the encoded spelling.
	assert.equal(
		(
			await fetch(`${app.url}/api/%6Dcp`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: 'Bearer hhmcp_invalid' },
				body
			})
		).status,
		403
	);
	const get = await fetch(`${app.url}/api/mcp`, { headers: { cookie: session, accept: 'application/json' } });
	assert.equal(get.status, 401);
});

test('every spelling of next stays on this origin', async () => {
	const payloads = [
		'//evil.example',
		'/\\evil.example',
		'/%09/evil.example',
		'/.//evil.example',
		'/..//evil.example',
		'/%2e//evil.example',
		'http://evil.example',
		'https://evil.example/path',
		'javascript:alert(1)',
		'/https://evil.example',
		'/%5cevil.example',
		'///evil.example'
	];
	for (const next of payloads) {
		const client = new Client(app.url);
		const response = await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic', next });
		assert.equal(response.status, 303, `next=${next}`);
		const location = response.headers.get('location');
		assert.ok(location && location.startsWith('/') && !location.startsWith('//'), `next=${next} left to ${location}`);
		assert.equal(new URL(location, app.url).origin, app.url, `next=${next} left the origin`);
	}
});

test('a code or cancel field on the password form does not sign in', async () => {
	for (const extra of [{ code: '123456' }, { cancel: '1' }]) {
		const client = new Client(app.url);
		const response = await client.request('/login', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
			body: new URLSearchParams({ username: 'testuser', password: 'testpass', backend: 'subsonic', ...extra }).toString()
		});
		assert.notEqual(response.status, 303, `the ${Object.keys(extra)[0]} form signed in`);
		assert.equal([...client.cookies.keys()].some((name) => name.includes('heddohon_session')), false);
	}
});

test('prototype-shaped settings fields do not pollute or change settings', async () => {
	const before = await (await user.request('/api/settings')).json();
	const raw = '{"__proto__":{"theme":"light"},"constructor":{"prototype":{"theme":"light"}},"theme":"__proto__"}';
	const response = await user.request('/api/settings', {
		method: 'PATCH',
		headers: { 'content-type': 'application/json', accept: 'application/json' },
		body: raw
	});
	assert.equal(response.status, 200);
	const saved = await response.json();
	assert.equal(saved.theme, before.theme);
	assert.equal(Object.prototype.theme, undefined);
});

test('a session token is not a share, cast or profile token, and tampering or withdrawal fails closed', async () => {
	const sessionToken = user.cookies.get('heddohon_session');
	assert.equal((await new Client(app.url).request(`/share/${sessionToken}/stream`)).status, 404);
	assert.equal((await new Client(app.url).request(`/p/${sessionToken}`)).status, 404);

	const shared = await (await user.json('/api/shares', 'POST', { kind: 'song', id: 's1a', days: 1 })).json();
	const last = shared.path.at(-1) === 'A' ? 'B' : 'A';
	const tampered = `${shared.path.slice(0, -1)}${last}/stream`;
	assert.equal((await new Client(app.url).request(tampered)).status, 404, 'a changed share token played');
	assert.equal((await user.request(`/api/shares/${shared.id}`, { method: 'DELETE' })).status, 200);
	assert.equal((await new Client(app.url).request(`${shared.path}/stream`)).status, 404, 'a withdrawn link played');

	const casting = new Client(app.url);
	assert.equal((await casting.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	const urls = (await (await casting.json('/api/cast', 'POST', { ids: ['s1a'] })).json()).urls;
	const castPath = urls.s1a;
	const changed = `${castPath.slice(0, -1)}${castPath.at(-1) === 'A' ? 'B' : 'A'}`;
	assert.equal((await new Client(app.url).request(changed)).status, 404, 'a changed cast token played');
	assert.equal((await casting.request('/logout', { method: 'POST', headers: { accept: 'text/html' } })).status, 303);
	assert.equal((await new Client(app.url).request(castPath)).status, 404, 'a cast token outlived its session');
});
