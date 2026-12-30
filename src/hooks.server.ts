import { startAnalysisJob, stopAnalysisJob } from '#lib/server/analysis/job.ts';
import { startBackupSchedule, stopBackupSchedule } from '#lib/server/backup-schedule.ts';
import { isRedirect, redirect, type RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { building, version } from '$app/env';
import { resolveSession } from '#lib/server/auth.ts';
import { hasSecondFactor } from '#lib/server/twofactor.ts';
import { getSettings, defaultSettings, groundOf, shippedSettings } from '#lib/server/settings.ts';
import { colourStyle } from '#lib/server/schemes.ts';
import { ConfigError, SetupRequired, config } from '#lib/server/config.ts';
import { announceSetup, forgetPending } from '#lib/server/setup.ts';
import { FALLBACK_HTML_CSP, SECURITY_HEADER_ENTRIES } from '#lib/headers.ts';
import {
	isEnabled,
	log,
	logLevel,
	nameRequestUser,
	newRequestId,
	reason,
	redact,
	withRequest
} from '#lib/server/log.ts';
import { flushLogFile, logKeepDays } from '#lib/server/logfile.ts';
import { keepCoversFilled } from '#lib/server/coverfill.ts';
import { browsing } from '#lib/server/library.ts';
import { closeStore, store } from '#lib/server/db.ts';

/**
 * Routes reachable without a session.
 *
 * Every route under `/share` resolves the token itself, serves the one song
 * the link names and accepts no write. See `lib/server/shares.ts`.
 *
 * `/api/plugin/navidrome` is where the Navidrome plugin posts. It takes the
 * plugin's token in place of a session, and answers 404 where none is
 * configured. See `lib/server/plugin.ts`. The one route is named, not
 * `/api/plugin`, so a route added beside it is behind the gate.
 */
const PUBLIC_ROUTES = [
	'/login',
	'/healthz',
	'/share',
	'/cast',
	'/together',
	'/manifest.webmanifest',
	'/.well-known/assetlinks.json',
	'/api/plugin/navidrome',
	// A now-playing link: the token in the path in place of a session; see nowplaying.ts.
	'/now',
	'/api/now-playing',
	// A profile page's public link, its covers and its picture; see profilepage.ts.
	'/p',
	// A cover for the desktop app's Discord activity, by a sealed link; see presencecover.ts.
	'/api/presence-cover'
];

/**
 * What an account without a second factor reaches while the server requires
 * one (`HEDDOHON_REQUIRE_TWO_FACTOR`): Settings, to set one up, signing out,
 * and the settings the page saves as it is used. Exact paths: anything else,
 * a page or an API, sends it to Settings, Security or answers 403.
 */
const SETUP_FACTOR_ROUTES = new Set(['/api/two-factor', '/api/settings', '/logout']);

/**
 * The settings page is read, and of its actions only those that change no
 * more than the page itself and the account's own sessions are taken: the
 * rest make tokens and links (an MCP token, a now-playing link) that would
 * reach the library past the gate.
 */
const SETTINGS_ACTIONS_WITHOUT_FACTOR = new Set(['?/save', '?/endSession', '?/endOtherSessions']);

function reachableWithoutFactor(event: RequestEvent): boolean {
	if (event.url.pathname === '/settings') {
		return event.request.method === 'GET' || SETTINGS_ACTIONS_WITHOUT_FACTOR.has(event.url.search);
	}
	return SETUP_FACTOR_ROUTES.has(event.url.pathname);
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isPublic(pathname: string): boolean {
	return PUBLIC_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

/**
 * Applied to every response, including those that return before `resolve`
 * (the config 500, the CSRF 403, the 401). The list and its reasons are in
 * `lib/headers.ts`.
 */
function harden(headers: Headers): void {
	for (const [name, value] of SECURITY_HEADER_ENTRIES) headers.set(name, value);

	if (headers.get('content-type')?.startsWith('text/html') && !headers.has('content-security-policy')) {
		headers.set('content-security-policy', FALLBACK_HTML_CSP);
	}

	// The media routes set their own `private, max-age=...`. Anything else
	// carries one account's data, and with no caching header a shared proxy or
	// CDN may cache it heuristically and serve it to the next requester.
	if (!headers.has('cache-control')) headers.set('cache-control', 'private, no-store');

	// Without this, two accounts in one browser profile read each other's
	// cached covers and streams by URL.
	headers.set('vary', headers.has('vary') ? `${headers.get('vary')}, Cookie` : 'Cookie');
}

function sealed(body: string, status: number, contentType: string): Response {
	const response = new Response(body, {
		status,
		headers: { 'content-type': contentType, 'cache-control': 'no-store' }
	});
	harden(response.headers);
	return response;
}

/**
 * The gate's own redirects, with the hardening headers. A thrown `redirect()`
 * is answered by SvelteKit outside this handle, without them.
 */
function sealedRedirect(event: RequestEvent, location: string): Response {
	// A client-side navigation asks for `__data.json`, and SvelteKit turns a
	// thrown redirect into the JSON its router follows. A bare 303 there would
	// give the router the login page's HTML.
	if (event.isDataRequest) redirect(303, location);
	const response = new Response(null, { status: 303, headers: { location } });
	harden(response.headers);
	return response;
}

const SHELL_TOKENS =
	/data-theme="dark"|name="theme-color" content="#0b0c0f"|href="\/manifest\.webmanifest"|data-scheme="heddohon"|data-accent="artwork"|data-dots="faint"|data-art="scanlines"|data-scale="100"|data-font="manrope"|<\/head>/g;

/**
 * The shell tokens in the page's HTML, set from the account's settings in one
 * pass over the chunk rather than ten. Everything here comes from allowlisted
 * settings (`sanitizeSettings`), and the colour schemes from checked files
 * alone (`schemes.ts`).
 */
function transformShell(
	html: string,
	shown: ReturnType<typeof defaultSettings>,
	theme: string,
	defaultTheme: string
): string {
	return html.replace(SHELL_TOKENS, (token) => {
		switch (token) {
			case 'data-theme="dark"':
				return `data-theme="${theme}"`;
			case 'name="theme-color" content="#0b0c0f"':
				// The bars a phone paints around the page take the ground too:
				// the theme's, or in Terminal the colour scheme's.
				return `name="theme-color" content="${groundOf(shown)}"`;
			case 'href="/manifest.webmanifest"':
				// The manifest is fetched without a cookie, so it is asked for by
				// theme, and an installed app opens on the theme's own ground
				// whatever the scheme.
				return theme === defaultTheme
					? 'href="/manifest.webmanifest"'
					: `href="/manifest.webmanifest?theme=${theme}"`;
			case 'data-scheme="heddohon"':
				return `data-scheme="${shown.scheme}"`;
			case 'data-accent="artwork"':
				return `data-accent="${shown.accent}"`;
			case 'data-dots="faint"':
				return `data-dots="${shown.dots}"`;
			case 'data-art="scanlines"':
				return `data-art="${shown.playerArt}"`;
			case 'data-scale="100"':
				return `data-scale="${shown.uiScale}"`;
			case 'data-font="manrope"':
				return `data-font="${shown.font}"`;
			case '</head>':
				return `${colourStyle()}</head>`;
			default:
				return token;
		}
	});
}

/**
 * What is running, printed once, on the first request. The module is also
 * evaluated during the build, where there is no configuration.
 */
let announced = false;

function announce(): void {
	if (announced) return;
	announced = true;
	try {
		const cfg = config();
		keepCoversFilled();
		log.info('started', {
			build: version,
			node: process.versions.node,
			logLevel: logLevel(),
			logFiles: logKeepDays() > 0 ? `${logKeepDays()}d` : 'off',
			data: cfg.dataDir,
			covers: cfg.coverCacheBytes > 0 ? `${Math.round(cfg.coverCacheBytes / 1024 / 1024)}MB` : 'off',
			backup: cfg.backupHours > 0 ? `${cfg.backupHours}h keep ${cfg.backupKeep}` : 'off',
			sharing: cfg.sharing ? 'on' : 'off',
			remoteControl: cfg.remoteControl ? 'on' : 'off',
			listeners: cfg.listeners && cfg.remoteControl ? 'on' : 'off',
			navidromePlugin: cfg.navidromePluginToken === null ? 'off' : 'on',
			mcp: cfg.mcp ? 'on' : 'off',
			database: cfg.database.kind === 'postgres' ? `postgres=${cfg.database.label}` : 'sqlite',
			sessionHours: cfg.sessionMaxHours,
			cookieSecure: String(cfg.cookieSecure),
			// The upstream host is kept off the wire, not out of the operator's
			// log: a deployment pointed at the wrong music server shows here.
			upstreams: cfg.upstreams.map((up) => `${up.kind}=${new URL(up.url).host}`).join(',') || 'none'
		});
	} catch (err) {
		if (err instanceof SetupRequired) {
			// Not a fault. The line above is owed once the setup has been saved.
			announced = false;
			return;
		}
		log.error('started-misconfigured', { detail: reason(err) });
	}
}

/**
 * A deployment started without its secret or its music server prints the
 * code for its setup page as it starts, so the code is in the container's log
 * before anyone opens the page. See `lib/server/setup.ts`.
 */
export const init: ServerInit = () => {
	if (building) return;
	try {
		announceSetup();
	} catch {
		// A misconfiguration. The first request reports it.
	}
	exitOnShutdown();
	// Rests a minute at a time while sound analysis is off; see `analysis/job.ts`.
	startAnalysisJob();
	// Off unless HEDDOHON_BACKUP_HOURS is set; see `backup-schedule.ts`.
	startBackupSchedule();
};

/**
 * Ends the process once adapter-node has stopped serving. On SIGTERM it
 * closes the server, waits for open requests up to `SHUTDOWN_TIMEOUT` (3
 * seconds in the image) and emits `sveltekit:shutdown`, but does not exit:
 * the hourly cover fill, the database and anything else left in the event
 * loop kept the process alive, and `docker stop` killed it after its timeout
 * every time (exit 137). The database is closed first, so SQLite's
 * write-ahead log is checkpointed.
 */
function exitOnShutdown() {
	const marked = globalThis as { __heddohonExitOnShutdown?: boolean };
	if (marked.__heddohonExitOnShutdown) return;
	marked.__heddohonExitOnShutdown = true;
	process.once('sveltekit:shutdown' as 'exit', () => {
		void stopAnalysisJob()
			.catch((err) => log.error('analysis-stop-failed', { detail: reason(err) }))
			.then(() => stopBackupSchedule())
			.then(() => closeStore())
			.catch((err) => log.error('database-close-failed', { detail: reason(err) }))
			.then(() => flushLogFile())
			.finally(() => process.exit(0));
	});
}

/** The paths of the setup. Everything else waits for it. */
const SETUP_PAGE = '/setup';
const SETUP_API = '/api/setup';

/**
 * A request to a deployment that is not set up. The setup page, its one
 * endpoint and the health probe are served; every other page goes to the
 * setup page, and every other request is told why it was not served.
 *
 * The endpoint is not held to the origin check below. That check compares
 * `Origin` with the address this server believes it is served on, which comes
 * from `ORIGIN`, and a deployment being set up behind a proxy has not been
 * given one yet. The endpoint takes JSON alone, which no page on another
 * origin can send without a preflight this server does not answer, it reads no
 * cookie, and every call carries the code from this server's own log.
 */
async function setupRequest(event: RequestEvent, resolve: Parameters<Handle>[0]['resolve']): Promise<Response> {
	announceSetup();
	const path = event.url.pathname;
	const method = event.request.method;

	if (path === '/healthz' || (path === SETUP_PAGE && (method === 'GET' || method === 'HEAD'))) {
		const shipped = shippedSettings();
		const response = await resolve(event, {
			// The shipped theme, the one a deployment starts in: there is no
			// account, and no configuration to ask for another default.
			transformPageChunk: ({ html }) =>
				transformShell(html, shipped, shipped.theme, shipped.theme)
					// The manifest is made from the configuration, which is what is
					// missing. The setup page is not one to install.
					.replace('<link rel="manifest" href="/manifest.webmanifest" />', '')
		});
		harden(response.headers);
		return response;
	}

	if (path === SETUP_API && method === 'POST') {
		if (!event.request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
			return sealed(JSON.stringify({ error: 'json_required' }), 415, 'application/json');
		}
		const response = await resolve(event);
		harden(response.headers);
		return response;
	}

	const wantsPage =
		(method === 'GET' || method === 'HEAD') &&
		!path.startsWith('/api/') &&
		!event.request.headers.get('accept')?.includes('application/json');
	if (wantsPage) return sealedRedirect(event, SETUP_PAGE);
	const response = sealed(JSON.stringify({ error: 'setup_required' }), 503, 'application/json');
	waiting.add(response);
	return response;
}

/** The MCP endpoint; see `routes/api/mcp`. */
const MCP_PATH = '/api/mcp';

/**
 * A request to the MCP endpoint, from an AI assistant's client.
 *
 * Served ahead of the origin check and the session gate. A client is not a
 * browser and sends no `Origin`, and its authority is the token in its
 * `Authorization` header (`lib/server/mcp.ts`), which the route checks before
 * anything else. No cookie is read for it: `locals` holds no session. A page
 * on another origin cannot send that header, or the JSON the route requires,
 * without a preflight this server does not answer, so a signed-in visitor's
 * browser cannot be made to call it.
 *
 * An `Origin` that is sent is checked as for any write, which is what the
 * protocol asks of a server against DNS rebinding. Matched on the path as
 * sent, with no prefix: `/api/%6Dcp` reaches the route through the checks
 * below like any other request, and the route then reads the token alone.
 */
async function mcpRequest(event: RequestEvent, resolve: Parameters<Handle>[0]['resolve']): Promise<Response> {
	if (!config().mcp) return sealed(JSON.stringify({ error: 'not_found' }), 404, 'application/json');
	const origin = event.request.headers.get('origin');
	if (origin !== null && origin !== event.url.origin) {
		log.warn('cross-origin-blocked', {
			method: event.request.method,
			path: MCP_PATH,
			origin,
			expected: event.url.origin
		});
		return sealed(JSON.stringify({ error: 'cross_origin_forbidden' }), 403, 'application/json');
	}
	event.locals.session = null;
	event.locals.settings = null;
	const response = await resolve(event);
	harden(response.headers);
	return response;
}

/**
 * The threshold for a `request-slow` line at the default level, measured to
 * the response object and not to the last byte, so a four-minute stream is not
 * slow. `HEDDOHON_LOG_SLOW_MS=0` switches it off.
 */
const slowMs = (() => {
	const raw = Number(process.env.HEDDOHON_LOG_SLOW_MS);
	return Number.isFinite(raw) && raw >= 0 ? raw : 2000;
})();

/**
 * Responses that say the deployment is waiting for its setup. A 503, and not
 * a fault: left out of the error log, which a browser tab left open on the app
 * would otherwise fill while the setup is done.
 */
const waiting = new WeakSet<Response>();

/**
 * The per-request line is written at debug only.
 *
 * One line per request cost 7 to 11 percent of throughput: 636 to 709 requests
 * per second on cached covers, 691 to 739 on the play-state endpoint. At the
 * default level this wrapper builds no per-request context and no field
 * object.
 */
export const handle: Handle = async (input) => {
	announce();
	const { event } = input;
	const traced = isEnabled('debug');
	const timed = traced || slowMs > 0;
	const started = timed ? performance.now() : 0;

	const run = async (): Promise<Response> => {
		let status = 500;
		let failure: string | undefined;
		try {
			const response = await handleRequest(input);
			status = waiting.has(response) ? 200 : response.status;
			return response;
		} catch (err) {
			if (isRedirect(err)) status = err.status;
			else failure = reason(err);
			throw err;
		} finally {
			const ms = timed ? Math.round(performance.now() - started) : undefined;
			// A failure, a slow request, or a trace. Nothing else is built.
			if (failure || status >= 500 || traced || (ms !== undefined && ms >= slowMs && slowMs > 0)) {
				const fields = {
					method: event.request.method,
					path: redact(event.url.pathname),
					query: traced && event.url.search ? redact(event.url.search) : undefined,
					status,
					ms,
					error: failure
				};
				if (failure || status >= 500) log.error('request', fields);
				else if (ms !== undefined && slowMs > 0 && ms >= slowMs) log.warn('request-slow', fields);
				else log.debug('request', fields);
			}
		}
	};

	// The request id ties a backend adapter's lines to their request, and those
	// lines are all debug, so the async context is set up only when tracing.
	return traced ? withRequest({ id: newRequestId() }, run) : run();
};

const handleRequest: Handle = async ({ event, resolve }) => {
	// A misconfigured deployment fails here, before a login form that could
	// never work.
	try {
		config();
		// Opening the database settles the key salt (`settleKeySalt` in
		// `crypto.ts`), which every digest and seal below needs; a salt that does
		// not match the database is a ConfigError like the rest. The probe asks
		// the database itself, and reports it down as down rather than as a 500.
		if (event.url.pathname !== '/healthz') await store();
	} catch (err) {
		// Fail closed on anything that is not a ConfigError.
		if (!(err instanceof ConfigError)) throw err;

		// Not set up yet, with nothing else wrong: the setup page.
		if (err instanceof SetupRequired) return setupRequest(event, resolve);

		if (event.url.pathname === '/healthz') {
			// The probe must work on a broken deployment: it reports
			// `misconfigured` and fails the container's HEALTHCHECK. The CSRF
			// check and session resolution below call config() themselves and
			// would rethrow past the route's handler, so the probe would answer a
			// generic 500 with a stack trace every interval. It goes straight to
			// the route, hardened like every other response.
			const response = await resolve(event);
			harden(response.headers);
			return response;
		}

		// The detail stays in the log: it names the variable and its value, which
		// is usually the internal music-server address.
		log.error('config-invalid', { detail: err.message, path: redact(event.url.pathname) });
		return sealed(
			'Heddohon is not configured correctly. See the server log for which ' +
				'environment variable is at fault, and the README for the full list.',
			500,
			'text/plain; charset=utf-8'
		);
	}

	/*
	 * The one call that comes after the setup, from the page that finished it:
	 * taking the secret out of the saved file (`forget` in `/api/setup`).
	 * Served for the half hour its token is good and as the setup's endpoint
	 * is served: JSON alone, with the token as its authority, and ahead of the
	 * check of `Origin`, which a deployment given a wrong `ORIGIN` fails for
	 * every write. At any other time the path is behind the session gate.
	 */
	if (event.url.pathname === SETUP_API && event.request.method === 'POST' && forgetPending()) {
		if (!event.request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
			return sealed(JSON.stringify({ error: 'json_required' }), 415, 'application/json');
		}
		const response = await resolve(event);
		harden(response.headers);
		return response;
	}

	if (event.url.pathname === MCP_PATH) return mcpRequest(event, resolve);

	/*
	 * Cross-origin write protection.
	 *
	 * SvelteKit's CSRF check covers only the content types an HTML form can
	 * post, and every state-changing call here is JSON.
	 *
	 * Every mutating request is checked, with no path condition. A check on
	 * `event.url.pathname.startsWith('/api/')` was bypassed: SvelteKit matches
	 * routes on the percent-decoded path while `event.url` keeps the raw one,
	 * so `POST /%61pi/settings` with `Origin: https://evil.example` returned 200
	 * and the write landed.
	 *
	 * A missing Origin is rejected too. Browsers send it on every non-GET/HEAD
	 * request.
	 */
	if (MUTATING_METHODS.has(event.request.method)) {
		const origin = event.request.headers.get('origin');
		if (origin !== event.url.origin) {
			// Either a deployment whose ORIGIN does not match the address it is
			// served on (the same origin every time), or a cross-origin write
			// attempt.
			log.warn('cross-origin-blocked', {
				method: event.request.method,
				path: redact(event.url.pathname),
				origin: origin ?? null,
				expected: event.url.origin
			});
			return sealed(
				JSON.stringify({ error: 'cross_origin_forbidden' }),
				403,
				'application/json'
			);
		}
	}

	// Every id in a path, before anything is looked up with it. SECURITY.md
	// holds ids under 256 characters, and only the download route checked.
	if (Object.values(event.params).some((value) => value !== undefined && value.length >= 256)) {
		return sealed('Not found', 404, 'text/plain; charset=utf-8');
	}

	const session = await resolveSession(event);
	event.locals.session = session;
	event.locals.settings = session ? await getSettings(session.account.id) : null;
	// The libraries the account browses (issue #365), on the credential every call of this request makes.
	if (session) event.locals.session = browsing(session, event.locals.settings?.libraries);
	if (session) nameRequestUser(session.account.username);

	if (!session && !isPublic(event.url.pathname)) {
		// API and media endpoints get a 401. A redirect would give an <audio>
		// element or a fetch() the login page's HTML with a 200.
		const isApi =
			event.url.pathname.startsWith('/api/') ||
			event.request.headers.get('accept')?.includes('application/json');
		if (isApi) {
			log.debug('unauthenticated', { path: redact(event.url.pathname), as: 'api' });
			return sealed(JSON.stringify({ error: 'not_authenticated' }), 401, 'application/json');
		}
		log.debug('unauthenticated', { path: redact(event.url.pathname), as: 'page' });
		const next = event.url.pathname + event.url.search;
		return sealedRedirect(event, `/login?next=${encodeURIComponent(next)}`);
	}

	if (session && event.url.pathname === '/login') {
		return sealedRedirect(event, '/');
	}

	if (session && config().requireTwoFactor && !reachableWithoutFactor(event) && !(await hasSecondFactor(session.account.id))) {
		if (event.url.pathname.startsWith('/api/') || event.request.headers.get('accept')?.includes('application/json')) {
			return sealed(JSON.stringify({ error: 'second_factor_required' }), 403, 'application/json');
		}
		return sealedRedirect(event, '/settings?tab=security');
	}

	// Without an account (sign-in, a shared link) the page is drawn from the
	// deployment's defaults.
	const shown = event.locals.settings ?? defaultSettings();
	const theme = shown.theme;
	const response = await resolve(event, {
		// The theme is known on the server, so the first byte of HTML carries the
		// right palette.
		transformPageChunk: ({ html }) => transformShell(html, shown, theme, config().defaultTheme)
	});

	harden(response.headers);
	// A cast address is fetched cross-origin by a receiver (a Chromecast's
	// receiver app) without a cookie; see `cast.ts`. The token in the path is
	// the authority. Matched by route, not by a path prefix.
	if (event.route.id === '/cast/[token]' && response.ok) {
		response.headers.set('cross-origin-resource-policy', 'cross-origin');
		response.headers.set('access-control-allow-origin', '*');
		response.headers.set('access-control-expose-headers', 'content-length, content-range, accept-ranges');
	}
	return response;
};

export const handleError: HandleServerError = ({ kind, error, event }) => {
	// An `error(...)` of the app's own keeps its status and message: each was
	// written for the person reading it. SvelteKit 2 never passed these here,
	// and the message below would replace every one of them.
	if (kind === 'app') return;
	const status = kind === 'unknown' ? 500 : error.status;
	// The stack behind a 5xx. A 400 for a malformed escape or a 405 for a POST
	// to a page is the client's doing, and `/share` gives those to anyone, so
	// at error level an anonymous visitor could write stack traces into the log
	// at will.
	if (status >= 500) {
		log.error('unhandled', { path: redact(event.url.pathname), detail: reason(error) });
		console.error(redact(error instanceof Error ? (error.stack ?? error.message) : String(error)));
	} else if (status !== 404) {
		log.debug('rejected', { path: redact(event.url.pathname), status, detail: reason(error) });
	}
	return {
		message:
			status === 404
				? 'That page does not exist.'
				: 'Something went wrong talking to the music server.',
		// Development only. In production it reached the error page verbatim: a
		// SQLite error names the data path, a fetch failure names the upstream.
		detail: !import.meta.env.PROD && error instanceof Error ? error.message : undefined
	};
};
