/**
 * The desktop shell, driven through Playwright against the built server and
 * the mock music servers of `tests/e2e`.
 *
 *   npm run build              # in the repository root
 *   npm install                # in electron/
 *   xvfb-run -a npm test       # in electron/
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { startApp } from '../../tests/e2e/harness.mjs';
import { startJellyfin, startSubsonic } from '../../tests/e2e/mocks.mjs';
import { startFront } from './front.mjs';
import { startStandIn } from './standin.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const shell = join(here, '..');
const require = createRequire(import.meta.url);
const { originOf, compareVersions, parseHeaders, classify } = require('../lib.js');
/** Under Node the `electron` package is the path of its binary. Playwright looks for it beside itself, which is the repository root. */
const executablePath = require('electron');
/** The packaged app instead, when the suite is pointed at one: `dist/linux-unpacked/heddohon`. */
const packaged = process.env.HEDDOHON_DESKTOP_BINARY || null;

/** Whether an instance still holds the profile: `SingletonLock` is a symbolic link while one does. */
function lockHeld(data) {
	try {
		lstatSync(join(data, 'SingletonLock'));
		return true;
	} catch {
		return false;
	}
}

/**
 * Windows runs the suite against a stand-in for the server (`standin.mjs`):
 * the real one needs `better-sqlite3` compiled, which the Windows runner
 * cannot do. `HEDDOHON_DESKTOP_STAND_IN=1` does the same anywhere.
 */
const standIn = process.platform === 'win32' || process.env.HEDDOHON_DESKTOP_STAND_IN === '1';
const startServer = (options) => (standIn ? startStandIn() : startApp(options));

let subsonic;
let jellyfin;
let server;
let profile;

/** Starts the shell on a profile, with the default browser replaced by a list of what it was asked to open. */
/**
 * Starts the app, once more if the first start gives no window to talk to.
 * In CI a start of the packaged app has twice hung to its timeout, each time
 * straight after another instance closed and with no lock left in the
 * profile; it has not happened in a container here. What it printed is shown,
 * so the next time says why.
 */
async function startShell(options) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await electron.launch(options);
		} catch (err) {
			console.error(`start ${attempt} of the app failed: ${String(err).split('\n').slice(0, 12).join('\n')}`);
			if (attempt === 2) throw err;
			await new Promise((done) => setTimeout(done, 2000));
		}
	}
}

async function launch(data = profile, flags = []) {
	// One instance per profile: a start while the last one is still on its way
	// out finds its lock and quits. Chromium's lock is a link in the profile.
	for (let i = 0; i < 100 && lockHeld(data); i++) await new Promise((done) => setTimeout(done, 100));
	const app = await startShell({
		executablePath: packaged ?? executablePath,
		// No sandbox: the suite runs in a container without user namespaces.
		args: [...(packaged ? [] : [shell]), '--no-sandbox', ...flags],
		env: { ...process.env, HEDDOHON_DESKTOP_DATA: data, HEDDOHON_DESKTOP_NO_UPDATE_CHECK: '1' },
		// A start that is going to work has a window within seconds. The default,
		// 3 minutes, is how long a start that quit at once took to be reported.
		timeout: 30_000
	});
	await app.evaluate(({ shell }) => {
		globalThis.__opened = [];
		globalThis.__openedPaths = [];
		globalThis.__shown = [];
		shell.openExternal = async (url) => void globalThis.__opened.push(url);
		shell.openPath = async (folder) => {
			globalThis.__openedPaths.push(folder);
			return '';
		};
		shell.showItemInFolder = (file) => void globalThis.__shown.push(file);
	});
	return { app, page: await app.firstWindow() };
}
const opened = (app) => app.evaluate(() => globalThis.__opened);
const openedPaths = (app) => app.evaluate(() => globalThis.__openedPaths);
const shownFiles = (app) => app.evaluate(() => globalThis.__shown);
/** The item with this label in the application menu, by any submenu. */
const menuItem = (app, label) =>
	app.evaluate(({ Menu }, label) => {
		const walk = (items) => {
			for (const item of items) {
				if (item.label === label) return item;
				if (item.submenu) {
					const found = walk(item.submenu.items);
					if (found) return found;
				}
			}
			return null;
		};
		const found = walk(Menu.getApplicationMenu().items);
		return found ? { found: true, enabled: found.enabled } : { found: false, enabled: false };
	}, label);
const clickMenuItem = (app, label) =>
	app.evaluate(({ Menu }, label) => {
		const walk = (items) => {
			for (const item of items) {
				if (item.label === label) return item;
				if (item.submenu) {
					const found = walk(item.submenu.items);
					if (found) return found;
				}
			}
			return null;
		};
		const item = walk(Menu.getApplicationMenu().items);
		if (!item || item.enabled === false) return false;
		item.click();
		return true;
	}, label);

/** Emits a will-download with a fake DownloadItem, kept under a key for the later events of the test. */
const startFakeDownload = (app, options) =>
	app.evaluate(({ session }, options) => {
		globalThis.__fakeDownloads ??= { count: 0, items: new Map() };
		const key = `item${++globalThis.__fakeDownloads.count}`;
		const item = {
			savePath: '',
			cancelled: false,
			received: 0,
			total: 0,
			listeners: { updated: [], done: [] },
			getFilename: () => options.filename,
			setSavePath: (path) => {
				item.savePath = path;
			},
			cancel: () => {
				item.cancelled = true;
			},
			on: (event, callback) => {
				item.listeners[event]?.push(callback);
			},
			once: (event, callback) => {
				item.listeners[event]?.push(callback);
			},
			getSavePath: () => item.savePath,
			getReceivedBytes: () => item.received,
			getTotalBytes: () => item.total
		};
		const mainFrame = { url: options.mainUrl ?? options.frameUrl ?? options.webUrl };
		const frame = options.subframe ? { url: options.frameUrl ?? options.webUrl } : options.frameUrl === null ? null : mainFrame;
		const webContents = { getURL: () => options.webUrl, mainFrame };
		globalThis.__fakeDownloads.items.set(key, item);
		session.defaultSession.emit('will-download', {}, item, webContents, frame);
		return { key, savePath: item.savePath, cancelled: item.cancelled };
	}, options);

const updateFakeDownload = (app, key, options = {}) =>
	app.evaluate((_electron, { key, options }) => {
		const item = globalThis.__fakeDownloads.items.get(key);
		item.received = options.received ?? item.received;
		item.total = options.total ?? item.total;
		for (const callback of item.listeners.updated) callback({}, options.state ?? 'progressing');
	}, { key, options });

const finishFakeDownload = (app, key, state = 'completed') =>
	app.evaluate((_electron, { key, state }) => {
		const item = globalThis.__fakeDownloads.items.get(key);
		for (const callback of item.listeners.done.splice(0)) callback({}, state);
	}, { key, state });

const cancelledFake = (app, key) => app.evaluate((_electron, key) => globalThis.__fakeDownloads.items.get(key).cancelled, key);

before(async () => {
	subsonic = await startSubsonic({ artistCount: 5 });
	jellyfin = await startJellyfin();
	server = await startServer({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_REMOTE_CONTROL: 'false' } });
	profile = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
});

after(async () => {
	await server?.stop();
	await subsonic?.close();
	await jellyfin?.close();
	if (profile) rmSync(profile, { recursive: true, force: true });
});

describe('the address', () => {
	test('is read as an origin, https unless it says otherwise', () => {
		assert.equal(originOf('music.example.com'), 'https://music.example.com');
		assert.equal(originOf(' http://192.168.1.10:13000/albums?x=1 '), 'http://192.168.1.10:13000');
		assert.equal(originOf('192.168.1.10:13000'), 'https://192.168.1.10:13000');
		assert.equal(originOf('localhost:3000/x'), 'https://localhost:3000');
		assert.equal(originOf('file:///etc/passwd'), null);
		assert.equal(originOf('javascript:alert(1)'), null);
		assert.equal(originOf(''), null);
	});

	test('versions compare by their numbers', () => {
		assert.equal(compareVersions('0.5.0', '0.4.1'), 1);
		assert.equal(compareVersions('v0.10.0', '0.9.9'), 1);
		assert.equal(compareVersions('0.5.0', '0.5.0'), 0);
		assert.equal(compareVersions('0.4.1', '0.5.0'), -1);
	});
});

describe('the shell', () => {
	test('asks for the server on a first run, refuses what is not a Heddohon, then opens it and keeps it', async () => {
		const { app, page } = await launch();
		try {
			await page.getByLabel('Server address').waitFor();
			assert.equal(await page.evaluate(() => typeof window.heddohonDesktop.connect), 'function');

			// Nothing listening there.
			await page.getByLabel('Server address').fill('http://127.0.0.1:9');
			await page.getByRole('button', { name: 'Connect' }).click();
			await page.getByRole('alert').filter({ hasText: 'could not be reached' }).waitFor();

			// A server, but not a Heddohon: a site that answers every address with a page.
			const { createServer } = await import('node:http');
			const site = createServer((_request, response) => response.end('<h1>Some other site</h1>'));
			await new Promise((done) => site.listen(0, '127.0.0.1', done));
			try {
				await page.getByLabel('Server address').fill(`http://127.0.0.1:${site.address().port}`);
				await page.getByRole('button', { name: 'Connect' }).click();
				await page.getByRole('alert').filter({ hasText: 'not as a Heddohon server' }).waitFor();
			} finally {
				site.closeAllConnections();
				site.close();
			}

			// One that turns everyone away with a 401 and nothing to sign in to: the mock music server.
			await page.getByLabel('Server address').fill(subsonic.url);
			await page.getByRole('button', { name: 'Connect' }).click();
			await page.getByRole('alert').filter({ hasText: 'asks for a sign-in this app could not complete' }).waitFor();
			assert.equal(JSON.parse(readFileSync(join(profile, 'config.json'), 'utf8')).server, undefined, 'nothing saved');

			await page.getByLabel('Server address').fill(`${server.url}/albums?from=a-bookmark`);
			await page.getByRole('button', { name: 'Connect' }).click();
			await page.waitForURL(`${server.url}/login**`);
			assert.equal(JSON.parse(readFileSync(join(profile, 'config.json'), 'utf8')).server, server.url);
			// The server's page is given nothing of the desktop.
			assert.equal(await page.evaluate(() => typeof window.heddohonDesktop), 'undefined');
			assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
		} finally {
			await app.close();
		}
	});

	test('starts on the saved server, and sends every other address to the default browser', async () => {
		const { app, page } = await launch();
		try {
			await page.waitForURL(`${server.url}/login**`);
			await page.getByLabel('Username').fill('testuser');
			await page.getByLabel('Password').fill('testpass');
			await page.getByRole('button', { name: /sign in/i }).click();
			await page.waitForURL(`${server.url}/`);

			// A link to another site, in a new tab and in this one.
			await page.evaluate(() => window.open('https://example.com/new-tab'));
			await page.evaluate(() => {
				const link = document.createElement('a');
				link.href = 'https://example.com/same-tab';
				document.body.append(link);
				link.click();
			});
			await page.waitForTimeout(500);
			assert.deepEqual(await opened(app), ['https://example.com/new-tab', 'https://example.com/same-tab']);
			assert.equal(app.windows().length, 1);
			assert.equal(new URL(page.url()).origin, server.url);

			// The page cannot reach the calls the address screen has.
			assert.equal(await page.evaluate(() => typeof window.heddohonDesktop), 'undefined');
			// It may ask for the computer's output (issue #370), and is answered with one or, where the system says nothing, null.
			const output = await page.evaluate(() => window.heddohonOutput.describe(''));
			assert.ok(output === null || (typeof output.name === 'string' && output.rateHz > 0), JSON.stringify(output));
		} finally {
			await app.close();
		}
	});

	test('Open in browser opens the server page the window is on, and Show config folder opens the profile', async () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		try {
			const { app, page } = await launch(data);
			try {
				await page.getByLabel('Server address').waitFor();
				assert.deepEqual(await menuItem(app, 'Open in browser'), { found: true, enabled: false });
				await page.getByLabel('Server address').fill(server.url);
				await page.getByRole('button', { name: 'Connect' }).click();
				await page.waitForURL(`${server.url}/login**`);
				await page.getByLabel('Username').fill('testuser');
				await page.getByLabel('Password').fill('testpass');
				await page.getByRole('button', { name: /sign in/i }).click();
				await page.waitForURL(`${server.url}/`);
				await page.goto(`${server.url}/albums`).catch(() => undefined);
				await page.waitForURL(`${server.url}/albums`);

				assert.deepEqual(await menuItem(app, 'Open in browser'), { found: true, enabled: true });
				assert.equal(await clickMenuItem(app, 'Open in browser'), true);
				await new Promise((done) => setTimeout(done, 200));
				assert.equal((await opened(app)).at(-1), `${server.url}/albums`);

				assert.equal(await clickMenuItem(app, 'Show config folder'), true);
				await new Promise((done) => setTimeout(done, 100));
				assert.deepEqual(await openedPaths(app), [data]);
			} finally {
				await app.close();
			}
		} finally {
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('downloads keep the first save folder, save later files there, and offer Show in folder after completion', async () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const folder = join(data, 'saved');
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(data, 'config.json'), JSON.stringify({ server: server.url }));
		const { app } = await launch(data);
		const first = join(folder, 'Song 1a.flac');
		const second = join(folder, 'Song 1a (1).flac');
		const setSaveDialog = (answer) =>
			app.evaluate(({ dialog }, answer) => {
				globalThis.__saveDialogCalls = [];
				dialog.showSaveDialogSync = (...args) => {
					globalThis.__saveDialogCalls.push(args.length === 1 ? args[0] : args[1]);
					return answer;
				};
			}, answer);
		const dialogCalls = () => app.evaluate(() => globalThis.__saveDialogCalls);
		try {
			await app.firstWindow();

			// Cancelling the first Save As leaves no folder remembered.
			await setSaveDialog(undefined);
			const cancelled = await startFakeDownload(app, { filename: 'Song 1a.flac', webUrl: server.url + '/', frameUrl: server.url + '/albums/al1' });
			assert.deepEqual({ savePath: cancelled.savePath, cancelled: cancelled.cancelled }, { savePath: '', cancelled: true });
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).downloadFolder, undefined);
			assert.deepEqual(await menuItem(app, 'Show in folder'), { found: false, enabled: false });

			// The first completed save asks where to put the file and remembers its folder.
			await setSaveDialog(first);
			const saved = await startFakeDownload(app, { filename: 'Song 1a.flac', webUrl: server.url + '/', frameUrl: server.url + '/albums/al1' });
			assert.equal(saved.savePath, first);
			const calls = await dialogCalls();
			assert.equal(calls.length, 1);
			assert.equal(calls[0].defaultPath.endsWith('Song 1a.flac'), true);
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).downloadFolder, folder);
			writeFileSync(first, 'first');
			await finishFakeDownload(app, saved.key, 'completed');
			assert.deepEqual(await menuItem(app, 'Show in folder'), { found: true, enabled: true });
			assert.deepEqual(await menuItem(app, 'Open file'), { found: true, enabled: true });
			assert.deepEqual(await menuItem(app, 'Save as…'), { found: true, enabled: true });

			assert.equal(await clickMenuItem(app, 'Show in folder'), true);
			assert.deepEqual(await shownFiles(app), [first]);

			// The next download of the same name goes beside it without a dialog.
			await setSaveDialog(undefined);
			const next = await startFakeDownload(app, { filename: 'Song 1a.flac', webUrl: server.url + '/', frameUrl: server.url + '/albums/al1' });
			assert.equal(next.savePath, second);
			assert.equal((await dialogCalls()).length, 0);
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).downloadFolder, folder);
			writeFileSync(second, 'second');
			await finishFakeDownload(app, next.key, 'completed');

			// A subframe on the server does not start the saved-folder handling.
			await setSaveDialog(join(folder, 'subframe.flac'));
			const subframe = await startFakeDownload(app, {
				filename: 'subframe.flac',
				webUrl: server.url + '/',
				frameUrl: server.url + '/subframe',
				subframe: true
			});
			assert.deepEqual({ savePath: subframe.savePath, cancelled: subframe.cancelled }, { savePath: '', cancelled: false });
			assert.equal((await dialogCalls()).length, 0, 'a subframe reached the saved folder');

			// A page that is not the saved server keeps Electron's own download path.
			await setSaveDialog(join(folder, 'evil.flac'));
			const other = await startFakeDownload(app, { filename: 'evil.flac', webUrl: 'https://example.com/', frameUrl: 'https://example.com/' });
			assert.deepEqual({ savePath: other.savePath, cancelled: other.cancelled }, { savePath: '', cancelled: false });
			assert.equal((await dialogCalls()).length, 0, 'a non-server page was not offered the saved folder');
		} finally {
			await app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('the downloads window shows progress, cancels and reports failures, opens and saves files, and changes the folder', async () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const folder = join(data, 'saved');
		const other = join(data, 'other');
		mkdirSync(folder, { recursive: true });
		mkdirSync(other, { recursive: true });
		writeFileSync(join(data, 'config.json'), JSON.stringify({ server: server.url, downloadFolder: folder }));
		const { app } = await launch(data);
		const row = (page, name) => page.locator('li.download', { hasText: name });
		try {
			await app.firstWindow();
			await app.evaluate(({ dialog }) => {
				globalThis.__openDialog = [];
				dialog.showOpenDialogSync = (...args) => {
					globalThis.__openDialog.push(args.length === 1 ? args[0] : args[1]);
					return globalThis.__nextFolder;
				};
			});

			// A running download appears with its progress and a Cancel button.
			const windowPromise = app.waitForEvent('window');
			const running = await startFakeDownload(app, { filename: 'Album.zip', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
			assert.equal(running.savePath, join(folder, 'Album.zip'));
			const window = await windowPromise;
			await window.getByRole('heading', { name: 'Downloads' }).waitFor();
			await updateFakeDownload(app, running.key, { received: 500_000, total: 1_000_000 });
			await row(window, 'Album.zip').getByText('50% of 1.0 MB').waitFor();
			assert.equal(await row(window, 'Album.zip').locator('progress').getAttribute('value'), '50');

			await row(window, 'Album.zip').getByRole('button', { name: 'Cancel' }).click();
			await waitFor(() => cancelledFake(app, running.key));
			await finishFakeDownload(app, running.key, 'cancelled');
			await row(window, 'Album.zip').getByText('Cancelled').waitFor();
			assert.equal(await row(window, 'Album.zip').getByRole('button', { name: 'Cancel' }).count(), 0);

			// An interrupted download is reported in the window.
			const broken = await startFakeDownload(app, { filename: 'Broken.zip', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
			await finishFakeDownload(app, broken.key, 'interrupted');
			await row(window, 'Broken.zip').getByText('The download was interrupted.').waitFor();

			// A completed download offers Open, Show in folder and Save as.
			const song = await startFakeDownload(app, { filename: 'Song.flac', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
			const songPath = join(folder, 'Song.flac');
			writeFileSync(songPath, 'song-bytes');
			await finishFakeDownload(app, song.key, 'completed');
			const songRow = row(window, 'Song.flac');
			await songRow.getByText('Completed').waitFor();
			await songRow.getByRole('button', { name: 'Open', exact: true }).click();
			await waitFor(async () => (await openedPaths(app)).includes(songPath));
			await songRow.getByRole('button', { name: 'Show in folder' }).click();
			await waitFor(async () => (await shownFiles(app)).includes(songPath));

			const copy = join(folder, 'Song copy.flac');
			await app.evaluate(({ dialog }, target) => {
				dialog.showSaveDialogSync = () => target;
			}, copy);
			await songRow.getByRole('button', { name: 'Save as…' }).click();
			await waitFor(() => existsSync(copy));
			assert.equal(readFileSync(copy, 'utf8'), 'song-bytes');

			// Changing the folder saves later downloads there.
			await app.evaluate((_electron, target) => {
				globalThis.__nextFolder = [target];
			}, other);
			await window.getByRole('button', { name: 'Change folder…' }).click();
			await waitFor(() => JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).downloadFolder === other);
			const later = await startFakeDownload(app, { filename: 'Next.zip', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
			assert.equal(later.savePath, join(other, 'Next.zip'));

			// A completed file that has gone keeps no path and offers no folder action.
			rmSync(songPath);
			assert.deepEqual(await menuItem(app, 'Show in folder'), { found: true, enabled: true });
			await songRow.getByRole('button', { name: 'Show in folder' }).click();
			await songRow.getByText('File moved or deleted').waitFor();
			assert.deepEqual(await menuItem(app, 'Show in folder'), { found: false, enabled: false });
			assert.equal(await window.getByRole('alert').textContent(), 'That file is no longer there.');
		} finally {
			await app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test(
		'the Downloads tab opens from a download without leaving the app, and shows progress, cancel, file actions and the folder',
		{ skip: standIn && 'the stand-in has no Downloads tab' },
		async () => {
			const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
			const folder = join(data, 'saved');
			const other = join(data, 'other');
			mkdirSync(folder, { recursive: true });
			mkdirSync(other, { recursive: true });
			writeFileSync(join(data, 'config.json'), JSON.stringify({ server: server.url, downloadFolder: folder }));
			const { app, page } = await launch(data);
			const row = (name) => page.locator('li.download', { hasText: name });
			try {
				await page.waitForURL(`${server.url}/login**`);
				await page.getByLabel('Username').fill('testuser');
				await page.getByLabel('Password').fill('testpass');
				await page.getByRole('button', { name: /sign in/i }).click();
				await page.waitForURL(`${server.url}/`);
				await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
				await page.waitForFunction(() => innerWidth >= 1200);
				await page.getByRole('link', { name: 'Downloads', exact: true }).waitFor();
				await app.evaluate(({ dialog }) => {
					globalThis.__openDialog = [];
					dialog.showOpenDialogSync = (...args) => {
						globalThis.__openDialog.push(args.length === 1 ? args[0] : args[1]);
						return globalThis.__nextFolder;
					};
				});

				// A download takes the app's own Downloads tab, without opening a second window.
				const running = await startFakeDownload(app, { filename: 'Album.zip', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
				assert.equal(running.savePath, join(folder, 'Album.zip'));
				await page.waitForURL(`${server.url}/downloads`);
				await page.getByRole('heading', { name: 'Downloads', exact: true }).waitFor();
				assert.equal(app.windows().length, 1);
				await updateFakeDownload(app, running.key, { received: 524_288, total: 1_048_576 });
				await row('Album.zip').getByText('50% of 1.0 MB').waitFor();
				assert.equal(await row('Album.zip').locator('progress').getAttribute('value'), '50');

				await row('Album.zip').getByRole('button', { name: 'Cancel' }).click();
				await waitFor(() => cancelledFake(app, running.key));
				await finishFakeDownload(app, running.key, 'cancelled');
				await row('Album.zip').getByText('Cancelled').waitFor();
				assert.equal(await row('Album.zip').getByRole('button', { name: 'Cancel' }).count(), 0);

				const broken = await startFakeDownload(app, { filename: 'Broken.zip', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
				await finishFakeDownload(app, broken.key, 'interrupted');
				await row('Broken.zip').getByText('The download was interrupted.').waitFor();

				const song = await startFakeDownload(app, { filename: 'Song.flac', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
				const songPath = join(folder, 'Song.flac');
				writeFileSync(songPath, 'song-bytes');
				await finishFakeDownload(app, song.key, 'completed');
				const songRow = row('Song.flac');
				await songRow.getByText('Completed').waitFor();
				await songRow.getByRole('button', { name: 'Open', exact: true }).click();
				await waitFor(async () => (await openedPaths(app)).includes(songPath));
				await songRow.getByRole('button', { name: 'Show in folder' }).click();
				await waitFor(async () => (await shownFiles(app)).includes(songPath));

				const copy = join(folder, 'Song copy.flac');
				await app.evaluate(({ dialog }, target) => {
					dialog.showSaveDialogSync = () => target;
				}, copy);
				await songRow.getByRole('button', { name: 'Save as…' }).click();
				await waitFor(() => existsSync(copy));
				assert.equal(readFileSync(copy, 'utf8'), 'song-bytes');

				await app.evaluate((_electron, target) => {
					globalThis.__nextFolder = [target];
				}, other);
				await page.getByRole('button', { name: 'Change folder…' }).click();
				await waitFor(() => JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).downloadFolder === other);
				const later = await startFakeDownload(app, { filename: 'Next.zip', webUrl: server.url + '/', frameUrl: server.url + '/albums' });
				assert.equal(later.savePath, join(other, 'Next.zip'));

				rmSync(songPath);
				await songRow.getByRole('button', { name: 'Show in folder' }).click();
				await songRow.getByText('File moved or deleted').waitFor();
				assert.equal(await page.getByRole('alert').textContent(), 'That file is no longer there.');
			} finally {
				await app.close();
				rmSync(data, { recursive: true, force: true });
			}
		}
	);

	test('offline downloads store audio in the profile, play it in the offline Downloads view and go on sign-out', async () => {
		const seen = [];
		const audio = silentWav(5);
		const cover = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>');
		const testServer = createServer((request, response) => {
			const url = new URL(request.url, 'http://x');
			if (url.pathname === '/') {
				response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><body><h1>Saved server</h1></body></html>');
				return;
			}
			if (url.pathname.startsWith('/api/offline/') || url.pathname.startsWith('/api/stream/')) {
				seen.push({ path: url.pathname + url.search, headers: request.headers });
				if (url.pathname.endsWith('/missing')) {
					response.writeHead(404, { 'content-type': 'text/plain' }).end('not here');
					return;
				}
				response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': audio.length }).end(audio);
				return;
			}
			if (url.pathname.startsWith('/api/cover/')) {
				seen.push({ path: url.pathname + url.search, headers: request.headers });
				response.writeHead(200, { 'content-type': 'image/svg+xml', 'content-length': cover.length }).end(cover);
				return;
			}
			response.writeHead(404).end();
		});
		await new Promise((done) => testServer.listen(0, '127.0.0.1', done));
		const base = `http://127.0.0.1:${testServer.address().port}`;
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		writeFileSync(join(data, 'config.json'), JSON.stringify({ server: base, headersPlain: 'X-Front-Token: letmein' }));
		const album = {
			kind: 'album',
			sourceId: 'offline-album',
			title: 'First Album',
			subtitle: 'Artist One',
			coverArt: 'offline-cover',
			quality: { codec: 'opus', bitrateKbps: 128 },
			songs: [
				{ id: 's1a', title: 'Song A', artist: 'Artist One', album: 'First Album', duration: 5, track: 1 },
				{ id: 's1b', title: 'Song B', artist: 'Artist One', album: 'First Album', duration: 5, track: 2 }
			]
		};
		const playlist = {
			kind: 'playlist',
			sourceId: 'offline-playlist',
			title: 'Playlist One',
			subtitle: 'ada',
			songs: [{ id: 's1a', title: 'Song A', artist: 'Artist One', album: 'First Album', duration: 5, track: 1 }]
		};
		const single = {
			kind: 'track',
			sourceId: 's1c',
			title: 'Single One',
			subtitle: 'Artist One',
			songs: [{ id: 's1c', title: 'Song C', artist: 'Artist One', duration: 5 }]
		};
		let { app, page } = await launch(data);
		try {
			await page.waitForURL(`${base}/`);
			await page.waitForFunction(() => typeof window.heddohonOffline?.download === 'function');
			const account = { id: 'offline-account', backend: 'subsonic', username: 'ada', label: 'Offline Test' };
			assert.equal((await page.evaluate((account) => window.heddohonOffline.identify(account), account)).account.id, account.id);
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).offlineAccount.id, account.id);

			assert.deepEqual(await page.evaluate((album) => window.heddohonOffline.download(album), album), { id: 'album:offline-album', started: true });
			await waitFor(async () => (await page.evaluate(() => window.heddohonOffline.state())).collections.length === 1);
			const state = await page.evaluate(() => window.heddohonOffline.state());
			assert.deepEqual(state.collections[0].songs.map((song) => song.title), ['Song A', 'Song B']);
			assert.match(state.collections[0].songs[0].src, /^heddohon-media:\/\/audio\//);
			assert.match(state.collections[0].cover, /^heddohon-media:\/\/cover\//);
			assert.deepEqual(state.collections[0].quality, { codec: 'opus', bitrateKbps: 128 });
			assert.deepEqual(
				seen.map((entry) => entry.path).sort(),
				['/api/cover/offline-cover?size=256', '/api/offline/s1a?codec=opus&bitrate=128', '/api/offline/s1b?codec=opus&bitrate=128']
			);
			assert.ok(seen.every((entry) => entry.headers['x-front-token'] === 'letmein'), 'the saved proxy header was sent');

			await page.evaluate((playlist) => window.heddohonOffline.download(playlist), playlist);
			await page.evaluate((single) => window.heddohonOffline.download(single), single);
			await waitFor(async () => {
				const now = await page.evaluate(() => window.heddohonOffline.state());
				return now.collections.length === 3 && now.jobs.every((job) => job.state !== 'queued' && job.state !== 'downloading');
			});
			await page.evaluate(() =>
				window.heddohonOffline.download({ kind: 'track', sourceId: 'missing', title: 'Missing', songs: [{ id: 'missing', title: 'Missing', duration: 1 }] })
			);
			await waitFor(async () => (await page.evaluate(() => window.heddohonOffline.state())).jobs.some((job) => job.title === 'Missing' && job.state === 'error'));

			// Nothing below needs the server: close it and let the main window fall into offline mode.
			await new Promise((done) => testServer.close(done));
			await page.goto(`${base}/?offline=1`).catch(() => undefined);
			await page.waitForURL((url) => url.protocol === 'heddohon-offline:');
			await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
			await page.waitForFunction(() => innerWidth >= 1200);
			const window = page;
			assert.equal(await window.locator('nav.rail').isVisible(), true);
			assert.equal(await window.locator('aside.panel').isVisible(), true);
			await window.getByRole('heading', { name: 'Downloaded music' }).waitFor();
			await window.getByRole('button', { name: 'Reconnect', exact: true }).waitFor();
			const tab = (name) => window.getByRole('radio', { name });
			await tab('Albums (1)').waitFor();
			assert.equal(await tab('Albums (1)').getAttribute('aria-checked'), 'true');
			const row = window.locator('li.collection', { hasText: 'First Album' });
			await row.getByText(/2 tracks.*OPUS 128 kbps/).waitFor();
			assert.equal(await window.locator('li.collection', { hasText: 'Playlist One' }).count(), 0);
			assert.equal(await window.locator('li.collection', { hasText: 'Single One' }).count(), 0);
			await waitFor(() => row.locator('img.cover').evaluate((image) => image.complete && image.naturalWidth > 0));

			await tab('Playlists (1)').click();
			await window.locator('li.collection', { hasText: 'Playlist One' }).waitFor();
			assert.equal(await window.locator('li.collection', { hasText: 'First Album' }).count(), 0);
			await tab('Singles (1)').click();
			await window.locator('li.collection', { hasText: 'Single One' }).waitFor();
			assert.equal(await window.locator('li.collection', { hasText: 'Playlist One' }).count(), 0);
			await tab('Albums (1)').click();

			await row.getByRole('button', { name: 'Play', exact: true }).click();
			await window.waitForFunction((title) => document.querySelector('aside.panel h2.title')?.textContent === title, 'Song A');
			await window.waitForFunction(() => {
				const elements = [...document.querySelectorAll('audio')];
				return elements.some((element) => element.src.startsWith('heddohon-media://audio/') && !element.paused && element.currentTime > 0.05);
			});
			await waitFor(() => window.locator('aside.panel .art img.current').evaluate((image) => image.complete && image.src.startsWith('heddohon-media://cover/') && image.naturalWidth > 0));
			await window.getByRole('button', { name: 'Next track' }).click();
			await window.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song B');
			await window.waitForFunction(() => [...document.querySelectorAll('audio')].some((element) => element.src.startsWith('heddohon-media://audio/') && !element.paused));
			await window.getByRole('button', { name: 'Pause', exact: true }).click();
			await window.waitForFunction(() => [...document.querySelectorAll('audio')].every((element) => element.paused));

			await row.getByRole('button', { name: 'Remove' }).click();
			await waitFor(async () => (await window.evaluate(() => window.heddohonOffline.state())).collections.length === 2);
			await window.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent !== 'Song A' && document.querySelector('aside.panel h2.title')?.textContent !== 'Song B');

			// Starting again with no server opens the Downloads view with Reconnect.
			await app.close();
			({ app, page } = await launch(data));
			await page.waitForURL((url) => url.protocol === 'heddohon-offline:');
			await page.getByRole('heading', { name: 'Downloaded music' }).waitFor();
			await page.getByRole('button', { name: 'Reconnect', exact: true }).waitFor();
			await page.locator('li.collection', { hasText: 'Playlist One' }).waitFor();
		} finally {
			await app.close();
			if (testServer.listening) await new Promise((done) => testServer.close(done));
			rmSync(data, { recursive: true, force: true });
		}
	});

	test(
		'the Downloads tab offers Reconnect and opens itself when Heddohon stops answering, and returns on press',
		{ skip: standIn && 'the stand-in has no Downloads tab' },
		async () => {
			const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
			const previous = subsonic.state.audio;
			subsonic.state.audio = { type: 'audio/wav', body: silentWav(5) };
			writeFileSync(join(data, 'config.json'), JSON.stringify({ server: server.url }));
			const { app, page } = await launch(data);
			try {
				await page.waitForURL(`${server.url}/login**`);
				await page.getByLabel('Username').fill('testuser');
				await page.getByLabel('Password').fill('testpass');
				await page.getByRole('button', { name: /sign in/i }).click();
				await page.waitForURL(`${server.url}/`);
				await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
				await page.waitForFunction(() => innerWidth >= 1200);
				await page.waitForFunction(
					async () => (await window.heddohonOffline.state())?.account?.username === 'testuser'
				);
				await page.evaluate(() =>
					window.heddohonOffline.download({
						kind: 'track',
						sourceId: 's1a',
						title: 'Song 1a',
						coverArt: 'al-1',
						songs: [{ id: 's1a', title: 'Song 1a', artist: 'Artist One', album: 'Album 1', albumId: 'al1', coverArt: 'al-1', duration: 5, track: 1 }]
					})
				);
				await waitFor(async () => (await page.evaluate(() => window.heddohonOffline.state())).collections.length === 1);

				await page.evaluate(() => {
					const original = window.fetch;
					window.__hhFetch = original;
					window.fetch = (input, init) => {
						const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
						return url.includes('manifest.webmanifest')
							? Promise.reject(new TypeError('offline'))
							: original(input, init);
					};
				});
				await page.waitForURL(`${server.url}/downloads`, { timeout: 15_000 });
				await page.getByRole('heading', { name: 'Downloaded music' }).waitFor();
				const reconnect = page.getByRole('button', { name: 'Reconnect', exact: true });
				await reconnect.waitFor();
				await page.getByRole('radio', { name: 'Albums (0)' }).click();
				await page.getByText('No albums downloaded.').waitFor();
				await page.getByRole('radio', { name: 'Singles (1)' }).click();
				await page.locator('li.collection', { hasText: 'Song 1a' }).waitFor();
				await page.evaluate(() => {
					window.fetch = window.__hhFetch;
				});
				await reconnect.click();
				await page.waitForURL(`${server.url}/`);
				await page.waitForFunction(() => typeof window.heddohonOffline?.download === 'function');
			} finally {
				subsonic.state.audio = previous;
				await app.close();
				rmSync(data, { recursive: true, force: true });
			}
		}
	);

	test('the album page offers Download for offline and updates when it is stored', { skip: standIn && 'the stand-in server has no album page' }, async () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const previous = subsonic.state.audio;
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(5) };
		const { app, page } = await launch(data);
		try {
			const logs = [];
			page.on('console', (message) => logs.push(message.text()));
			await page.getByLabel('Server address').waitFor();
			await page.getByLabel('Server address').fill(server.url);
			await page.getByRole('button', { name: 'Connect' }).click();
			await page.waitForURL(`${server.url}/login**`);
			await page.getByLabel('Username').fill('testuser');
			await page.getByLabel('Password').fill('testpass');
			await page.getByRole('button', { name: /sign in/i }).click();
			await page.waitForURL(`${server.url}/`);
			await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
			await page.waitForFunction(() => innerWidth >= 1200);
			await page.evaluate(() =>
				localStorage.setItem(
					'heddohon:audio-processing',
					JSON.stringify({ enabled: true, gains: Array(10).fill(0), correction: null, visualiser: false })
				)
			);
			await page.goto(`${server.url}/albums/al1`, { waitUntil: 'networkidle' });
			await page.locator('h1').first().waitFor();
			const button = page.getByRole('button', { name: 'Download for offline', exact: true });
			await button.waitFor();
			await button.click();
			const dialog = page.getByRole('dialog', { name: 'Download for offline' });
			await dialog.waitFor();
			await dialog.getByLabel('Format').selectOption('mp3');
			await dialog.getByLabel('Bitrate').selectOption('128');
			await dialog.getByRole('button', { name: 'Download', exact: true }).click();
			await page.getByRole('button', { name: 'Downloaded for offline', exact: true }).waitFor({ timeout: 15_000 });
			const state = await page.evaluate(() => window.heddohonOffline.state());
			assert.equal(state.collections.length, 1);
			assert.equal(state.collections[0].sourceId, 'al1');
			assert.deepEqual(state.collections[0].quality, { codec: 'mp3', bitrateKbps: 128 });
			assert.ok(state.collections[0].songs.length >= 2);

			// The rail's Downloads link opens the tab in the main window; Play hands the local file to the app's player.
			const sidebarDownloads = page.getByRole('link', { name: 'Downloads', exact: true });
			await sidebarDownloads.waitFor();
			await sidebarDownloads.click();
			await page.waitForURL(`${server.url}/downloads`);
			await page.getByRole('heading', { name: 'Downloaded music' }).waitFor();
			const tab = (name) => page.getByRole('radio', { name });
			await tab('Albums (1)').waitFor();
			assert.equal(await tab('Albums (1)').getAttribute('aria-checked'), 'true');
			const collection = page.locator('li.collection').first();
			await collection.getByText(new RegExp(`${state.collections[0].songs.length} tracks.*MP3 128 kbps`)).waitFor();
			await waitFor(() => collection.locator('img.cover').evaluate((image) => image.complete && image.naturalWidth > 0));
			await collection.getByRole('button', { name: 'Play', exact: true }).click();
			await page.waitForFunction((title) => document.querySelector('aside.panel h2.title')?.textContent === title, state.collections[0].songs[0].title);
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((audio) => audio.src.startsWith('heddohon-media://audio/') && !audio.paused && audio.currentTime > 0.05));
			await page.waitForTimeout(300);
			assert.equal(logs.some((line) => line.includes('CORS access restrictions')), false, 'the local stream is silent through the audio graph');

			await page.goto(`${server.url}/offline.html`);
			await page.waitForURL((url) => url.protocol === 'heddohon-offline:');
			await page.getByRole('heading', { name: 'Downloaded music' }).waitFor();
			await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
			await page.waitForURL((url) => url.origin === server.url && url.pathname === '/');
			await page.waitForFunction(() => window.heddohonOffline);
			await waitFor(async () => (await page.evaluate(() => window.heddohonOffline.state()))?.account?.username === 'testuser');
			assert.equal(readdirSync(join(data, 'offline')).length, 1);
			assert.equal((await page.evaluate(() => window.heddohonOffline.identify(null))).account, null);
			assert.equal(readdirSync(join(data, 'offline')).length, 0);
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).offlineAccount, undefined);
		} finally {
			subsonic.state.audio = previous;
			await app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('a download started by the server page saves the file in the chosen folder', async () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const folder = join(data, 'downloads');
		const target = join(folder, 'hello.txt');
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(data, 'config.json'), JSON.stringify({ server: server.url }));
		const { app, page } = await launch(data);
		try {
			await app.evaluate(({ dialog }, target) => {
				dialog.showSaveDialogSync = () => target;
			}, target);
			await page.waitForURL((url) => url.origin === server.url);
			await page.evaluate(() => {
				const link = document.createElement('a');
				link.href = 'data:text/plain,hello-download';
				link.download = 'hello.txt';
				document.body.append(link);
				link.click();
			});
			await waitFor(() => existsSync(target));
			assert.equal(readFileSync(target, 'utf8'), 'hello-download');
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).downloadFolder, folder);
			await waitFor(async () => (await menuItem(app, 'Show in folder')).found);
			assert.equal(await clickMenuItem(app, 'Show in folder'), true);
			await new Promise((done) => setTimeout(done, 100));
			assert.deepEqual(await shownFiles(app), [target]);
		} finally {
			await app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	// #386: the window has no Back button of its own.
	test('Back and Forward, from the menu and a mouse\'s side buttons, step through the server\'s pages, and the page shows a Back link', { skip: standIn && 'the stand-in server has no pages to step through' }, async () => {
		const { app, page } = await launch();
		const view = (label) =>
			app.evaluate(({ Menu }, label) => Menu.getApplicationMenu().items.find((item) => item.label === 'View').submenu.items.find((item) => item.label === label).click(), label);
		const mouse = (command) => app.evaluate(({ BrowserWindow }, command) => BrowserWindow.getAllWindows()[0].emit('app-command', {}, command), command);
		try {
			await page.waitForURL(new RegExp(`^${server.url}/(login.*)?$`));
			if (page.url().includes('/login')) {
				await page.getByLabel('Username').fill('testuser');
				await page.getByLabel('Password').fill('testpass');
				await page.getByRole('button', { name: /sign in/i }).click();
				await page.waitForURL(`${server.url}/`);
			}
			// The wide layout, where the page has no Back link of its own in a browser. The window
			// opens at its saved size, which a headless start leaves at the 360px minimum.
			await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
			await page.waitForFunction(() => innerWidth >= 1200);
			// Signed in: the sign-in page behind the home page is not a way back.
			await view('Back');
			await page.waitForTimeout(500);
			assert.equal(page.url(), `${server.url}/`);
			assert.equal(await page.locator('main').getByRole('link', { name: 'Back', exact: true }).count(), 0);
			await page.evaluate(() => {
				const link = document.createElement('a');
				link.href = '/albums';
				document.body.append(link);
				link.click();
			});
			await page.waitForURL(`${server.url}/albums`);
			await page.locator('main').getByRole('link', { name: 'Back', exact: true }).waitFor();
			await page.locator('main a[href="/albums/al1"]').first().click();
			await page.waitForURL(`${server.url}/albums/al1`);

			await view('Back');
			await page.waitForURL(`${server.url}/albums`);
			await mouse('browser-backward');
			await page.waitForURL(`${server.url}/`);
			await view('Forward');
			await page.waitForURL(`${server.url}/albums`);
			await mouse('browser-forward');
			await page.waitForURL(`${server.url}/albums/al1`);
		} finally {
			await app.close();
		}
	});

	test('the server\'s page may name the audio outputs, and is refused the microphone and the camera', async () => {
		// Chromium's stand-in devices: a container has none, and a capture with none fails before anything is asked.
		const { app, page } = await launch(profile, ['--use-fake-device-for-media-stream']);
		try {
			await page.waitForURL((url) => url.origin === server.url);
			const capture = (constraints) =>
				page.evaluate(
					(constraints) =>
						navigator.mediaDevices.getUserMedia(constraints).then(
							(stream) => (stream.getTracks().forEach((track) => track.stop()), 'granted'),
							(err) => err.name
						),
					constraints
				);
			assert.equal(await capture({ audio: true }), 'NotAllowedError');
			assert.equal(await capture({ video: true }), 'NotAllowedError');
			assert.equal(await capture({ audio: true, video: true }), 'NotAllowedError');
			// The outputs keep their names, which the output list in the player shows.
			const outputs = await page.evaluate(async () =>
				(await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'audiooutput').map((device) => device.label)
			);
			assert.ok(outputs.length > 0 && outputs.every((label) => label !== ''), JSON.stringify(outputs));
		} finally {
			await app.close();
		}
	});

	test('a window the server\'s page opens is held to the server too, and another file named setup.html gets nothing', async () => {
		const elsewhere = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const { app, page } = await launch();
		try {
			await page.waitForURL((url) => url.origin === server.url);
			// Named now, while it is the only one: a closed window stays in the list for a moment, at its head on Windows.
			const first = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id);
			const [second] = await Promise.all([app.waitForEvent('window'), page.evaluate(() => void window.open(`${location.origin}/login`))]);
			await second.waitForURL((url) => url.origin === server.url);
			const before = (await opened(app)).length;
			await second.evaluate(() => {
				const link = document.createElement('a');
				link.href = 'https://example.com/from-the-second-window';
				document.body.append(link);
				link.click();
			});
			await second.waitForTimeout(500);
			assert.deepEqual((await opened(app)).slice(before), ['https://example.com/from-the-second-window']);
			assert.equal(new URL(second.url()).origin, server.url);
			await second.close();

			// The address screen's calls answer the package's own file only: the saved headers are among them.
			writeFileSync(join(elsewhere, 'setup.html'), '<!doctype html><title>Not the app</title>');
			await app.evaluate(({ BrowserWindow }, [id, file]) => BrowserWindow.fromId(id).loadFile(file), [first, join(elsewhere, 'setup.html')]);
			await page.waitForURL((url) => url.protocol === 'file:');
			assert.equal(await page.evaluate(() => window.heddohonDesktop.state()), null);
			assert.deepEqual(await page.evaluate(() => window.heddohonDesktop.connect('https://example.com', '')), { error: 'Not allowed.' });

			// The downloads window's calls answer the package's own file only too.
			writeFileSync(join(elsewhere, 'downloads.html'), '<!doctype html><title>Not the downloads window</title>');
			await app.evaluate(({ BrowserWindow }, [id, file]) => BrowserWindow.fromId(id).loadFile(file), [first, join(elsewhere, 'downloads.html')]);
			await page.waitForURL((url) => url.protocol === 'file:');
			assert.equal(await page.evaluate(() => window.heddohonDownloads.state()), null);
			assert.equal(await page.evaluate(() => window.heddohonDownloads.cancel(1)), false);
			assert.equal(await page.evaluate(() => window.heddohonDownloads.reveal(1)), false);
			assert.equal(await page.evaluate(() => window.heddohonDownloads.chooseFolder()), false);
			assert.deepEqual(await page.evaluate(() => window.heddohonDownloads.open(1)), { error: 'Not allowed.' });
			assert.deepEqual(await page.evaluate(() => window.heddohonDownloads.saveAs(1)), { error: 'Not allowed.' });
		} finally {
			await app.close();
			rmSync(elsewhere, { recursive: true, force: true });
		}
	});

	test('a server that does not answer shows its own offline page once it has been open, and the address screen before that', async () => {
		await server.stop();

		// The profile that has had the server open holds its service worker, which answers with the offline page.
		// The stand-in has no service worker, so there is no offline page to show.
		if (!standIn) {
			const known = await launch();
			try {
				await known.page.getByRole('heading', { name: /cannot reach its server/ }).waitFor();
				assert.equal(new URL(known.page.url()).origin, server.url);
			} finally {
				await known.app.close();
			}
		}

		// A profile that only has the address: back to the address screen, with the address kept.
		const fresh = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		writeFileSync(join(fresh, 'config.json'), JSON.stringify({ server: server.url }));
		const { app, page } = await launch(fresh);
		try {
			await page.getByRole('alert').filter({ hasText: 'could not be reached' }).waitFor();
			assert.equal(await page.getByLabel('Server address').inputValue(), server.url);
		} finally {
			await app.close();
			rmSync(fresh, { recursive: true, force: true });
		}
	});
});

/** A WAV of silence, which the element plays and the desktop's media controls see. */
function silentWav(seconds) {
	const rate = 8000;
	const samples = rate * seconds;
	const wav = Buffer.alloc(44 + samples * 2);
	wav.write('RIFF', 0);
	wav.writeUInt32LE(36 + samples * 2, 4);
	wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate * 2, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write('data', 36);
	wav.writeUInt32LE(samples * 2, 40);
	return wav;
}

describe('the desktop media controls', () => {
	const dbus = (...args) => execFileSync('dbus-send', ['--session', '--print-reply', ...args], { encoding: 'utf8' });

	test('a playing track is on MPRIS, and its PlayPause pauses it', { skip: (standIn && 'the stand-in server plays nothing') || (!process.env.DBUS_SESSION_BUS_ADDRESS && 'no D-Bus session') }, async () => {
		const backend = await startSubsonic({ artistCount: 3 });
		backend.state.audio = { type: 'audio/wav', body: silentWav(60) };
		const up = await startApp({ subsonicUrl: backend.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_REMOTE_CONTROL: 'false' } });
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		writeFileSync(join(data, 'config.json'), JSON.stringify({ server: up.url }));
		const { app, page } = await launch(data);
		try {
			await page.getByLabel('Username').fill('testuser');
			await page.getByLabel('Password').fill('testpass');
			await page.getByRole('button', { name: /sign in/i }).click();
			await page.waitForURL(`${up.url}/`);
			await page.goto(`${up.url}/albums/al1`);
			await page.getByRole('button', { name: 'Play Song 1a', exact: true }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0.5));

			// Chromium names its player after its process.
			let name;
			for (let i = 0; i < 20 && !name; i++) {
				name = /org\.mpris\.MediaPlayer2\.[\w.]+/.exec(dbus('--dest=org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus.ListNames'))?.[0];
				if (!name) await new Promise((done) => setTimeout(done, 250));
			}
			assert.ok(name, 'no MPRIS player on the session bus');
			const metadata = dbus(`--dest=${name}`, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties.Get', 'string:org.mpris.MediaPlayer2.Player', 'string:Metadata');
			assert.match(metadata, /Song 1a/);

			dbus(`--dest=${name}`, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player.PlayPause');
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].every((a) => a.paused));
		} finally {
			await app.close();
			await up.stop();
			await backend.close();
			rmSync(data, { recursive: true, force: true });
		}
	});
});

describe('the Discord activity', { skip: (standIn && 'the stand-in server plays nothing') || (process.platform === 'win32' && 'a Unix socket') }, () => {
	const { encode, FRAME, HANDSHAKE, ICON } = require('../discord.js');

	/** A Discord on a socket of its own: it answers the handshake with READY and keeps every activity it is sent. */
	async function fakeDiscord(at) {
		const { createServer } = await import('node:net');
		const activities = [];
		const sockets = new Set();
		const server = createServer((socket) => {
			sockets.add(socket);
			let buffered = Buffer.alloc(0);
			socket.on('data', (chunk) => {
				buffered = Buffer.concat([buffered, chunk]);
				while (buffered.length >= 8 && buffered.length >= 8 + buffered.readInt32LE(4)) {
					const op = buffered.readInt32LE(0);
					const body = JSON.parse(buffered.subarray(8, 8 + buffered.readInt32LE(4)).toString('utf8'));
					buffered = buffered.subarray(8 + buffered.readInt32LE(4));
					if (op === HANDSHAKE) socket.write(encode(FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } }));
					else if (body.cmd === 'SET_ACTIVITY') activities.push(body.args.activity);
				}
			});
		});
		await new Promise((done) => server.listen(at, done));
		return { activities, close: () => new Promise((done) => (sockets.forEach((socket) => socket.destroy()), server.close(() => done()))) };
	}

	async function start(data, socket) {
		const app = await startShell({
			executablePath: packaged ?? executablePath,
			args: packaged ? ['--no-sandbox'] : [shell, '--no-sandbox'],
			env: {
				...process.env,
				HEDDOHON_DESKTOP_DATA: data,
				HEDDOHON_DESKTOP_NO_UPDATE_CHECK: '1',
				HEDDOHON_DESKTOP_DISCORD_APP: '123456789012345678',
				HEDDOHON_DESKTOP_DISCORD_SOCKET: socket
			},
			timeout: 30_000
		});
		return { app, page: await app.firstWindow() };
	}

	const until = async (check, what, ms = 15_000) => {
		const deadline = Date.now() + ms;
		while (!check()) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await new Promise((done) => setTimeout(done, 100));
		}
	};

	test('is off until switched on, then shows the playing song with the icon for an album with no release, and clears on pause', async () => {
		const backend = await startSubsonic({ artistCount: 3 });
		backend.state.audio = { type: 'audio/wav', body: silentWav(60) };
		const up = await startApp({ subsonicUrl: backend.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_REMOTE_CONTROL: 'false' } });
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const socket = join(data, 'discord-ipc-0');
		const discord = await fakeDiscord(socket);
		writeFileSync(join(data, 'config.json'), JSON.stringify({ server: up.url }));
		const { app, page } = await start(data, socket);
		const play = async () => {
			await page.goto(`${up.url}/albums/al1`);
			await page.getByRole('button', { name: 'Play Song 1a', exact: true }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0.5));
		};
		try {
			await page.getByLabel('Username').fill('testuser');
			await page.getByLabel('Password').fill('testpass');
			await page.getByRole('button', { name: /sign in/i }).click();
			await page.waitForURL(`${up.url}/`);
			// The switch is in the server's Settings, This browser, and starts off.
			await page.goto(`${up.url}/settings?tab=playback`);
			const row = page.locator('label.row', { hasText: 'Show what plays on Discord' });
			await row.waitFor();
			assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'false');
			assert.equal(
				await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.some((entry) => /Discord/.test(entry.label ?? ''))),
				false,
				'the menu still has a Discord item'
			);

			// Off: nothing goes to Discord.
			await play();
			await page.waitForTimeout(2000);
			assert.deepEqual(discord.activities, []);

			await page.goto(`${up.url}/settings?tab=playback`);
			await row.getByRole('switch').click();
			for (let i = 0; i < 50 && JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).discord !== true; i++) await page.waitForTimeout(100);
			assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).discord, true);
			await page.reload();
			assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'true', 'the switch is not kept');
			await play();
			await until(() => discord.activities.some((activity) => activity?.details === 'Song 1a'), 'the activity');
			const shown = discord.activities.findLast((activity) => activity?.details === 'Song 1a');
			assert.equal(shown.type, 2);
			assert.equal(shown.assets.large_image, ICON, 'album 1 has no MusicBrainz release');
			assert.ok(shown.timestamps.end > shown.timestamps.start);

			await page.evaluate(() => [...document.querySelectorAll('audio')].forEach((a) => a.pause()));
			await until(() => discord.activities.at(-1) === null, 'the activity to clear');

		} finally {
			await app.close();
			await discord.close();
			await up.stop();
			await backend.close();
			rmSync(data, { recursive: true, force: true });
		}
	});
});

describe('a newer release', () => {
	/** GitHub's answer for the latest release, from a server of the suite's own. */
	async function releases(tag) {
		const { createServer } = await import('node:http');
		const hits = { count: 0 };
		const mock = createServer((_request, response) => {
			hits.count++;
			response.setHeader('content-type', 'application/json');
			response.end(JSON.stringify({ tag_name: tag }));
		});
		await new Promise((done) => mock.listen(0, '127.0.0.1', done));
		return { url: `http://127.0.0.1:${mock.address().port}/latest`, hits, close: () => new Promise((done) => (mock.close(() => done()), mock.closeAllConnections())) };
	}

	async function start(data, url, env = {}) {
		const app = await startShell({
			executablePath: packaged ?? executablePath,
			args: packaged ? ['--no-sandbox'] : [shell, '--no-sandbox'],
			env: { ...process.env, HEDDOHON_DESKTOP_DATA: data, HEDDOHON_DESKTOP_RELEASES: url, ...env },
			timeout: 30_000
		});
		// In place before the check, which waits 5 seconds after the start.
		await app.evaluate(({ dialog, shell }) => {
			globalThis.__asked = [];
			globalThis.__opened = [];
			dialog.showMessageBox = async (_window, options) => {
				globalThis.__asked.push(options.message);
				return { response: 0 };
			};
			shell.openExternal = async (url) => void globalThis.__opened.push(url);
		});
		return app;
	}
	const menuLabels = (app) =>
		app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.map((item) => item.label));

	test('is said once in a dialog, stays in the menu, and Get it opens its page', async () => {
		const mock = await releases('v99.1.0');
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		try {
			const first = await start(data, mock.url);
			try {
				await first.firstWindow();
				await waitFor(async () => (await first.evaluate(() => globalThis.__asked.length)) === 1);
				assert.deepEqual(await first.evaluate(() => globalThis.__asked), ['Heddohon 99.1.0 is available']);
				assert.deepEqual(await first.evaluate(() => globalThis.__opened), ['https://github.com/zorcerer/heddohon/releases/tag/v99.1.0']);
				assert.ok((await menuLabels(first)).includes('Version 99.1.0 is available'));
			} finally {
				await first.close();
			}

			// The next start: in the menu again, and not said again.
			for (let i = 0; i < 100 && lockHeld(data); i++) await new Promise((done) => setTimeout(done, 100));
			const second = await start(data, mock.url);
			try {
				await second.firstWindow();
				await waitFor(async () => (await menuLabels(second)).includes('Version 99.1.0 is available'));
				assert.deepEqual(await second.evaluate(() => globalThis.__asked), []);
				assert.equal(mock.hits.count, 2);
			} finally {
				await second.close();
			}
		} finally {
			await mock.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('nothing is said for the same or an earlier release, or for an answer that is not a version', async () => {
		for (const tag of ['v0.0.0', 'latest']) {
			const mock = await releases(tag);
			const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
			const app = await start(data, mock.url);
			try {
				await app.firstWindow();
				await waitFor(() => mock.hits.count === 1);
				await new Promise((done) => setTimeout(done, 500));
				assert.deepEqual(await app.evaluate(() => globalThis.__asked), [], tag);
				assert.ok(!(await menuLabels(app)).some((label) => /is available/.test(label)), tag);
			} finally {
				await app.close();
				await mock.close();
				rmSync(data, { recursive: true, force: true });
			}
		}
	});

	test('Check for updates in the menu asks when it is chosen, and says what it found each time', async () => {
		const choose = (app) =>
			app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === 'Check for updates…').click());
		const asked = (app) => app.evaluate(() => globalThis.__asked);

		// A newer release: said every time it is asked for, and Get it opens its page.
		const newer = await releases('v99.1.0');
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const app = await start(data, newer.url, { HEDDOHON_DESKTOP_NO_UPDATE_CHECK: '1' });
		try {
			await app.firstWindow();
			assert.equal(newer.hits.count, 0, 'nothing asked at the start with the check switched off');
			await choose(app);
			await waitFor(async () => (await asked(app)).length === 1);
			await choose(app);
			await waitFor(async () => (await asked(app)).length === 2);
			assert.deepEqual(await asked(app), ['Heddohon 99.1.0 is available', 'Heddohon 99.1.0 is available']);
			assert.deepEqual(await app.evaluate(() => globalThis.__opened), Array(2).fill('https://github.com/zorcerer/heddohon/releases/tag/v99.1.0'));
		} finally {
			await app.close();
			await newer.close();
			rmSync(data, { recursive: true, force: true });
		}

		// The latest already, and GitHub out of reach: each says so.
		const same = await releases('v0.0.0');
		const other = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const second = await start(other, same.url, { HEDDOHON_DESKTOP_NO_UPDATE_CHECK: '1' });
		try {
			await second.firstWindow();
			await choose(second);
			await waitFor(async () => (await asked(second)).length === 1);
			await same.close();
			await choose(second);
			await waitFor(async () => (await asked(second)).length === 2);
			assert.deepEqual(await asked(second), ['This is the latest release', 'GitHub could not be reached']);
			assert.deepEqual(await second.evaluate(() => globalThis.__opened), []);
		} finally {
			await second.close();
			await same.close().catch(() => undefined);
			rmSync(other, { recursive: true, force: true });
		}
	});
});

describe('installing a newer release', { skip: process.platform === 'win32' && 'the Windows installer is not run from the suite' }, () => {
	const choose = (app) =>
		app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === 'Check for updates…').click());
	const asked = (app) => app.evaluate(() => globalThis.__asked);

	/** A release whose assets are the metadata the app reads and the AppImage it downloads. */
	async function release(options = {}) {
		const { createServer } = await import('node:http');
		const version = options.version ?? '99.1.0';
		const body = options.body ?? Buffer.from('the newer app'.repeat(40));
		const slow = options.slow === true;
		const chunk = options.chunk ?? 4;
		const delay = options.delay ?? 30;
		const checksum = options.checksum ?? createHash('sha512').update(body).digest('base64');
		const hits = { metadata: 0, appimage: 0 };
		let base = '';
		const server = createServer((request, response) => {
			const url = new URL(request.url, 'http://x');
			if (url.pathname === '/latest') {
				response.setHeader('content-type', 'application/json');
				response.end(
					JSON.stringify({
						tag_name: `v${version}`,
						assets: [
							{ name: 'latest-linux.yml', browser_download_url: `${base}/latest-linux.yml` },
							{ name: `heddohon-${version}-x86_64.AppImage`, browser_download_url: `${base}/appimage` }
						]
					})
				);
				return;
			}
			if (url.pathname === '/latest-linux.yml') {
				hits.metadata++;
				response.end(
					[
						`version: ${version}`,
						'files:',
						`  - url: heddohon-${version}-x86_64.AppImage`,
						`    sha512: ${checksum}`,
						`    size: ${body.length}`
					].join('\n')
				);
				return;
			}
			if (url.pathname === '/appimage') {
				hits.appimage++;
				response.setHeader('content-type', 'application/octet-stream');
				response.setHeader('content-length', body.length);
				if (!slow) {
					response.end(body);
					return;
				}
				let at = 0;
				let timer = null;
				const send = () => {
					if (response.destroyed) return;
					if (at >= body.length) return response.end();
					response.write(body.subarray(at, at + chunk));
					at += chunk;
					timer = setTimeout(send, delay);
				};
				request.on('close', () => clearTimeout(timer));
				send();
				return;
			}
			response.statusCode = 404;
			response.end();
		});
		await new Promise((done) => server.listen(0, '127.0.0.1', done));
		base = `http://127.0.0.1:${server.address().port}`;
		return { url: `${base}/latest`, hits, close: () => new Promise((done) => (server.close(() => done()), server.closeAllConnections())) };
	}

	/** A start whose dialogs answer from a queue: the first 0 is Download and install, the second Restart and install. */
	async function start(data, url, env = {}) {
		const app = await startShell({
			executablePath: packaged ?? executablePath,
			args: packaged ? ['--no-sandbox'] : [shell, '--no-sandbox'],
			env: { ...process.env, HEDDOHON_DESKTOP_DATA: data, HEDDOHON_DESKTOP_RELEASES: url, HEDDOHON_DESKTOP_NO_UPDATE_CHECK: '1', ...env },
			timeout: 30_000
		});
		await app.firstWindow();
		await app.evaluate(({ dialog, app }) => {
			globalThis.__asked = [];
			globalThis.__answers = [0, 0];
			globalThis.__relaunched = 0;
			globalThis.__exited = 0;
			dialog.showMessageBox = async (_window, options) => {
				globalThis.__asked.push({ message: options.message, buttons: options.buttons, type: options.type });
				return { response: globalThis.__answers.shift() ?? 1 };
			};
			app.relaunch = () => void globalThis.__relaunched++;
			app.exit = () => void globalThis.__exited++;
		});
		return app;
	}

	const fresh = () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const appImage = join(data, 'heddohon-test.AppImage');
		writeFileSync(appImage, 'the old app');
		return { data, appImage };
	};

	test('downloads the AppImage, checks its SHA-512, and replaces it when the app restarts', async () => {
		const source = await release({ slow: true });
		const { data, appImage } = fresh();
		const app = await start(data, source.url, { APPIMAGE: appImage });
		try {
			const progress = app.waitForEvent('window');
			await choose(app);
			await waitFor(async () => (await asked(app)).length === 1);
			const update = await progress;
			await update.getByRole('progressbar').waitFor();
			assert.match(await update.locator('#title').textContent(), /Downloading Heddohon 99\.1\.0/);
			await waitFor(async () => (await asked(app)).length === 2);
			assert.deepEqual(await asked(app), [
				{ message: 'Heddohon 99.1.0 is available', buttons: ['Download and install', 'Later'], type: 'info' },
				{ message: 'Heddohon 99.1.0 is ready', buttons: ['Restart and install', 'Later'], type: 'info' }
			]);
			assert.equal(source.hits.metadata, 1);
			assert.equal(source.hits.appimage, 1);
			assert.equal(await app.evaluate(() => globalThis.__relaunched), 1);
			assert.equal(await app.evaluate(() => globalThis.__exited), 1);
			assert.equal(readFileSync(appImage, 'utf8'), 'the newer app'.repeat(40));
			assert.equal(existsSync(`${appImage}.update`), false);
		} finally {
			await app.close();
			await source.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('installs a download left for later when the app quits', async () => {
		const source = await release();
		const { data, appImage } = fresh();
		const app = await start(data, source.url, { APPIMAGE: appImage });
		try {
			// The availability dialog is answered Download and install, the ready one Later.
			await app.evaluate((_electron, answers) => {
				globalThis.__answers = answers;
			}, [0, 1]);
			await choose(app);
			await waitFor(async () => (await asked(app)).length === 2);
			assert.equal(readFileSync(appImage, 'utf8'), 'the old app', 'nothing replaced before a quit');
			assert.equal(existsSync(`${appImage}.update`), true);
			assert.equal(await app.evaluate(() => globalThis.__relaunched), 0);

			const closed = app.waitForEvent('close');
			await app.evaluate(({ app }) => app.quit());
			await closed;
			assert.equal(readFileSync(appImage, 'utf8'), 'the newer app'.repeat(40));
			assert.equal(existsSync(`${appImage}.update`), false);
		} finally {
			await app.close();
			await source.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('can be cancelled, which leaves no file and says no more', async () => {
		// Slow enough that the window is there long enough to be pressed, whatever
		// the machine: 4096 bytes, 16 at a time, 40ms apart.
		const source = await release({ body: Buffer.from('x'.repeat(4096)), slow: true, chunk: 16, delay: 40 });
		const { data, appImage } = fresh();
		const app = await start(data, source.url, { APPIMAGE: appImage });
		try {
			const progress = app.waitForEvent('window');
			await choose(app);
			await waitFor(async () => (await asked(app)).length === 1);
			const update = await progress;
			await update.waitForFunction(() => document.getElementById('progress').value > 0);
			// Pressed from the page: the window is small, and a click through Playwright
			// waits for a viewport it cannot see. The click closes the window, so the
			// answer can be gone before it arrives.
			await update.locator('#cancel').evaluate((button) => button.click()).catch(() => undefined);
			await waitFor(() => update.isClosed());
			await new Promise((done) => setTimeout(done, 500));
			assert.deepEqual(await asked(app), [
				{ message: 'Heddohon 99.1.0 is available', buttons: ['Download and install', 'Later'], type: 'info' }
			]);
			assert.equal(existsSync(`${appImage}.update`), false);
			assert.equal(readFileSync(appImage, 'utf8'), 'the old app');
		} finally {
			await app.close();
			await source.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('is deleted when it does not match its checksum, and is not installed', async () => {
		const source = await release({ checksum: createHash('sha512').update('not the body').digest('base64') });
		const { data, appImage } = fresh();
		const app = await start(data, source.url, { APPIMAGE: appImage });
		try {
			await choose(app);
			await waitFor(async () => (await asked(app)).length === 2);
			assert.deepEqual(await asked(app), [
				{ message: 'Heddohon 99.1.0 is available', buttons: ['Download and install', 'Later'], type: 'info' },
				{ message: 'The update did not match its checksum', buttons: ['OK'], type: 'error' }
			]);
			assert.equal(readFileSync(appImage, 'utf8'), 'the old app');
			assert.equal(existsSync(`${appImage}.update`), false);
		} finally {
			await app.close();
			await source.close();
			rmSync(data, { recursive: true, force: true });
		}
	});
});

/** Waits up to 15 seconds for `condition` to hold. */
async function waitFor(condition) {
	for (let i = 0; i < 150; i++) {
		if (await condition()) return;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail('timed out waiting');
}

describe('a server behind a proxy that asks who you are', () => {
	let backend;
	let upstream;

	before(async () => {
		backend = await startSubsonic({ artistCount: 3 });
		upstream = await startServer({ subsonicUrl: backend.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_REMOTE_CONTROL: 'false' } });
	});

	/** Every proxy a test started, closed at the end whatever the test did: one left listening holds the run open. */
	const fronts = [];

	after(async () => {
		for (const front of fronts) await front.close().catch(() => undefined);
		await upstream?.stop();
		await backend?.close();
	});

	const fresh = () => mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
	const saved = (data) => JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'));
	/** The same for a loop that waits on it: the file is not there until the app has first saved. */
	const savedServer = (data) => {
		try {
			return saved(data).server;
		} catch {
			return undefined;
		}
	};
	const connect = async (page, address) => {
		await page.getByLabel('Server address').fill(address);
		// Pressed from the page: a click through Playwright waits for the navigation it
		// starts, and behind basic auth that one waits for the prompt this test answers.
		await page.locator('#connect').evaluate((button) => button.click());
	};

	test('headers are read one to a line, and the ones the app owns are refused', () => {
		assert.deepEqual(parseHeaders('X-Token: abc\n\n CF-Access-Client-Id:  id.access \n').headers, { 'X-Token': 'abc', 'CF-Access-Client-Id': 'id.access' });
		assert.deepEqual(parseHeaders('').headers, {});
		for (const text of ['Cookie: a=b', 'Host: evil.example', 'Sec-Fetch-Site: none', 'no colon here', 'X-Empty:', 'Bad Name: x']) {
			assert.ok(parseHeaders(text).error, text);
		}
		assert.equal(classify(302, ''), 'sign-in');
		assert.equal(classify(401, ''), 'sign-in');
		assert.equal(classify(200, '{"status":"ok"}'), 'heddohon');
		assert.equal(classify(200, '<html>'), 'other');
		assert.equal(classify(404, ''), 'other');
	});

	test('a sign-in page on another origin is shown in the window, and the server is saved once a Heddohon answers behind it', async () => {
		const front = await startFront(upstream.url, 'sso');
		fronts.push(front);
		const data = fresh();
		const { app, page } = await launch(data);
		try {
			await page.getByLabel('Server address').waitFor();
			await connect(page, front.url);
			// The proxy's page, on its own origin, in this window.
			await page.getByRole('heading', { name: 'Front sign-in' }).waitFor();
			assert.equal(new URL(page.url()).origin, front.signInUrl);
			assert.equal(saved(data).server, undefined, 'not saved before a Heddohon has answered');
			// It is given nothing of the desktop, and cannot reach the download controls.
			assert.equal(await page.evaluate(() => typeof window.heddohonDesktop), 'undefined');
			assert.equal(await page.evaluate(() => window.heddohonDownloads.state()), null);
			assert.equal(await page.evaluate(() => window.heddohonDownloads.cancel(1)), false);
			assert.equal(await page.evaluate(() => window.heddohonDownloads.reveal(1)), false);
			assert.equal(await page.evaluate(() => window.heddohonDownloads.chooseFolder()), false);
			assert.deepEqual(await page.evaluate(() => window.heddohonDownloads.open(1)), { error: 'Not allowed.' });
			assert.deepEqual(await page.evaluate(() => window.heddohonDownloads.saveAs(1)), { error: 'Not allowed.' });
			assert.equal(await page.evaluate(() => window.heddohonOffline.state()), null);
			assert.equal(await page.evaluate(() => window.heddohonOffline.identify({ id: 'x', backend: 'subsonic' })), null);
			assert.equal(await page.evaluate(() => window.heddohonOffline.openLibrary()), false);
			assert.equal(await page.evaluate(() => window.heddohonOffline.reconnect()), false);
			assert.deepEqual(await page.evaluate(() => window.heddohonOffline.download({ kind: 'album', sourceId: 'x', songs: [] })), { error: 'Not allowed.' });

			await page.getByRole('button', { name: 'Sign in to the front' }).click();
			await page.waitForURL(`${front.url}/login**`);
			await waitFor(() => savedServer(data) === front.url);
			assert.deepEqual(await opened(app), [], 'nothing was sent to the default browser');
			assert.equal(app.windows().length, 1);
		} finally {
			await app.close();
		}

		// The next start is signed in already: the cookie is in the profile.
		const again = await launch(data);
		try {
			await again.page.waitForURL(`${front.url}/login**`);
			assert.deepEqual(await opened(again.app), []);
		} finally {
			await again.app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('a header typed at the address screen goes to the server, is kept, and without it the proxy\'s refusal is explained', async () => {
		const front = await startFront(upstream.url, 'header');
		fronts.push(front);
		const data = fresh();
		const { app, page } = await launch(data);
		try {
			await page.getByLabel('Server address').waitFor();
			await connect(page, front.url);
			await page.getByRole('alert').filter({ hasText: 'asks for a sign-in this app could not complete' }).waitFor();
			assert.equal(front.seen.passed, 0);

			await page.locator('summary').click();
			await page.getByLabel('Request headers').fill('Cookie: front=1');
			await connect(page, front.url);
			await page.getByRole('alert').filter({ hasText: 'set by the app itself' }).waitFor();

			await page.getByLabel('Request headers').fill('X-Front-Token: letmein');
			await connect(page, front.url);
			await page.waitForURL(`${front.url}/login**`);
			assert.equal(saved(data).server, front.url);
			// Every request the page made carried it, its scripts and styles included.
			// The stand-in's page is one request; the real one's is its scripts and styles as well.
			assert.ok(front.seen.passed > (standIn ? 0 : 5) && front.seen.headers.every((headers) => headers['x-front-token'] === 'letmein'));
			// At rest: sealed where the desktop has a keyring, and in a file of the owner's alone where it has none.
			const config = saved(data);
			assert.ok(config.headersSealed || config.headersPlain === 'X-Front-Token: letmein');
			// File modes are Linux's; on Windows the profile is under the user's own AppData.
			if (process.platform !== 'win32') assert.equal(statSync(join(data, 'config.json')).mode & 0o077, 0, 'the profile file is the owner\'s alone');
		} finally {
			await app.close();
		}

		const again = await launch(data);
		try {
			await again.page.waitForURL(`${front.url}/login**`);
		} finally {
			await again.app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});

	test('a basic-auth challenge is answered from a prompt, and a cancelled one is explained', async () => {
		const front = await startFront(upstream.url, 'basic');
		fronts.push(front);
		const data = fresh();
		const { app, page } = await launch(data);
		try {
			await page.getByLabel('Server address').waitFor();
			const prompted = app.waitForEvent('window');
			await connect(page, front.url);
			const prompt = await prompted;
			await prompt.getByText(/asks for a name and password \(front\)/).waitFor();
			// Pressed from the prompt's own page, which closes under the press: a click
			// through Playwright waits on a window that is gone, and in CI ran to its timeout.
			await prompt.locator('#cancel').evaluate((button) => button.click()).catch(() => undefined);
			await page.getByRole('alert').filter({ hasText: 'asks for a sign-in this app could not complete' }).waitFor();

			const second = app.waitForEvent('window');
			await connect(page, front.url);
			const again = await second;
			await again.getByLabel('User name').fill('ada');
			await again.getByLabel('Password').fill('lovelace');
			await again.locator('button[type="submit"]').evaluate((button) => button.click()).catch(() => undefined);
			await page.waitForURL(`${front.url}/login**`);
			await waitFor(() => savedServer(data) === front.url);
			assert.ok(!readFileSync(join(data, 'config.json'), 'utf8').includes('lovelace'), 'the password is not kept');
		} finally {
			await app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});
});

describe('a graphics driver Chromium cannot use', () => {
	test('the second failure of the GPU process switches to software rendering and starts again, the next start says so once, and the menu has the switch', async () => {
		const data = mkdtempSync(join(tmpdir(), 'heddohon-desktop-'));
		const menuItem = (app) =>
			app.evaluate(({ Menu }) => {
				const item = Menu.getApplicationMenu().items.find((menu) => menu.label === 'Heddohon').submenu.items.find((entry) => entry.label === 'Software rendering');
				return { checked: item.checked };
			});
		const saved = () => JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'));
		/** In place before the dialog, which waits 2 seconds after the start. Answers with this button. */
		const answering = (app, response) =>
			app.evaluate(({ dialog }, response) => {
				globalThis.__said = [];
				dialog.showMessageBox = async (_window, options) => {
					globalThis.__said.push([options.message, options.buttons]);
					return { response };
				};
			}, response);
		const said = (app) => app.evaluate(() => globalThis.__said);
		const { app, page } = await launch(data);
		try {
			await page.getByLabel('Server address').waitFor();
			assert.deepEqual(await menuItem(app), { checked: false });
			await app.evaluate(({ app }) => {
				globalThis.__restarted = 0;
				app.relaunch = () => void globalThis.__restarted++;
				app.exit = () => undefined;
				// One failure can be a driver being replaced under the app; two is the machine.
				app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed' });
			});
			assert.equal(await app.evaluate(() => globalThis.__restarted), 0);
			await app.evaluate(({ app }) => {
				// A renderer going is not the graphics driver.
				app.emit('child-process-gone', {}, { type: 'Utility', reason: 'crashed' });
				app.emit('child-process-gone', {}, { type: 'GPU', reason: 'launch-failed' });
			});
			assert.equal(await app.evaluate(() => globalThis.__restarted), 1);
			assert.equal(saved().softwareRendering, true);
		} finally {
			await app.close();
		}

		// The next start runs without the graphics card, and says so: in a dialog, and in the menu.
		const again = await launch(data);
		try {
			await answering(again.app, 0);
			await again.page.getByLabel('Server address').waitFor();
			assert.deepEqual(await menuItem(again.app), { checked: true });
			assert.equal(await again.app.evaluate(({ app }) => app.getGPUFeatureStatus().gpu_compositing.startsWith('disabled')), true);
			await waitFor(async () => (await said(again.app)).length === 1);
			assert.deepEqual(await said(again.app), [['Heddohon switched to software rendering', ['OK', 'Use the graphics card again']]]);
			await waitFor(() => saved().softwareRenderingSwitched === undefined);
			assert.equal(saved().softwareRendering, true);
		} finally {
			await again.app.close();
		}

		// Said once: the start after that is quiet.
		const third = await launch(data);
		try {
			await answering(third.app, 0);
			await third.page.getByLabel('Server address').waitFor();
			await new Promise((done) => setTimeout(done, 3000));
			assert.deepEqual(await said(third.app), []);
		} finally {
			await third.app.close();
		}

		// Use the graphics card again switches back and starts the app again.
		writeFileSync(join(data, 'config.json'), JSON.stringify({ ...saved(), softwareRenderingSwitched: true }));
		const back = await launch(data);
		try {
			await answering(back.app, 1);
			await back.app.evaluate(({ app }) => {
				globalThis.__restarted = 0;
				app.relaunch = () => void globalThis.__restarted++;
				app.exit = () => undefined;
			});
			await waitFor(async () => (await back.app.evaluate(() => globalThis.__restarted)) === 1);
			assert.equal(saved().softwareRendering, false);
			assert.equal(saved().softwareRenderingSwitched, undefined);
		} finally {
			await back.app.close();
			rmSync(data, { recursive: true, force: true });
		}
	});
});
