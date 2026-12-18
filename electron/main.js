/**
 * Heddohon for the desktop, Linux and Windows: a window around a server you run.
 *
 * Nothing of the web app is in this package. The first run asks for the
 * server's address, checks that a Heddohon answers there, and from then on the
 * window shows that server, so a server upgrade needs no new app. The app adds
 * a launcher entry, a window of its own, and Chromium's Media Session, which
 * the desktop's media controls read: MPRIS on Linux (media keys, `playerctl`),
 * the system media controls on Windows.
 *
 * The page is a remote one, so it is given next to nothing: context isolation
 * and the sandbox are on, there is no Node in it, and the preload exposes its
 * calls to the app's own two screens alone, but `heddohonPresence`, which says
 * what plays for the Discord activity and is heard only from the saved server. The window stays on the server's origin,
 * and any other address opens in the default browser.
 *
 * A server behind a proxy that asks who you are first (Authelia, Authentik,
 * oauth2-proxy, Cloudflare Access, plain basic auth) is reached three ways:
 *
 *  - Its sign-in pages are shown in the window. An origin the server, or
 *    another sign-in page, redirects the window to is a sign-in origin, and
 *    the window may move between those and back. A link on one of the
 *    server's own pages to anywhere else still opens in the browser.
 *  - Headers typed at the address screen are sent with every request to the
 *    server's origin, and to no other: a service token, for a proxy that takes
 *    one in place of a sign-in.
 *  - A basic-auth challenge from the server's origin is answered from a
 *    prompt.
 */
const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, safeStorage, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const { originOf, compareVersions, parseHeaders, formatHeaders, classify, safeFilename, freePath } = require('./lib');
const { OfflineLibrary } = require('./offline');
const { Presence, stateOf, activityOf, coverArtArchive } = require('./discord');
const { describeOutput } = require('./output');
const { metadataName, installable, versionOf, parseMetadata, fileFor, assetFor, matches } = require('./update');

const REPOSITORY = 'zorcerer/heddohon';
const SETUP = path.join(__dirname, 'setup.html');
const LOGIN = path.join(__dirname, 'login.html');
const UPDATE = path.join(__dirname, 'update.html');
const DOWNLOADS = path.join(__dirname, 'downloads.html');
const OFFLINE_UI = path.join(__dirname, 'offline-ui');
const OFFLINE_UI_ORIGIN = 'heddohon-offline://ui';
/** What the server's page may ask the desktop for. `media` is not among them; see where the handlers are set. */
const ALLOWED_PERMISSIONS = new Set(['speaker-selection', 'fullscreen', 'clipboard-sanitized-write', 'screen-wake-lock']);
const CHECK_TIMEOUT_MS = 8000;
const UPDATE_CHECK_DELAY_MS = 5000;
/** The word that the app switched to software rendering waits for the window too, and comes before the update. */
const SWITCH_NOTICE_DELAY_MS = 2000;
/** `/healthz` is a few dozen bytes. Nothing longer is read. */
const MAX_CHECK_BYTES = 64 * 1024;
/** How long a download may go without an answer before it is given up. */
const DOWNLOAD_IDLE_MS = 60 * 1000;
/** How often the download's window hears its progress, at most. */
const PROGRESS_MS = 200;

/**
 * The Discord application the activity is shown under (issue #358), "Heddohon"
 * in Discord's Developer Portal; its name is what Discord says is being
 * listened to. It is not a secret. Empty, Settings offers no switch for it.
 * `HEDDOHON_DESKTOP_DISCORD_APP` sets
 * another for one run, for the suite.
 */
const DISCORD_APPLICATION_ID = process.env.HEDDOHON_DESKTOP_DISCORD_APP || '1575320862918320169';

const NOT_HEDDOHON = (origin) => `${origin} answered, but not as a Heddohon server.`;
const UNREACHABLE = (origin) => `${origin} could not be reached. Check the address, and that this computer can open it in a browser.`;
const REFUSED = (origin) =>
	`${origin} asks for a sign-in this app could not complete. If the proxy in front of it takes a header, add it under "A sign-in in front of the server".`;

// Tests point this at a directory of their own.
if (process.env.HEDDOHON_DESKTOP_DATA) app.setPath('userData', process.env.HEDDOHON_DESKTOP_DATA);

// The Downloads window's player reads the offline files through this scheme.
protocol.registerSchemesAsPrivileged([
	{
		scheme: 'heddohon-media',
		// The app page needs CORS for Web Audio; the handler allows only the saved server's origin.
		privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
	},
	{ scheme: 'heddohon-offline', privileges: { standard: true, secure: true, supportFetchAPI: true } }
]);

// The id Windows groups the window, its taskbar button and its notifications under; the installer's shortcut carries the same.
if (process.platform === 'win32') app.setAppUserModelId('app.heddohon.desktop');

const configPath = () => path.join(app.getPath('userData'), 'config.json');

function readConfig() {
	try {
		const config = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
		return typeof config === 'object' && config !== null ? config : {};
	} catch {
		return {};
	}
}

let config = {};

/**
 * Software rendering, for a machine whose graphics driver Chromium cannot use:
 * a virtual machine, a remote desktop, some driver and compositor pairs. There
 * the GPU process fails as it starts (`AllocateRingBuffer() failed` is one way
 * it says so) and takes the window with it. The second failure in a run
 * switches hardware acceleration off for good and starts the app again, and
 * that start says so in a dialog, once. Software rendering in the Heddohon
 * menu switches it by hand, and `HEDDOHON_DESKTOP_NO_GPU=1` or `--disable-gpu`
 * does it for one run. It is decided before the app is ready, so the profile
 * is read here.
 */
config = readConfig();
if (config.softwareRendering || process.env.HEDDOHON_DESKTOP_NO_GPU) app.disableHardwareAcceleration();

/** Starts the app again. An AppImage is started as the file it is, not as the binary mounted inside it. */
function restart() {
	app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args: process.argv.slice(1) } : undefined);
	app.exit(0);
}

let gpuFailures = 0;
app.on('child-process-gone', (_event, details) => {
	if (details.type !== 'GPU' || details.reason === 'clean-exit' || details.reason === 'killed') return;
	gpuFailures++;
	if (gpuFailures < 2 || config.softwareRendering) return;
	config.softwareRendering = true;
	config.softwareRenderingSwitched = true;
	saveConfig();
	restart();
});

function saveConfig() {
	try {
		fs.mkdirSync(path.dirname(configPath()), { recursive: true });
		// Readable by its owner only: it can hold the headers below. On Windows the
		// mode means nothing, and the profile is under the user's own AppData.
		// Written beside and renamed over: the window's size is saved as it is
		// dragged, and a read in the middle of a write found an empty file.
		const beside = `${configPath()}.tmp`;
		fs.writeFileSync(beside, JSON.stringify(config, null, '\t'), { mode: 0o600 });
		fs.chmodSync(beside, 0o600);
		fs.renameSync(beside, configPath());
	} catch {
		// A profile that cannot be written: the address is asked for again next time.
	}
}

/** The headers sent to the server's origin, by name. */
let headers = {};

/**
 * Whether the desktop has a keyring to seal with: on Windows always, the
 * user's data protection key. On Linux without one, Chromium falls back to a
 * fixed password (`basic_text`), which is no better than plain text.
 */
const canSeal = () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';

function loadHeaders() {
	try {
		if (typeof config.headersSealed === 'string') {
			return parseHeaders(safeStorage.decryptString(Buffer.from(config.headersSealed, 'base64'))).headers ?? {};
		}
		if (typeof config.headersPlain === 'string') return parseHeaders(config.headersPlain).headers ?? {};
	} catch {
		// Sealed under a keyring that is gone: asked for again at the address screen.
	}
	return {};
}

/** Kept sealed with the desktop's keyring where there is one, and in the profile's file, mode 0600, where there is not. */
function storeHeaders(next) {
	headers = next;
	delete config.headersSealed;
	delete config.headersPlain;
	const text = formatHeaders(next);
	if (!text) return;
	if (canSeal()) config.headersSealed = safeStorage.encryptString(text).toString('base64');
	else config.headersPlain = text;
}

const originOrNull = (url) => {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
};

let win = null;
/** Why the address screen is showing, when it is not the first run. */
let notice = null;
/** An address behind a sign-in, shown in the window and not saved until a Heddohon has answered there. */
let pending = null;
/** Origins the window was redirected to on its way to the server: the proxy's sign-in pages. */
const signInOrigins = new Set();
/** The newest release this start found, the file this computer takes from it, and whether it can install it. */
let offered = null;
/** A downloaded update that is checked and waits for the app to restart. */
let readyUpdate = null;
/** The download's window and its work, while one is going. */
let updateWindow = null;
let downloadJob = null;
/** The version the progress window is downloading. */
let updateVersion = null;
/** The file of the last finished download from the server's page, for the menu's completed file actions. */
let lastDownload = null;
/** The downloads started by the saved server's page in this run, newest last. */
const downloads = new Map();
let nextDownloadId = 1;
let downloadsWindow = null;
/** Offline downloads kept in the app profile for the active account. */
let offline = null;

function showSetup(message = null) {
	notice = message;
	pending = null;
	void win?.loadFile(SETUP);
}

function isServer(url) {
	const origin = originOrNull(url);
	return origin !== null && (origin === config.server || origin === pending);
}

/** The saved server only: what a page has to be to ask the desktop for anything. */
function isSavedServer(url) {
	const origin = originOrNull(url);
	return origin !== null && origin === config.server;
}

/**
 * Whether `url` is this file of the package (the address screen or the
 * prompt) and not another file on the disk with its name. The page that passes
 * gets the calls in `preload.js`, the saved headers among them.
 */
function isOwnFile(url, file) {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== 'file:') return false;
		const [at, own] = [path.normalize(fileURLToPath(parsed)), path.normalize(file)];
		// Windows spells one file several ways: the drive letter in either case.
		return process.platform === 'win32' ? at.toLowerCase() === own.toLowerCase() : at === own;
	} catch {
		return false;
	}
}

/** Whether `url` is the desktop app's bundled offline Downloads page. */
function isOfflineUi(url) {
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'heddohon-offline:' && parsed.hostname === 'ui';
	} catch {
		return false;
	}
}

function openOutside(url) {
	try {
		const { protocol } = new URL(url);
		if (protocol === 'http:' || protocol === 'https:') void shell.openExternal(url);
	} catch {
		// Not an address.
	}
}

/** The saved server page the window is on, or null when it is the address screen or a sign-in page. */
function currentServerPage() {
	if (!win || win.isDestroyed()) return null;
	const current = win.webContents.getURL();
	return isSavedServer(current) ? current : null;
}

function openCurrentInBrowser() {
	const current = currentServerPage();
	if (current) openOutside(current);
}

function hasOfflineLibrary() {
	return Boolean(offline?.account && offline.state().collections.length > 0);
}

/** The limited offline Heddohon view: downloaded music and its player in the main window. */
function showOfflineLibrary() {
	if (!win || win.isDestroyed() || !hasOfflineLibrary()) return false;
	void win.loadURL(`${OFFLINE_UI_ORIGIN}/`);
	return true;
}

/** The profile folder, with `config.json` and the headers it keeps. */
function showConfigFolder() {
	const folder = path.dirname(configPath());
	try {
		fs.mkdirSync(folder, { recursive: true });
	} catch {
		// Already there, or the profile cannot be written: the folder still opens.
	}
	void Promise.resolve(shell.openPath(folder)).catch(() => undefined);
}

/** The remembered download folder, if it still exists and can be written to. */
function savedDownloadFolder() {
	const folder = config.downloadFolder;
	if (typeof folder !== 'string' || !folder) return null;
	try {
		if (!fs.statSync(folder).isDirectory()) return null;
		fs.accessSync(folder, fs.constants.W_OK);
		return folder;
	} catch {
		return null;
	}
}

/** Where the first download's Save As dialog starts: the Downloads folder under the server's file name. */
function firstDownloadPath(name) {
	try {
		fs.mkdirSync(app.getPath('downloads'), { recursive: true });
		return path.join(app.getPath('downloads'), name);
	} catch {
		return path.join(app.getPath('home'), name);
	}
}

/** Whether a download belongs to the saved server's main frame, and not a subframe or another page. */
function savedServerMainFrame(webContents, frame) {
	const main = webContents?.mainFrame;
	const mainUrl = main?.url ?? webContents?.getURL?.() ?? '';
	if (!isSavedServer(mainUrl)) return false;
	if (frame) {
		if (main && frame !== main) return false;
		if (!isSavedServer(frame.url ?? '')) return false;
	}
	return true;
}

/** The file of a completed download, or null when its path has gone. The path is kept only while it exists. */
function checkDownloadEntry(entry) {
	if (entry.state !== 'completed' || !entry.path) return null;
	if (fs.existsSync(entry.path)) return entry.path;
	if (lastDownload === entry.path) lastDownload = null;
	entry.path = null;
	entry.state = 'missing';
	return null;
}

function liveLastDownload() {
	if (!lastDownload) return null;
	if (fs.existsSync(lastDownload)) return lastDownload;
	lastDownload = null;
	return null;
}

function trimDownloads() {
	for (const [id, entry] of downloads) {
		if (downloads.size <= 30) break;
		if (entry.state === 'progressing') continue;
		downloads.delete(id);
	}
}

function downloadsPayload() {
	const list = [];
	for (const entry of downloads.values()) {
		checkDownloadEntry(entry);
		list.push({
			id: entry.id,
			name: entry.name,
			state: entry.state,
			received: entry.received,
			total: entry.total,
			error: entry.error
		});
	}
	const folder = savedDownloadFolder() ?? (typeof config.downloadFolder === 'string' ? config.downloadFolder : null);
	return { downloads: list, folder };
}

function sendDownloads() {
	const payload = downloadsPayload();
	if (downloadsWindow && !downloadsWindow.isDestroyed()) downloadsWindow.webContents.send('downloads:changed', payload);
	if (!win || win.isDestroyed()) return;
	const url = win.webContents.getURL();
	if (isSavedServer(url) || isOwnFile(url, DOWNLOADS)) win.webContents.send('downloads:changed', payload);
}

function broadcastOfflineState(state = offline?.state() ?? null) {
	if (!state) return;
	const winUrl = win && !win.isDestroyed() ? win.webContents.getURL() : '';
	if (win && !win.isDestroyed() && (isSavedServer(winUrl) || isOwnFile(winUrl, DOWNLOADS) || isOfflineUi(winUrl))) {
		win.webContents.send('offline:changed', state);
	}
	if (downloadsWindow && !downloadsWindow.isDestroyed()) downloadsWindow.webContents.send('offline:changed', state);
}

/** One byte range of an offline file, or null for no range and false when it cannot be served. */
function parseByteRange(value, size) {
	if (!value) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim());
	if (!match || (match[1] === '' && match[2] === '')) return false;
	let start;
	let end;
	if (match[1] === '') {
		const suffix = Number(match[2]);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(match[1]);
		end = match[2] === '' ? size - 1 : Number(match[2]);
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return false;
		end = Math.min(end, size - 1);
	}
	return { start, end };
}

async function handleOfflineMedia(request) {
	const url = new URL(request.url);
	const kind = url.hostname;
	const [key, file] = url.pathname.split('/').filter(Boolean);
	if ((kind !== 'audio' && kind !== 'cover') || !key || !file || !offline) return new Response('Not found', { status: 404 });
	const saved = config.server ? originOrNull(config.server) : null;
	const origin = request.headers.get('origin');
	if (origin && origin !== 'null' && origin !== OFFLINE_UI_ORIGIN && (!saved || origin !== saved)) {
		return new Response('Forbidden', { status: 403 });
	}
	const allowOrigin = origin && origin !== 'null' ? origin : saved;
	const info = offline.mediaInfo(key, kind, file);
	if (!info) return new Response('Not found', { status: 404 });
	let stat;
	try {
		stat = await fs.promises.stat(info.path);
	} catch {
		return new Response('Not found', { status: 404 });
	}
	if (!stat.isFile()) return new Response('Not found', { status: 404 });
	const headers = new Headers({
		'content-type': info.mime,
		'accept-ranges': 'bytes',
		'cache-control': 'private, max-age=31536000',
		'content-security-policy': "default-src 'none'; sandbox",
		'x-content-type-options': 'nosniff'
	});
	// The app's page is an http origin: Web Audio silences a media element whose stream lacks CORS approval.
	if (allowOrigin) headers.set('access-control-allow-origin', allowOrigin);
	const range = parseByteRange(request.headers.get('range'), stat.size);
	if (range === false) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${stat.size}` } });
	const start = range ? range.start : 0;
	const end = range ? range.end : stat.size - 1;
	if (range) headers.set('content-range', `bytes ${start}-${end}/${stat.size}`);
	headers.set('content-length', String(Math.max(0, end - start + 1)));
	const body = request.method === 'HEAD' || stat.size === 0 ? null : Readable.toWeb(fs.createReadStream(info.path, { start, end }));
	return new Response(body, { status: range ? 206 : 200, headers });
}

const OFFLINE_UI_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.woff2': 'font/woff2',
	'.woff': 'font/woff',
	'.wav': 'audio/wav',
	'.json': 'application/json'
};
/** The app's own pages' policy, with the local downloaded files allowed. */
const OFFLINE_UI_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; " +
	"img-src 'self' heddohon-media:; font-src 'self'; media-src 'self' heddohon-media:; connect-src 'self'; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/** The bundled offline Downloads page: the app's own layout and player, served from the package. */
async function handleOfflineUi(request) {
	const url = new URL(request.url);
	if (url.hostname !== 'ui') return new Response('Not found', { status: 404 });
	// The app's player and layout ask for server data as they do online; answer them empty so nothing logs a failed request.
	if (url.pathname === '/manifest.webmanifest' || url.pathname.startsWith('/api/')) {
		return new Response('{}', {
			status: 200,
			headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': '2' }
		});
	}
	let relative;
	try {
		relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
	} catch {
		return new Response('Bad request', { status: 400 });
	}
	const root = path.resolve(OFFLINE_UI);
	const file = path.resolve(root, relative);
	if (file !== root && !file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 });
	let stat;
	try {
		stat = await fs.promises.stat(file);
	} catch {
		return new Response('Not found', { status: 404 });
	}
	if (!stat.isFile()) return new Response('Not found', { status: 404 });
	const ext = path.extname(file).toLowerCase();
	const headers = {
		'content-type': OFFLINE_UI_TYPES[ext] ?? 'application/octet-stream',
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff'
	};
	if (ext === '.html') headers['content-security-policy'] = OFFLINE_UI_CSP;
	const body = request.method === 'HEAD' || stat.size === 0 ? null : Readable.toWeb(fs.createReadStream(file));
	return new Response(body, { status: 200, headers });
}

function createDownloadsWindow() {
	if (downloadsWindow && !downloadsWindow.isDestroyed()) return downloadsWindow;
	const window = new BrowserWindow({
		parent: win && !win.isDestroyed() ? win : undefined,
		width: 520,
		height: 480,
		minWidth: 360,
		minHeight: 240,
		title: 'Downloads',
		autoHideMenuBar: true,
		backgroundColor: '#08090a',
		show: false,
		webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
	});
	downloadsWindow = window;
	window.once('ready-to-show', () => {
		if (!window.isDestroyed()) window.show();
	});
	window.webContents.on('did-finish-load', () => {
		sendDownloads();
		if (offline) window.webContents.send('offline:changed', offline.state());
	});
	window.on('closed', () => {
		if (downloadsWindow === window) downloadsWindow = null;
	});
	void window.loadFile(DOWNLOADS);
	return window;
}

function openDownloadsWindow() {
	const window = createDownloadsWindow();
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
	sendDownloads();
}

function showDownloads() {
	if (win && !win.isDestroyed()) {
		const current = win.webContents.getURL();
		let page = '';
		try {
			page = isSavedServer(current) ? new URL(current).pathname : '';
		} catch {
			// Not an address the window can be on.
		}
		if (page && !page.startsWith('/login')) {
			// The offline page is served at a server address but has no app listener.
			void win.webContents
				.executeJavaScript("Boolean(document.querySelector('.app'))")
				.then((app) => {
					if (!win || win.isDestroyed()) return;
					if (!app) return openDownloadsWindow();
					if (win.isMinimized()) win.restore();
					win.show();
					win.focus();
					win.webContents.send('downloads:open');
				})
				.catch(() => openDownloadsWindow());
			return;
		}
		if (isOwnFile(current, DOWNLOADS) || isOfflineUi(current)) {
			if (win.isMinimized()) win.restore();
			win.show();
			win.focus();
			return;
		}
	}
	openDownloadsWindow();
}

function completedDownload(id) {
	const entry = downloads.get(Number(id));
	if (!entry) return { entry: null, file: null };
	const file = checkDownloadEntry(entry);
	if (!file) {
		buildMenu();
		sendDownloads();
	}
	return { entry, file };
}

async function openDownloadPath(file) {
	if (!file || !fs.existsSync(file)) {
		if (lastDownload === file) {
			lastDownload = null;
			buildMenu();
		}
		sendDownloads();
		return { error: 'That file is no longer there.' };
	}
	const error = await shell.openPath(file);
	return { error: error ? 'The file could not be opened.' : null };
}

function saveDownloadAsPath(file) {
	if (!file || !fs.existsSync(file)) return { error: 'That file is no longer there.', path: null };
	const options = { title: 'Save downloaded file as', defaultPath: file };
	const chosen =
		downloadsWindow && !downloadsWindow.isDestroyed()
			? dialog.showSaveDialogSync(downloadsWindow, options)
			: win && !win.isDestroyed()
				? dialog.showSaveDialogSync(win, options)
				: dialog.showSaveDialogSync(options);
	if (!chosen) return { error: null, path: null };
	if (path.resolve(chosen) !== path.resolve(file)) {
		try {
			fs.mkdirSync(path.dirname(chosen), { recursive: true });
			fs.copyFileSync(file, chosen);
		} catch {
			return { error: 'The file could not be saved there.', path: null };
		}
	}
	return { error: null, path: chosen };
}

function chooseDownloadFolder() {
	const options = {
		title: 'Choose download folder',
		defaultPath: savedDownloadFolder() ?? (typeof config.downloadFolder === 'string' ? config.downloadFolder : firstDownloadPath('')),
		properties: ['openDirectory', 'createDirectory']
	};
	const chosen =
		downloadsWindow && !downloadsWindow.isDestroyed()
			? dialog.showOpenDialogSync(downloadsWindow, options)
			: win && !win.isDestroyed()
				? dialog.showOpenDialogSync(win, options)
				: dialog.showOpenDialogSync(options);
	if (!chosen || chosen.length === 0) return false;
	config.downloadFolder = chosen[0];
	saveConfig();
	sendDownloads();
	return true;
}

function showDownloadProblem(message, detail) {
	if (!win || win.isDestroyed()) return;
	void dialog.showMessageBox(win, { type: 'error', title: 'Heddohon', message, detail, buttons: ['OK'] });
}

function saveLastDownloadAs(file) {
	const result = saveDownloadAsPath(file);
	if (result.error) showDownloadProblem('The downloaded file could not be saved', result.error);
}

async function openLastDownload(file) {
	const result = await openDownloadPath(file);
	if (result.error) showDownloadProblem('The downloaded file could not be opened', result.error);
}

function revealLastDownload(file) {
	if (!file || !fs.existsSync(file)) {
		lastDownload = null;
		buildMenu();
		showDownloads();
		return;
	}
	shell.showItemInFolder(file);
}

/**
 * Downloads started by the saved server's main frame use the remembered
 * folder, or ask once where to save the first one. Each is tracked for the
 * Downloads window: progress, cancellation and the completed file's actions.
 * The completed path is kept only while the file exists.
 */
function handleDownload(_event, item, webContents, frame) {
	if (!savedServerMainFrame(webContents, frame)) return;
	const name = safeFilename(item.getFilename());
	const folder = savedDownloadFolder();
	const target = folder ? freePath(folder, name, fs.existsSync) : null;
	const entry = {
		id: nextDownloadId++,
		name,
		state: 'progressing',
		received: 0,
		total: 0,
		path: target,
		error: null,
		item
	};
	const bytes = () => {
		if (typeof item.getReceivedBytes === 'function') entry.received = item.getReceivedBytes();
		if (typeof item.getTotalBytes === 'function') entry.total = item.getTotalBytes();
	};
	if (typeof item.on === 'function') {
		item.on('updated', (_updated, state) => {
			bytes();
			if (state === 'interrupted') {
				entry.state = 'failed';
				entry.error = 'The download was interrupted.';
				entry.path = null;
				showDownloads();
			} else if (state === 'progressing' && entry.state === 'failed') {
				entry.state = 'progressing';
				entry.error = null;
			}
			sendDownloads();
		});
	}
	item.once('done', (_done, state) => {
		bytes();
		entry.item = null;
		if (state === 'completed') {
			const saved = item.getSavePath() || entry.path;
			if (saved && fs.existsSync(saved)) {
				entry.state = 'completed';
				entry.path = saved;
				lastDownload = saved;
				const parent = path.dirname(saved);
				if (parent && parent !== config.downloadFolder) {
					config.downloadFolder = parent;
					saveConfig();
				}
			} else {
				entry.state = 'missing';
				entry.path = null;
			}
			buildMenu();
			sendDownloads();
			return;
		}
		if (state === 'cancelled') {
			entry.state = 'cancelled';
			entry.path = null;
			entry.error = null;
			sendDownloads();
			return;
		}
		entry.state = 'failed';
		entry.path = null;
		entry.error = state === 'interrupted' ? 'The download was interrupted.' : 'The download could not be completed.';
		sendDownloads();
		showDownloads();
	});
	if (target) item.setSavePath(target);
	else {
		const options = { title: 'Save download', defaultPath: firstDownloadPath(name) };
		const chosen = win && !win.isDestroyed() ? dialog.showSaveDialogSync(win, options) : dialog.showSaveDialogSync(options);
		if (!chosen) {
			item.cancel();
			return;
		}
		item.setSavePath(chosen);
		entry.path = chosen;
		const parent = path.dirname(chosen);
		if (parent && parent !== config.downloadFolder) {
			config.downloadFolder = parent;
			saveConfig();
		}
	}
	downloads.set(entry.id, entry);
	trimDownloads();
	showDownloads();
	sendDownloads();
}

/** One GET that follows nothing: the status, where a redirect points, and the start of the body. */
function get(url) {
	return new Promise((resolve, reject) => {
		const request = net.request({ url, redirect: 'manual', credentials: 'omit' });
		for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
		const timer = setTimeout(() => request.abort(), CHECK_TIMEOUT_MS);
		const done = (answer) => {
			clearTimeout(timer);
			resolve(answer);
		};
		request.on('redirect', (status) => {
			done({ status, body: '' });
			request.abort();
		});
		request.on('response', (response) => {
			const chunks = [];
			let size = 0;
			response.on('data', (chunk) => {
				size += chunk.length;
				if (size <= MAX_CHECK_BYTES) chunks.push(chunk);
			});
			response.on('end', () => done({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
			response.on('error', reject);
		});
		request.on('abort', () => reject(new Error('aborted')));
		request.on('error', (err) => {
			clearTimeout(timer);
			reject(err);
		});
		request.end();
	});
}

/**
 * What answers at `origin`: `heddohon` when `/healthz` says ok and there is a
 * manifest, `sign-in` when something in front of it asks who is asking, or
 * `{ error }` with what to tell the person at the address screen.
 */
async function check(origin) {
	try {
		const health = await get(`${origin}/healthz`);
		const kind = classify(health.status, health.body);
		if (kind === 'sign-in') return 'sign-in';
		if (kind !== 'heddohon') return { error: NOT_HEDDOHON(origin) };
		return (await get(`${origin}/manifest.webmanifest`)).status === 200 ? 'heddohon' : { error: NOT_HEDDOHON(origin) };
	} catch {
		return { error: UNREACHABLE(origin) };
	}
}

/**
 * The same question asked from the page the window has reached, once a sign-in
 * is behind it: there it carries what the sign-in left, a cookie or an
 * answered challenge, which a request from this process would not. Until it
 * says yes the address is not saved, and the page is given no permissions
 * (`isSavedServer`).
 */
async function verifyPending(contents) {
	const origin = pending;
	if (!origin || !isServer(contents.getURL())) return;
	const ok = await contents
		.executeJavaScript(
			`Promise.all([fetch('/healthz').then((r) => (r.ok ? r.json() : null)), fetch('/manifest.webmanifest').then((r) => r.ok)])
				.then(([health, manifest]) => health?.status === 'ok' && manifest === true)
				.catch(() => false)`
		)
		.catch(() => false);
	// Not yet is not no: a proxy's sign-in page can be on the server's origin
	// (oauth2-proxy's is), and the next page the window reaches is asked again.
	if (ok !== true || pending !== origin) return;
	config.server = origin;
	pending = null;
	saveConfig();
}

/*
 * A window stays on the server and on the sign-in pages in front of it. From a
 * sign-in page it may go on to another (a proxy hands over to an identity
 * provider with a form or a script, not always a redirect), and that one
 * becomes a sign-in origin too. From one of the server's own pages, anywhere
 * else is the default browser's.
 *
 * Every window, not only the first: a page on the server may open another
 * (`window.open` to its own origin), which is held to the same.
 */
function confine(contents) {
	contents.on('will-navigate', (event, url) => {
		if (isServer(url) || isOwnFile(url, SETUP) || isOwnFile(url, DOWNLOADS) || isOfflineUi(url)) return;
		const to = originOrNull(url);
		const from = originOrNull(contents.getURL());
		if (to && to !== 'null' && (signInOrigins.has(to) || (from && signInOrigins.has(from)))) {
			signInOrigins.add(to);
			return;
		}
		event.preventDefault();
		openOutside(url);
	});
	contents.setWindowOpenHandler(({ url }) => {
		if (isServer(url)) return { action: 'allow' };
		openOutside(url);
		return { action: 'deny' };
	});
}
app.on('web-contents-created', (_event, contents) => confine(contents));

function createWindow() {
	const bounds = config.window ?? {};
	win = new BrowserWindow({
		width: bounds.width ?? 1280,
		height: bounds.height ?? 860,
		x: bounds.x,
		y: bounds.y,
		minWidth: 360,
		minHeight: 480,
		backgroundColor: '#08090a',
		autoHideMenuBar: true,
		title: 'Heddohon',
		icon: path.join(__dirname, 'build', 'icon.png'),
		webPreferences: {
			preload: path.join(__dirname, 'preload.js'),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webviewTag: false,
			spellcheck: false
		}
	});
	if (bounds.maximized) win.maximize();

	// The size and place are kept for the next start.
	let timer = null;
	const remember = () => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			if (!win || win.isDestroyed()) return;
			config.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
			saveConfig();
		}, 500);
	};
	win.on('resize', remember);
	win.on('move', remember);
	win.on('closed', () => {
		clearTimeout(timer);
		win = null;
	});

	const contents = win.webContents;
	// The server not answering when the app starts: back to the address screen, with the address kept.
	contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
		// -3 is a load that was replaced by another, not a failure.
		if (!isMainFrame || code === -3 || !isServer(url)) return;
		if (showOfflineLibrary()) return;
		showSetup(`${config.server ?? pending} could not be reached.`);
	});
	// An address behind a sign-in: when the window is on it, ask it what it is.
	contents.on('did-navigate', (_event, url, status) => {
		// "Open in browser" is for a page of the saved server alone.
		buildMenu();
		if (!pending || !isServer(url)) return;
		// The proxy turned the window away with nothing to sign in to.
		if (status === 401 || status === 403) showSetup(REFUSED(pending));
	});
	contents.on('did-finish-load', () => {
		void verifyPending(contents);
		// A service worker answers a failed navigation with its offline page and status 200.
		if (!isSavedServer(contents.getURL()) || !hasOfflineLibrary()) return;
		void contents
			.executeJavaScript("Boolean(document.getElementById('retry'))")
			.then((offlinePage) => {
				if (offlinePage && hasOfflineLibrary()) showOfflineLibrary();
			})
			.catch(() => undefined);
	});
	// A mouse's back and forward buttons. Windows and Linux name them so;
	// Chromium in a window of its own does nothing with them.
	win.on('app-command', (_event, command) => {
		if (command === 'browser-backward') step(-1);
		else if (command === 'browser-forward') step(1);
	});

	if (config.server) void win.loadURL(config.server);
	else showSetup();
}

/**
 * Back or forward through the window's history, by one page. Only to a page
 * of the saved server: the address screen and a proxy's sign-in page are in
 * the history too, and going back onto either left the app. Heddohon's own
 * sign-in page is skipped as well, being behind the first page after it.
 */
function step(by) {
	const history = win?.webContents.navigationHistory;
	if (!history) return;
	const index = history.getActiveIndex() + by;
	if (index < 0 || index >= history.length()) return;
	const entry = history.getEntryAtIndex(index);
	if (!entry || !isSavedServer(entry.url) || new URL(entry.url).pathname === '/login') return;
	if (by < 0) history.goBack();
	else history.goForward();
}

function buildMenu() {
	// One line says what a newer release is, and what the menu does with it:
	// install it when it is downloaded, download it when it can be, or open
	// its page when this copy has to be replaced by hand.
	const update = readyUpdate
		? { label: `Restart to install Heddohon ${readyUpdate.version}`, click: () => void installAndRestart() }
		: offered?.install && !offered.portable
			? { label: `Download Heddohon ${offered.version}`, click: () => void downloadUpdate() }
			: offered
				? { label: `Version ${offered.version} is available`, click: () => openOutside(offered.url) }
				: null;
	const last = liveLastDownload();
	const template = [
		{
			label: 'Heddohon',
			submenu: [
				{ label: 'Change server…', click: () => showSetup() },
				{ label: 'Show config folder', click: () => showConfigFolder() },
				{ type: 'separator' },
				...(update ? [update, { type: 'separator' }] : []),
				{ label: `Version ${app.getVersion()}`, enabled: false },
				{ label: 'Check for updates…', click: () => void checkForUpdate(true) },
				{ type: 'separator' },
				{
					label: 'Software rendering',
					type: 'checkbox',
					checked: Boolean(config.softwareRendering),
					// Decided before the app is ready, so a change starts it again.
					click: () => {
						config.softwareRendering = !config.softwareRendering;
						delete config.softwareRenderingSwitched;
						saveConfig();
						restart();
					}
				},
				{ type: 'separator' },
				{ role: 'quit' }
			]
		},
		{ role: 'editMenu' },
		{
			label: 'View',
			submenu: [
				{ label: 'Open in browser', enabled: currentServerPage() !== null, click: () => openCurrentInBrowser() },
				{ label: 'Downloads…', click: () => showDownloads() },
				// The way back from a sign-in page that led somewhere else.
				{ label: 'Go to the server', accelerator: 'Alt+Home', click: () => config.server && void win?.loadURL(config.server) },
				{ label: 'Back', accelerator: 'Alt+Left', click: () => step(-1) },
				{ label: 'Forward', accelerator: 'Alt+Right', click: () => step(1) },
				{ role: 'reload' },
				{ type: 'separator' },
				...(last
					? [
							{ label: 'Open file', click: () => void openLastDownload(last) },
							{ label: 'Show in folder', click: () => revealLastDownload(last) },
							{ label: 'Save as…', click: () => saveLastDownloadAs(last) },
							{ type: 'separator' }
						]
					: []),
				{ role: 'resetZoom' },
				{ role: 'zoomIn' },
				{ role: 'zoomOut' },
				{ type: 'separator' },
				{ role: 'togglefullscreen' }
			]
		}
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Says that the app switched itself to software rendering, once, at the start
 * that follows the switch. "Use the graphics card again" undoes it, for a
 * failure that was the driver being replaced.
 */
async function saySwitched() {
	if (!config.softwareRendering || !config.softwareRenderingSwitched || !win || win.isDestroyed()) return;
	const { response: choice } = await dialog.showMessageBox(win, {
		type: 'info',
		title: 'Heddohon',
		message: 'Heddohon switched to software rendering',
		detail:
			'The graphics driver failed twice as the app started, so the app now draws without the graphics card. Scrolling and animation can be slower. It stays this way until Software rendering is unticked in the menu (press Alt, then Heddohon).',
		buttons: ['OK', 'Use the graphics card again'],
		defaultId: 0,
		cancelId: 0
	});
	delete config.softwareRenderingSwitched;
	if (choice === 1) config.softwareRendering = false;
	saveConfig();
	if (choice === 1) restart();
}

/**
 * Asks GitHub for the latest release: once per start, and whenever Check for
 * updates is chosen from the menu. A newer one goes in the menu, where it
 * stays, and is said in a dialog: once per release for the check at the start,
 * since the menu bar is hidden until Alt is pressed, and every time for one
 * that was asked for. Asked for, it also says when this is the latest, or that
 * GitHub could not be reached.
 *
 * When the release carries the metadata electron-builder writes (`latest.yml`
 * and the AppImage's `latest-linux*.yml`), the dialog offers to download and
 * install it. The metadata names this computer's file and its SHA-512, and a
 * file that does not match is never run. A portable .exe, and a copy run from
 * an unpacked folder, are still replaced by hand.
 *
 * `HEDDOHON_DESKTOP_RELEASES` points the question elsewhere, for the suite.
 */
async function checkForUpdate(asked = false) {
	if (!asked && process.env.HEDDOHON_DESKTOP_NO_UPDATE_CHECK) return;
	const say = (message, detail) => {
		if (asked && win && !win.isDestroyed()) void dialog.showMessageBox(win, { type: 'info', title: 'Heddohon', message, detail, buttons: ['OK'] });
	};
	try {
		const response = await net.fetch(process.env.HEDDOHON_DESKTOP_RELEASES || `https://api.github.com/repos/${REPOSITORY}/releases/latest`, {
			headers: { accept: 'application/vnd.github+json' },
			credentials: 'omit'
		});
		if (!response.ok) return say('GitHub could not be asked', `It answered ${response.status}. The releases are at github.com/${REPOSITORY}/releases.`);
		const latest = await response.json();
		const version = versionOf(latest.tag_name);
		if (!version) return say('GitHub could not be asked', 'Its answer named no release.');
		if (compareVersions(version, app.getVersion()) <= 0) {
			offered = null;
			buildMenu();
			return say('This is the latest release', `Heddohon ${app.getVersion()}.`);
		}

		// A portable .exe is replaced by hand even though Windows has an installer.
		const portable = process.platform === 'win32' && Boolean(process.env.PORTABLE_EXECUTABLE_DIR || process.env.PORTABLE_EXECUTABLE_FILE);
		offered = { version, url: `https://github.com/${REPOSITORY}/releases/tag/v${version}`, install: null, portable };
		if (!portable && installable(process.platform, process.arch)) {
			const metadata = assetFor(latest.assets, metadataName(process.platform, process.arch));
			if (metadata) {
				try {
					const answer = await net.fetch(metadata.url, { credentials: 'omit' });
					const parsed = answer.ok ? parseMetadata(await answer.text()) : null;
					const file = parsed?.version === version ? fileFor(parsed, process.platform, process.arch) : null;
					const asset = file && assetFor(latest.assets, file.url);
					if (file && asset) offered.install = { file, asset };
				} catch {
					// Without its metadata the file cannot be checked: the releases page is the way.
				}
			}
		}
		buildMenu();
		// Once per release for the check at the start; every time for one that was asked for.
		if ((!asked && config.toldVersion === version) || !win || win.isDestroyed()) return;
		config.toldVersion = version;
		saveConfig();
		await askToUpdate();
	} catch {
		// Offline, or GitHub not reachable: asked again at the next start.
		say('GitHub could not be reached', 'Check the connection and try again.');
	}
}

/** Says that a newer release is here, and starts the download when that is what was chosen. */
async function askToUpdate() {
	if (!offered || !win || win.isDestroyed()) return;
	if (readyUpdate?.version === offered.version) return askToRestart();
	const canInstall = Boolean(offered.install) && !offered.portable;
	const detail = canInstall
		? `This is ${app.getVersion()}. It downloads now and installs when the app restarts. The download can be cancelled.`
		: offered.portable
			? `This is ${app.getVersion()}. This copy runs from a portable .exe, which is replaced by hand. The newer file is on the releases page.`
			: `This is ${app.getVersion()}. The newer app is on the releases page. It stays listed in the menu (press Alt, then Heddohon).`;
	const { response } = await dialog.showMessageBox(win, {
		type: 'info',
		title: 'Heddohon',
		message: `Heddohon ${offered.version} is available`,
		detail,
		buttons: canInstall ? ['Download and install', 'Later'] : ['Get it', 'Later'],
		defaultId: 0,
		cancelId: 1
	});
	if (response !== 0) return;
	if (canInstall) void downloadUpdate();
	else openOutside(offered.url);
}

/** Says that the file is downloaded and checked, and offers to restart into it. */
async function askToRestart() {
	if (!readyUpdate || !win || win.isDestroyed()) return;
	const { response } = await dialog.showMessageBox(win, {
		type: 'info',
		title: 'Heddohon',
		message: `Heddohon ${readyUpdate.version} is ready`,
		detail: 'The update was downloaded and checked against its SHA-512. It is installed when the app restarts, or when it quits.',
		buttons: ['Restart and install', 'Later'],
		defaultId: 0,
		cancelId: 1
	});
	if (response === 0) void installAndRestart();
}

/** Something went wrong while getting an update. The player keeps playing. */
function reportUpdateError(message, detail) {
	if (win && !win.isDestroyed()) void dialog.showMessageBox(win, { type: 'error', title: 'Heddohon', message, detail, buttons: ['OK'] });
}

/**
 * Where the package is written. Beside the AppImage, so the rename at install
 * is on the same disk; in the profile for Windows, where the installer copies
 * it. `app` is the file an AppImage replaces.
 */
function downloadPath(install) {
	if (process.platform === 'linux') {
		const file = process.env.APPIMAGE;
		if (!file) return null;
		let app = file;
		try {
			app = fs.realpathSync(file);
		} catch {
			// Not there yet: the path as given is where the new one goes.
		}
		return { target: `${app}.update`, app };
	}
	if (process.platform === 'win32') {
		const directory = path.join(app.getPath('userData'), 'updates');
		const target = path.join(directory, path.basename(install.file.url));
		try {
			fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
			// An older release's installer, left from a download that was not installed, is no use now.
			for (const name of fs.readdirSync(directory)) {
				if (path.join(directory, name) !== target) fs.rmSync(path.join(directory, name), { recursive: true, force: true });
			}
		} catch {
			return null;
		}
		return { target, app: null };
	}
	return null;
}

/** Whether the file can be written, which is not true of an AppImage in a directory its owner cannot change. */
function canWrite(file) {
	try {
		fs.closeSync(fs.openSync(file, 'w', 0o600));
		return true;
	} catch {
		return false;
	}
}

function createUpdateWindow() {
	const window = new BrowserWindow({
		parent: win ?? undefined,
		width: 420,
		height: 240,
		resizable: false,
		minimizable: false,
		maximizable: false,
		autoHideMenuBar: true,
		backgroundColor: '#08090a',
		title: 'Heddohon',
		show: false,
		webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
	});
	updateWindow = window;
	window.once('ready-to-show', () => window.showInactive());
	window.on('closed', () => {
		if (updateWindow !== window) return;
		updateWindow = null;
		// The window is the only way to see a download: closing it cancels it.
		if (downloadJob) cancelDownload();
	});
	void window.loadFile(UPDATE);
	return window;
}

/** Downloads the newer release to its place, watching it the whole way, and checks it when it is whole. */
function downloadUpdate() {
	if (!offered?.install) return;
	if (downloadJob) {
		if (updateWindow && !updateWindow.isDestroyed()) updateWindow.focus();
		return;
	}
	const { version, install } = offered;
	const where = downloadPath(install);
	if (!where || !canWrite(where.target)) {
		reportUpdateError(
			'The update could not be saved',
			process.platform === 'linux'
				? `The app could not write beside ${where?.app ?? 'the AppImage'}. Get the new AppImage from the releases page.`
				: 'The app could not write to its profile. Get the new app from the releases page.'
		);
		return;
	}

	updateVersion = version;
	const window = createUpdateWindow();
	const job = {
		request: null,
		stream: null,
		window,
		target: where.target,
		app: where.app,
		version,
		install,
		received: 0,
		total: 0,
		sent: 0,
		idle: null,
		done: false,
		cancelled: false
	};
	downloadJob = job;

	const fail = (message, detail) => {
		if (job.done) return;
		job.done = true;
		clearTimeout(job.idle);
		try {
			job.request?.abort();
		} catch {
			// Already gone.
		}
		job.stream?.destroy();
		try {
			fs.unlinkSync(job.target);
		} catch {
			// Nothing was written.
		}
		if (downloadJob === job) downloadJob = null;
		if (job.window && !job.window.isDestroyed()) job.window.destroy();
		buildMenu();
		reportUpdateError(message, detail);
	};
	const send = () => {
		if (job.window.isDestroyed()) return;
		job.window.webContents.send('update:progress', { received: job.received, total: job.total });
	};
	const resetIdle = () => {
		clearTimeout(job.idle);
		job.idle = setTimeout(() => fail('The update could not be downloaded', 'The connection stopped answering. Check the connection and try again.'), DOWNLOAD_IDLE_MS);
	};
	const finish = () => {
		job.stream.end(async () => {
			if (job.done) return;
			clearTimeout(job.idle);
			job.done = true;
			let good = false;
			try {
				good = await matches(job.target, install.file.sha512);
			} catch {
				good = false;
			}
			// A cancel while the file was hashing has already removed it.
			if (job.cancelled) return;
			if (downloadJob === job) downloadJob = null;
			if (!good) {
				try {
					fs.unlinkSync(job.target);
				} catch {
					// Already gone.
				}
				if (!job.window.isDestroyed()) job.window.destroy();
				buildMenu();
				reportUpdateError('The update did not match its checksum', 'The file was not installed. Get the new app from the releases page.');
				return;
			}
			readyUpdate = { version: job.version, path: job.target, app: job.app, install };
			if (!job.window.isDestroyed()) job.window.destroy();
			buildMenu();
			void askToRestart();
		});
	};

	job.stream = fs.createWriteStream(where.target, { mode: 0o700 });
	job.stream.on('error', () => fail('The update could not be saved', 'The download could not be written. Check that the disk has room.'));
	resetIdle();

	const request = net.request({ url: install.asset.url, redirect: 'follow', credentials: 'omit' });
	job.request = request;
	request.on('response', (response) => {
		if (job.done) return response.resume();
		if (response.statusCode !== 200) {
			response.resume();
			return fail('The update could not be downloaded', `GitHub answered ${response.statusCode}. Get the new app from the releases page.`);
		}
		const length = Number(Array.isArray(response.headers['content-length']) ? response.headers['content-length'][0] : response.headers['content-length']);
		job.total = Number.isSafeInteger(length) && length > 0 ? length : install.file.size ?? 0;
		send();
		response.on('data', (chunk) => {
			if (job.done) return;
			job.received += chunk.length;
			resetIdle();
			if (!job.stream.write(chunk)) {
				response.pause();
				job.stream.once('drain', () => response.resume());
			}
			if (Date.now() - job.sent > PROGRESS_MS) {
				job.sent = Date.now();
				send();
			}
		});
		response.on('end', finish);
		response.on('error', () => fail('The update could not be downloaded', 'The connection failed. Check the connection and try again.'));
	});
	request.on('error', () => fail('The update could not be downloaded', 'GitHub could not be reached. Check the connection and try again.'));
	request.end();
}

/** Stops the download and removes what it wrote. A cancel is not an error. */
function cancelDownload() {
	const job = downloadJob;
	if (!job) return;
	downloadJob = null;
	job.done = true;
	job.cancelled = true;
	clearTimeout(job.idle);
	try {
		job.request?.abort();
	} catch {
		// Already gone.
	}
	job.stream?.destroy();
	try {
		fs.unlinkSync(job.target);
	} catch {
		// Nothing was written.
	}
	if (job.window && !job.window.isDestroyed()) job.window.destroy();
	buildMenu();
}

/** Runs the Windows installer. `forceRun` starts the app again when it is done. */
function launchInstaller(file, forceRun) {
	return new Promise((resolve, reject) => {
		const child = spawn(file, forceRun ? ['/S', '--force-run'] : ['/S'], { detached: true, stdio: 'ignore' });
		child.once('spawn', () => {
			child.unref();
			resolve();
		});
		child.once('error', reject);
	});
}

/** Installs the ready update and starts the app again. */
async function installAndRestart() {
	const update = readyUpdate;
	if (!update) return;
	readyUpdate = null;
	if (process.platform === 'win32') {
		try {
			await launchInstaller(update.path, true);
		} catch (error) {
			readyUpdate = update;
			buildMenu();
			reportUpdateError('The update could not be installed', String(error?.message ?? error));
			return;
		}
		buildMenu();
		app.quit();
		return;
	}
	try {
		fs.chmodSync(update.path, 0o755);
		fs.renameSync(update.path, update.app ?? process.env.APPIMAGE);
	} catch (error) {
		readyUpdate = update;
		buildMenu();
		reportUpdateError('The update could not be installed', String(error?.message ?? error));
		return;
	}
	buildMenu();
	restart();
}

/**
 * Installs a ready update as the app goes, without starting it again. The
 * next start is the newer one. A restart chosen in the dialog does not come
 * here: `installAndRestart` has replaced the file or started the installer
 * before the app exits.
 */
function installOnQuit() {
	const update = readyUpdate;
	if (!update) return;
	readyUpdate = null;
	try {
		if (process.platform === 'win32') {
			const child = spawn(update.path, ['/S'], { detached: true, stdio: 'ignore' });
			child.on('error', () => undefined);
			child.unref();
		} else {
			fs.chmodSync(update.path, 0o755);
			fs.renameSync(update.path, update.app ?? process.env.APPIMAGE);
		}
	} catch {
		// The app is going. The next start is the old one, and the check offers the update again.
	}
}

/** Only the app's own screens, files in this package, may call these. */
const fromOwnPage = (event, file) => isOwnFile(event.senderFrame?.url ?? '', file);

ipcMain.handle('setup:state', (event) =>
	fromOwnPage(event, SETUP) ? { server: config.server ?? '', notice, headers: formatHeaders(headers) } : null
);

ipcMain.handle('setup:connect', async (event, raw, headerText) => {
	if (!fromOwnPage(event, SETUP)) return { error: 'Not allowed.' };
	const origin = originOf(raw);
	if (!origin) return { error: 'That is not an address. It looks like https://music.example.com.' };
	const parsed = parseHeaders(headerText);
	if (parsed.error) return { error: parsed.error };

	// In place for the check itself, and put back if the address is turned down.
	const before = headers;
	headers = parsed.headers;
	const answer = await check(origin);
	if (typeof answer === 'object') {
		headers = before;
		return answer;
	}
	storeHeaders(parsed.headers);
	notice = null;
	signInOrigins.clear();
	if (config.server !== origin && offline?.account) {
		offline.setAccount(null);
		delete config.offlineAccount;
	}
	if (answer === 'heddohon') {
		config.server = origin;
		pending = null;
	} else {
		// A sign-in in front of it: shown in the window, and saved once a Heddohon answers behind it.
		delete config.server;
		pending = origin;
	}
	saveConfig();
	void win?.loadURL(origin);
	return { error: null };
});

/*
 * What plays, on Discord (issue #358; `discord.js`). The server's page says
 * what plays through `heddohonPresence` (`preload.js`), and only the saved
 * server's main frame is listened to, only with the switch on. The
 * page sends nothing while its account has "Report playback" off.
 *
 * The cover is asked of the server (`/api/presence`), and tried in this order:
 *
 *  1. The cover on the server, by a link Discord can fetch without a sign-in,
 *     where its administrator turned that on (`HEDDOHON_DISCORD_COVERS`). It
 *     is fetched once from a session of its own, with no cookie and none of
 *     the saved headers, as Discord would: a sign-in proxy in front of the
 *     server turns that away, and the next is used. An http server is
 *     skipped; Discord fetches https.
 *  2. The album's front on Cover Art Archive, by the MusicBrainz release the
 *     server knows it as. Nothing of the server reaches Discord this way.
 *  3. The app's icon.
 */
let presence = null;
/** Covers by album and cover id, each with when it was found. Up to 500, each for 12 hours, half a server link's life. */
const covers = new Map();
const MAX_COVERS = 500;
const COVER_MS = 12 * 60 * 60 * 1000;
const RELEASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SERVER_COVER = /^\/api\/presence-cover\/[A-Za-z0-9_.-]{1,1024}$/;

/** Whether `url` answers an image to a request with no cookie and no saved header. */
async function reachable(url) {
	try {
		const answer = await session.fromPartition('heddohon-discord-check').fetch(url, { method: 'HEAD', credentials: 'omit', redirect: 'error' });
		return answer.ok && (answer.headers.get('content-type') ?? '').startsWith('image/');
	} catch {
		return false;
	}
}

async function coverFor(contents, state) {
	const key = `${state.albumId ?? ''}\u0000${state.coverId ?? ''}`;
	const held = covers.get(key);
	if (held && Date.now() - held.at < COVER_MS) return held.cover;
	let cover = null;
	try {
		// Asked from the page, which carries the session.
		const query = new URLSearchParams();
		if (state.albumId) query.set('album', state.albumId);
		if (state.coverId) query.set('cover', state.coverId);
		const answer = await contents.executeJavaScript(
			`fetch('/api/presence?' + ${JSON.stringify(query.toString())}).then((r) => (r.ok ? r.json() : null)).catch(() => null)`
		);
		const own = typeof answer?.cover === 'string' && SERVER_COVER.test(answer.cover) && config.server?.startsWith('https://') ? `${config.server}${answer.cover}` : null;
		if (own && (await reachable(own))) cover = own;
		const release = answer?.release;
		if (!cover && typeof release === 'string' && RELEASE_ID.test(release)) {
			const url = coverArtArchive(release);
			// Cover Art Archive answers 404 for a release it has no front for, and Discord would show nothing.
			if ((await net.fetch(url, { method: 'HEAD', credentials: 'omit' })).ok) cover = url;
		}
	} catch {
		// Offline, or the page went away: the icon, and asked again on the next song.
		return null;
	}
	if (covers.size >= MAX_COVERS) covers.delete(covers.keys().next().value);
	covers.set(key, { cover, at: Date.now() });
	return cover;
}

/** Whether a call came from the saved server's own page, its main frame. */
const fromSavedServer = (event) => event.senderFrame === event.sender.mainFrame && isSavedServer(event.senderFrame?.url ?? '');
/** Whether a call came from the bundled offline Downloads page in the main window. */
const fromOfflineUi = (event) => event.senderFrame === event.sender.mainFrame && isOfflineUi(event.senderFrame?.url ?? '');
const fromOfflineApp = (event) => fromSavedServer(event) || fromOfflineUi(event);

/*
 * The switch, kept per computer in the profile's config.json and off until
 * turned on. The server's Settings shows it (This browser) and changes it
 * through these; nothing answers a page that is not the saved server's.
 */
ipcMain.handle('discord:state', (event) => (DISCORD_APPLICATION_ID && fromSavedServer(event) ? { on: Boolean(config.discord) } : null));
ipcMain.handle('discord:set', (event, on) => {
	if (!DISCORD_APPLICATION_ID || !fromSavedServer(event)) return null;
	config.discord = on === true;
	saveConfig();
	if (!config.discord) void presence?.stop();
	return { on: config.discord };
});

/*
 * The computer's audio output, for "What you're hearing" (issue #370;
 * `output.js`): its name and the rate and bit depth the system plays at, for
 * the output chosen in Heddohon by its label, or the default. Answered to the
 * saved server's page alone.
 */
ipcMain.handle('output:describe', (event, label) => {
	if (!fromOfflineApp(event)) return null;
	return describeOutput(typeof label === 'string' ? label.slice(0, 200) : '').catch(() => null);
});

ipcMain.on('presence', (event, raw) => {
	if (!DISCORD_APPLICATION_ID || !config.discord || !fromSavedServer(event)) return;
	const state = stateOf(raw);
	presence ??= new Presence(DISCORD_APPLICATION_ID);
	if (!state?.playing) return presence.set(null);
	const contents = event.sender;
	void coverFor(contents, state).then((cover) => presence?.set(activityOf(state, cover)));
});

/*
 * A basic-auth challenge, asked for in a small window over the main one. One
 * prompt at a time: a page and what it loads can each be challenged before the
 * first answer is in.
 */
let asking = null;
let answerLogin = null;

function askCredentials(host, realm) {
	asking ??= new Promise((resolve) => {
		const prompt = new BrowserWindow({
			parent: win ?? undefined,
			modal: Boolean(win),
			width: 420,
			height: 380,
			resizable: false,
			minimizable: false,
			maximizable: false,
			autoHideMenuBar: true,
			backgroundColor: '#08090a',
			title: 'Sign in',
			webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
		});
		let answered = false;
		answerLogin = { host, realm, submit: (credentials) => ((answered = true), resolve(credentials), prompt.close()) };
		prompt.on('closed', () => {
			if (!answered) resolve(null);
			asking = null;
			answerLogin = null;
		});
		void prompt.loadFile(LOGIN);
	});
	return asking;
}

ipcMain.handle('login:state', (event) => (fromOwnPage(event, LOGIN) && answerLogin ? { host: answerLogin.host, realm: answerLogin.realm } : null));
ipcMain.handle('login:submit', (event, username, password) => {
	if (!fromOwnPage(event, LOGIN) || !answerLogin) return;
	answerLogin.submit(username === null ? null : { username: String(username), password: String(password ?? '') });
});

/* The download's window: its version, and the way out of a download. */
ipcMain.handle('update:state', (event) => (fromOwnPage(event, UPDATE) ? { version: updateVersion } : null));
ipcMain.handle('update:cancel', (event) => {
	if (fromOwnPage(event, UPDATE)) cancelDownload();
});

/* File downloads: the package's own downloads page and the saved server's Downloads tab. */
const fromDownloadsPage = (event) => fromOwnPage(event, DOWNLOADS);
const fromDownloadsControl = (event) => fromDownloadsPage(event) || fromSavedServer(event);
ipcMain.handle('downloads:state', (event) => (fromDownloadsControl(event) ? downloadsPayload() : null));
ipcMain.handle('downloads:cancel', (event, id) => {
	if (!fromDownloadsControl(event)) return false;
	const entry = downloads.get(Number(id));
	if (!entry || entry.state !== 'progressing' || !entry.item) return false;
	entry.item.cancel();
	return true;
});
ipcMain.handle('downloads:open', async (event, id) => {
	if (!fromDownloadsControl(event)) return { error: 'Not allowed.' };
	const { file } = completedDownload(id);
	if (!file) return { error: 'That file is no longer there.' };
	return openDownloadPath(file);
});
ipcMain.handle('downloads:reveal', (event, id) => {
	if (!fromDownloadsControl(event)) return false;
	const { file } = completedDownload(id);
	if (!file) return false;
	shell.showItemInFolder(file);
	return true;
});
ipcMain.handle('downloads:saveAs', (event, id) => {
	if (!fromDownloadsControl(event)) return { error: 'Not allowed.' };
	const { file } = completedDownload(id);
	if (!file) return { error: 'That file is no longer there.' };
	return { error: saveDownloadAsPath(file).error };
});
ipcMain.handle('downloads:chooseFolder', (event) => (fromDownloadsControl(event) ? chooseDownloadFolder() : false));

/* Offline downloads, answered only to the saved server's main frame or the Downloads window. */
ipcMain.handle('offline:identify', (event, raw) => {
	if (!fromOfflineApp(event) || !offline) return null;
	const state = offline.setAccount(raw);
	if (state.account) {
		config.offlineAccount = state.account;
		saveConfig();
	} else if (config.offlineAccount) {
		delete config.offlineAccount;
		saveConfig();
	}
	return state;
});
ipcMain.handle('offline:state', (event) => (fromOfflineApp(event) && offline ? offline.state() : null));
ipcMain.handle('offline:download', (event, raw) => (fromSavedServer(event) && offline ? offline.download(raw) : { error: 'Not allowed.' }));
ipcMain.handle('offline:remove', (event, id) =>
	fromOfflineApp(event) && offline ? offline.remove(typeof id === 'string' ? id : '') : { error: 'Not allowed.' }
);
ipcMain.handle('offline:cancel', (event, id) => (fromOfflineApp(event) && offline ? offline.cancel(typeof id === 'string' ? id : '') : false));
ipcMain.handle('offline:openLibrary', (event) => {
	if (!fromSavedServer(event)) return false;
	showDownloads();
	return true;
});
ipcMain.handle('offline:openOfflineMode', (event) => (fromSavedServer(event) ? showOfflineLibrary() : false));
ipcMain.handle('offline:reconnect', (event) => {
	if (!(fromDownloadsPage(event) || fromOfflineApp(event)) || !config.server) return false;
	void win?.loadURL(config.server);
	return true;
});
ipcMain.handle('offline:pageState', (event) => (fromDownloadsPage(event) && offline ? offline.state() : null));
ipcMain.handle('offline:pageRemove', (event, id) =>
	fromDownloadsPage(event) && offline ? offline.remove(typeof id === 'string' ? id : '') : { error: 'Not allowed.' }
);
ipcMain.handle('offline:pageCancel', (event, id) => (fromDownloadsPage(event) && offline ? offline.cancel(typeof id === 'string' ? id : '') : false));

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on('second-instance', () => {
		if (!win) return;
		if (win.isMinimized()) win.restore();
		win.focus();
	});

	// Answered only for the server and its sign-in pages; any other challenge, and a proxy's, is refused as before.
	app.on('login', (event, _contents, details, authInfo, callback) => {
		const origin = originOrNull(details.url);
		if (authInfo.isProxy || !origin || !(isServer(details.url) || signInOrigins.has(origin))) return;
		event.preventDefault();
		void askCredentials(authInfo.host, authInfo.realm).then((credentials) => {
			if (credentials) callback(credentials.username, credentials.password);
			else callback();
		});
	});

	app.whenReady().then(() => {
		// A stored address that is no longer one is asked for again.
		if (config.server && originOf(config.server) !== config.server) delete config.server;
		headers = loadHeaders();
		offline = new OfflineLibrary({
			root: path.join(app.getPath('userData'), 'offline'),
			getBaseUrl: () => config.server ?? null,
			fetch: (url, init) => session.defaultSession.fetch(url, init),
			getHeaders: () => headers,
			onChange: (state) => broadcastOfflineState(state)
		});
		if (config.offlineAccount) offline.setAccount(config.offlineAccount);
		protocol.handle('heddohon-media', handleOfflineMedia);
		protocol.handle('heddohon-offline', handleOfflineUi);

		/*
		 * Electron has no prompt of its own: what is granted here is granted
		 * silently. `media` is two things. Asked for, it is the microphone and
		 * the camera (`getUserMedia`), which the player never uses, so it is
		 * refused: until 0.5.0 a page on the server could record from either.
		 * Checked, it is whether the page may read the names of the audio
		 * devices, which the player's list of outputs shows, so that is allowed.
		 */
		const onServer = (contents) => isSavedServer(contents?.getURL() ?? '');
		session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission) && onServer(contents)));
		session.defaultSession.setPermissionCheckHandler(
			(contents, permission) => (permission === 'media' || ALLOWED_PERMISSIONS.has(permission)) && onServer(contents)
		);

		// Only downloads the saved server's own page starts use the remembered folder.
		session.defaultSession.on('will-download', handleDownload);

		// The headers go to the server's origin and nowhere else: not to a sign-in page, and not to a site a page loads from.
		session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
			if (Object.keys(headers).length > 0 && isServer(details.url)) callback({ requestHeaders: { ...details.requestHeaders, ...headers } });
			else callback({});
		});
		// Where the server, or a sign-in page, sends the window is a sign-in page.
		session.defaultSession.webRequest.onBeforeRedirect((details) => {
			if (details.resourceType !== 'mainFrame') return;
			const from = originOrNull(details.url);
			const to = originOrNull(details.redirectURL);
			if (to && !isServer(details.redirectURL) && (isServer(details.url) || (from && signInOrigins.has(from)))) signInOrigins.add(to);
		});

		buildMenu();
		createWindow();
		setTimeout(() => void saySwitched(), SWITCH_NOTICE_DELAY_MS);
		// After the window has had time to show the server: the dialog is not the first thing seen.
		setTimeout(() => void checkForUpdate(), UPDATE_CHECK_DELAY_MS);
	});

	app.on('window-all-closed', () => app.quit());

	// The activity is cleared as the app goes, or Discord shows it until it notices.
	let leaving = false;
	app.on('before-quit', (event) => {
		if (leaving || !presence) return;
		leaving = true;
		event.preventDefault();
		void Promise.race([presence.stop(), new Promise((resolve) => setTimeout(resolve, 1000))]).finally(() => app.quit());
	});

	// A downloaded update waits for the app to go. A restart chosen in the dialog
	// has already replaced the file or started the installer, and left nothing here.
	app.on('will-quit', () => installOnQuit());
}
