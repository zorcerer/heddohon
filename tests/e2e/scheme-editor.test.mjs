/**
 * The administrator's Terminal scheme API against the built app and mocks.
 *
 *   npm run build
 *   node --test tests/e2e/scheme-editor.test.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { Client, startApp } from './harness.mjs';
import { startJellyfin, startSubsonic } from './mocks.mjs';

const document = (id, body = {}) => ({
	id,
	heddohon: 2,
	name: body.name ?? 'Editor scheme',
	base: 'terminal',
	polarity: 'dark',
	ground: '#191724',
	raised: '#26233a',
	foreground: '#e0def4',
	accents: { green: '#9ccfd8', amber: '#f6c177', cyan: '#9ccfd8', violet: '#c4a7e7', rose: '#ebbcba', white: '#e0def4' },
	...body,
	id
});

describe('the administrator scheme editor API', () => {
	let subsonic;
	let jellyfin;
	let app;
	let admin;

	before(async () => {
		subsonic = await startSubsonic({ artistCount: 2 });
		jellyfin = await startJellyfin();
		app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url });
		admin = new Client(app.url);
		assert.equal((await admin.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
	});

	after(async () => {
		await app?.stop();
		await subsonic?.close();
		await jellyfin?.close();
	});

	afterEach(() => {
		subsonic.state.admin = true;
		subsonic.state.others.set('seconduser', 'secondpass');
		subsonic.state.roles.delete('seconduser');
	});

	const put = (id, body) => admin.json(`/api/schemes/${encodeURIComponent(id)}`, 'PUT', body);
	const validate = (body) => admin.json('/api/schemes/validate', 'POST', body);
	const path = (id) => join(app.dataDir, 'themes', `${id}.json`);

	test('validates a live preview with the engine CSS and writes nothing', async () => {
		const response = await validate(document('preview-scheme'));
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.valid, true);
		assert.equal(body.id, 'preview-scheme');
		assert.equal(body.name, 'Editor scheme');
		assert.equal(body.base, 'terminal');
		assert.equal(body.polarity, 'dark');
		assert.equal(body.ground, '#191724');
		assert.match(body.css, /--text-default-raised:/);
		assert.match(body.css, /--accent-text-raised:/);
		assert.match(body.css, /--status-scrim:/);
		assert.equal(existsSync(path('preview-scheme')), false);

		const refused = await validate(document('preview-scheme', { faint: '#191724' }));
		assert.equal(refused.status, 400);
		const error = await refused.json();
		assert.equal(error.valid, false);
		assert.equal(error.error.code, 'invalid_scheme');
		assert.match(error.error.message, /faint.*surface.*under 4.5:1/);
		assert.equal(existsSync(path('preview-scheme')), false);
	});

	test('accepts version 1 base and polarity as meaningless through validate, save and export', async () => {
		const id = 'legacy-api';
		const name = 'L'.repeat(40);
		const input = document(id, { heddohon: 1, name: `  ${name}  `, base: 'liquid', polarity: 'light' });
		const preview = await validate(input);
		assert.equal(preview.status, 200);
		const previewBody = await preview.json();
		assert.equal(previewBody.valid, true);
		assert.equal(previewBody.base, 'terminal');
		assert.equal(previewBody.polarity, 'dark');
		assert.equal(previewBody.name, name);

		const saved = await put(id, input);
		assert.equal(saved.status, 200);
		assert.equal((await saved.json()).polarity, 'dark');
		const exported = await admin.request(`/api/schemes/${id}/export`);
		assert.equal(exported.status, 200);
		const downloaded = await exported.json();
		assert.equal(downloaded.heddohon, 1);
		assert.equal(downloaded.base, 'liquid');
		assert.equal(downloaded.polarity, 'light');
		assert.equal(downloaded.name, name, 'export carries the canonical trimmed name');
		assert.equal(JSON.parse(readFileSync(path(id), 'utf8')).name, name);
		assert.equal((await admin.request(`/api/schemes/${id}`, { method: 'DELETE' })).status, 200);
	});

	test('refuses invalid ids, colours, contrast, extra CSS and oversized documents', async () => {
		for (const [id, body, expected] of [
			['nord', document('nord'), /built-in/],
			['bad-colour', document('bad-colour', { ground: 'url(//example.invalid)' }), /#rrggbb/],
			['bad-contrast', document('bad-contrast', { faint: '#191724' }), /surface.*under 4.5:1/],
			['extra-css', document('extra-css', { css: 'body { display: none }' }), /data key/]
		]) {
			const response = await put(id, body);
			assert.equal(response.status, 400, id);
			assert.match((await response.json()).message, expected, id);
			assert.equal(existsSync(path(id)), false, id);
		}
		const traversal = await validate(document('../outside'));
		assert.equal(traversal.status, 400);
		assert.equal((await traversal.json()).valid, false);
		assert.equal(existsSync(join(app.dataDir, 'outside.json')), false);

		const large = `${JSON.stringify(document('oversized'))}${' '.repeat(16 * 1024)}`;
		const oversized = await admin.request('/api/schemes/oversized', {
			method: 'PUT',
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			body: large
		});
		assert.equal(oversized.status, 413);
		assert.equal(existsSync(path('oversized')), false);
	});

	test('saves and deletes atomically, reloads the cache, and exports a safe attachment', async () => {
		const id = 'atomic-scheme-123';
		const saved = await put(id, document(id, { name: 'First editor name' }));
		assert.equal(saved.status, 200);
		assert.deepEqual(await saved.json(), {
			id,
			name: 'First editor name',
			base: 'terminal',
			polarity: 'dark',
			ground: '#191724'
		});
		assert.equal(statSync(path(id)).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(join(app.dataDir, 'themes')), [`${id}.json`]);
		assert.match((await admin.page('/settings?tab=appearance')).html, /First editor name/);

		const updated = await put(id, document(id, { name: 'Second editor name' }));
		assert.equal(updated.status, 200);
		const settings = (await admin.page('/settings?tab=appearance')).html;
		assert.match(settings, /Second editor name/);
		assert.doesNotMatch(settings, /First editor name/);
		assert.deepEqual(readdirSync(join(app.dataDir, 'themes')), [`${id}.json`], 'no temporary file remains');

		const exported = await admin.request(`/api/schemes/${id}/export`);
		assert.equal(exported.status, 200);
		assert.match(exported.headers.get('content-type') ?? '', /^application\/json; charset=utf-8/);
		assert.equal(exported.headers.get('content-disposition'), `attachment; filename="${id}.json"`);
		assert.equal(exported.headers.get('cache-control'), 'private, no-store');
		const text = await exported.text();
		assert.equal(Number(exported.headers.get('content-length')), Buffer.byteLength(text, 'utf8'));
		const downloaded = JSON.parse(text);
		assert.equal(downloaded.id, id);
		assert.equal(downloaded.name, 'Second editor name');

		const removed = await admin.request(`/api/schemes/${id}`, { method: 'DELETE', headers: { accept: 'application/json' } });
		assert.equal(removed.status, 200);
		assert.equal((await removed.json()).id, id);
		assert.equal(existsSync(path(id)), false);
		assert.doesNotMatch((await admin.page('/settings?tab=appearance')).html, /Second editor name/);
		assert.deepEqual(readdirSync(join(app.dataDir, 'themes')), []);
	});

	test('answers 404 for a missing themes directory and a missing scheme', async () => {
		const themes = join(app.dataDir, 'themes');
		rmdirSync(themes);
		assert.equal((await admin.request('/api/schemes/missing/export')).status, 404);
		assert.equal((await admin.request('/api/schemes/missing', { method: 'DELETE' })).status, 404);
		assert.equal((await admin.page('/settings?tab=appearance')).response.status, 200);

		const id = 'present-scheme';
		assert.equal((await put(id, document(id))).status, 200);
		assert.equal((await admin.request('/api/schemes/absent/export')).status, 404);
		assert.equal((await admin.request(`/api/schemes/${id}`, { method: 'DELETE' })).status, 200);
	});

	test('refuses a regular file at the themes path on reads and writes', async () => {
		const themes = join(app.dataDir, 'themes');
		assert.deepEqual(readdirSync(themes), []);
		rmdirSync(themes);
		writeFileSync(themes, 'not a directory');
		try {
			for (const response of [
				await put('blocked', document('blocked')),
				await admin.request('/api/schemes/blocked/export', { headers: { accept: 'application/json' } }),
				await admin.request('/api/schemes/blocked', { method: 'DELETE', headers: { accept: 'application/json' } })
			]) {
				assert.equal(response.status, 409);
				const body = await response.json();
				assert.match(body.message, /not a real directory/);
				assert.equal(body.message.includes(app.dataDir), false, 'the answer does not leak a local path');
			}
		} finally {
			unlinkSync(themes);
		}
	});

	test('refuses symlinks and non-regular targets without touching their targets', async () => {
		const themes = join(app.dataDir, 'themes');
		await put('make-directory', document('make-directory'));
		await admin.request('/api/schemes/make-directory', { method: 'DELETE' });
		const outside = join(app.dataDir, 'outside.json');
		const original = JSON.stringify(document('outside'));
		writeFileSync(outside, original);
		symlinkSync(outside, path('linked'));
		try {
			assert.equal((await put('linked', document('linked'))).status, 409);
			assert.equal((await admin.request('/api/schemes/linked/export')).status, 409);
			assert.equal((await admin.request('/api/schemes/linked', { method: 'DELETE' })).status, 409);
			assert.equal(readFileSync(outside, 'utf8'), original);
			assert.equal(lstatSync(path('linked')).isSymbolicLink(), true);
		} finally {
			unlinkSync(path('linked'));
		}
		mkdirSync(path('directory'));
		try {
			assert.equal((await put('directory', document('directory'))).status, 409);
			assert.equal((await admin.request('/api/schemes/directory', { method: 'DELETE' })).status, 409);
		} finally {
			rmdirSync(path('directory'));
		}
	});

	test('asks the backend about the administrator on every request and keeps an explicit false at 403', async () => {
		const id = 'fresh-administrator';
		assert.equal((await put(id, document(id))).status, 200);
		const before = readFileSync(path(id), 'utf8');
		subsonic.state.admin = false;
		subsonic.calls.reset();
		try {
			assert.equal((await put(id, document(id, { name: 'Changed while demoted' }))).status, 403);
			assert.equal((await validate(document(id))).status, 403);
			assert.equal((await admin.request(`/api/schemes/${id}/export`)).status, 403);
			assert.equal((await admin.request(`/api/schemes/${id}`, { method: 'DELETE' })).status, 403);
			assert.equal(readFileSync(path(id), 'utf8'), before);
			assert.equal((await fetch(`${app.url}/api/schemes/${id}/export`)).status, 401);
			assert.equal(subsonic.calls.get('getUser'), 4, 'every signed-in request asks again');
			assert.equal(subsonic.calls.get('ping'), 0, 'an explicit false needs no credential retry');
		} finally {
			subsonic.state.admin = true;
		}
		assert.equal((await admin.request(`/api/schemes/${id}`, { method: 'DELETE' })).status, 200);
	});

	test('answers 502 for an unknown administrator role after the credential check succeeds', async () => {
		subsonic.state.admin = undefined;
		subsonic.calls.reset();
		try {
			assert.equal((await validate(document('unknown-role'))).status, 502);
			assert.equal(subsonic.calls.get('getUser'), 1);
			assert.equal(subsonic.calls.get('ping'), 1);
		} finally {
			subsonic.state.admin = true;
		}
	});

	test('answers 401 and ends sessions when the music server revokes the credential', async () => {
		const revoked = new Client(app.url);
		assert.equal(
			(await revoked.signIn({ username: 'seconduser', password: 'secondpass', backend: 'subsonic' })).status,
			303
		);
		subsonic.state.others.set('seconduser', 'changed-upstream');
		try {
			assert.equal((await revoked.json('/api/schemes/validate', 'POST', document('revoked'))).status, 401);
		} finally {
			subsonic.state.others.set('seconduser', 'secondpass');
		}
		assert.equal(
			(await revoked.json('/api/schemes/validate', 'POST', document('revoked'))).status,
			401,
			'restoring the upstream password does not restore the ended session'
		);
	});

	test('answers 502 rather than 403 when the music server is unreachable', async () => {
		await subsonic.close();
		assert.equal((await validate(document('outage'))).status, 502);
	});
});
