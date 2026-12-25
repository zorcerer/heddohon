/**
 * Navidrome's own API, for linking an account to Last.fm and ListenBrainz,
 * for smart playlists (at the end of the file), and for looking up many songs
 * in one request when a saved queue is restored (`songsByIds`).
 *
 * The Subsonic API has no call for this. Navidrome's web interface uses
 * `/api/lastfm/link` and `/api/listenbrainz/link`, which take the JWT that
 * `POST /auth/login` issues, and this module calls the same endpoints. They
 * are not documented as stable. Checked against Navidrome's source on
 * 2026-09-25 (`adapters/lastfm/auth_router.go`,
 * `adapters/listenbrainz/auth_router.go`).
 *
 * Heddohon stores nothing more for this. A ListenBrainz token is passed to
 * Navidrome once. Last.fm's API key and secret are Navidrome's configuration:
 * the user approves access on last.fm, which returns to Heddohon (see
 * `routes/settings/lastfm/+server.ts`) and is handed on to Navidrome.
 *
 * Another Subsonic server answers `/auth/login` with something other than a
 * Navidrome token, and is reported as having neither service.
 */
import { upstreamFor } from '../config';
import { tokenDigest } from '../crypto';
import {
	UpstreamError,
	assertSafeId,
	readJson,
	upstreamFetch,
	upstreamUrl,
	type UpstreamParams
} from './http';
import type { StoredCredential } from './types';

export type ScrobblerService = 'lastfm' | 'listenbrainz';

/** One service as this account sees it. `available` is false where the server has it turned off. */
type ServiceLink = { available: false } | { available: true; linked: boolean };

export type ScrobblerLinks = Record<ScrobblerService, ServiceLink>;

/** What starting a Last.fm link returns: the two values the last.fm approval page needs. */
export interface LastfmStart {
	apiKey: string;
	/** Navidrome's signed token for this user, valid for 5 minutes. It comes back in the callback. */
	linkToken: string;
}

/**
 * How long a Navidrome session token is reused.
 *
 * Navidrome limits `POST /auth/login` to 5 requests per 20 seconds per client
 * address by default (`AuthRequestLimit`, `AuthWindowLength`), and every
 * account here reaches it from Heddohon's one address: a token per settings
 * page load would lock the deployment out after five loads. Navidrome's tokens
 * last 48 hours (`SessionTimeout`).
 */
const SESSION_TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 1000;

/**
 * Session tokens, keyed by a digest of the username and password, so a
 * password change finds no entry and signs in afresh. The promise is held, so
 * concurrent callers share one login.
 *
 * A sign-in that threw (a refusal or a limit) or that the server failed to
 * answer (5xx) is dropped at once: held, it left every later call without a
 * session for half an hour. Any other answer without a token is a server with
 * no Navidrome API (Gonic, Airsonic: 404, or a page that is not JSON), and is
 * held like a token. Dropped too, it sent a sign-in carrying the password
 * before every native call (#271).
 */
const sessions = new Map<string, { token: Promise<string | null>; until: number }>();

function subsonicCreds(cred: StoredCredential): { username: string; password: string } {
	if (cred.kind !== 'subsonic') throw new Error('Wrong credential kind for Navidrome');
	return cred;
}

function base(): string {
	return upstreamFor('subsonic').url;
}

/** A Navidrome session token, or null when the server is not Navidrome. */
function session(cred: StoredCredential, fresh = false): Promise<string | null> {
	const { username, password } = subsonicCreds(cred);
	const key = tokenDigest(`navidrome\u0000${username}\u0000${password}`);
	const held = sessions.get(key);
	if (!fresh && held && held.until > Date.now()) return held.token;

	const answer = login(username, password);
	const token = answer.then((signIn) => signIn.token);
	sessions.delete(key);
	sessions.set(key, { token, until: Date.now() + SESSION_TTL_MS });
	if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
	const drop = () => {
		if (sessions.get(key)?.token === token) sessions.delete(key);
	};
	answer.then((signIn) => {
		if (signIn.failed) drop();
	}, drop);
	return token;
}

/** A sign-in's token, null without one, and whether the server failed to answer rather than said no. */
async function login(username: string, password: string): Promise<{ token: string | null; failed: boolean }> {
	const response = await upstreamFetch(upstreamUrl(base(), '/auth/login'), {
		method: 'POST',
		headers: { 'content-type': 'application/json', accept: 'application/json' },
		body: JSON.stringify({ username, password })
	});
	if (response.status === 401) {
		throw new UpstreamError('The music server rejected these credentials', 401, 'auth');
	}
	if (response.status === 429) {
		throw new UpstreamError('The music server is limiting sign-ins; try again shortly', 429);
	}
	const failed = response.status >= 500;
	const body = (await readJson(response).catch(() => null)) as { token?: unknown } | null;
	if (!response.ok || typeof body?.token !== 'string' || body.token === '') return { token: null, failed };
	return { token: body.token, failed };
}

/**
 * One call to Navidrome's API with the session token, signing in again once if
 * a remembered token is refused. Null when the server is not Navidrome.
 */
async function nativeCall(
	cred: StoredCredential,
	path: string,
	init: { method?: string; body?: unknown; params?: UpstreamParams } = {}
): Promise<Response | null> {
	for (const fresh of [false, true]) {
		const token = await session(cred, fresh);
		if (token === null) return null;
		const response = await upstreamFetch(upstreamUrl(base(), path, init.params), {
			method: init.method ?? 'GET',
			headers: {
				accept: 'application/json',
				'x-nd-authorization': `Bearer ${token}`,
				...(init.body === undefined ? {} : { 'content-type': 'application/json' })
			},
			body: init.body === undefined ? undefined : JSON.stringify(init.body)
		});
		if (response.status !== 401 || fresh) return response;
		await response.body?.cancel().catch(() => undefined);
	}
	return null;
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
	const body = await readJson(response).catch(() => null);
	return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

/**
 * How many ids one `/api/song` request asks for. They travel in the query
 * string: the filter for 100 ids is about 2.4KB before it is encoded, and for
 * 1000 about 24KB, which is past what some reverse proxies accept in a URL.
 */
const SONGS_PER_CALL = 100;

/**
 * Songs by id, as few requests as Navidrome allows.
 *
 * Subsonic has no batch lookup, so a restored queue of 1000 tracks made 1000
 * `getSong` calls through `getSongs` in `subsonic.ts`. Navidrome's own list
 * endpoint takes a filter, and a list of ids as its value is read as `IN`:
 * `{"id": ["a", "b"]}` answers with both, where the `{"in": [...]}` form
 * answers 500 from the SQL layer. Measured on Navidrome 0.64.2, 2026-11-04;
 * the shape is unchanged in 0.66.0 (checked against its source on 2026-12-23:
 * the filter names and body limit did not change for this call).
 *
 * Null when this server is not Navidrome, when a chunk answers a status this
 * cannot read, or when the answer is not a list of songs, so the caller takes
 * the Subsonic calls instead. A sign-in Navidrome refuses or limits is thrown
 * by `login`, not turned into null: the caller decides what to do with it. An
 * id the library no longer holds is left out, as a batch on Jellyfin leaves it
 * out. The answer is in the server's own order, so the caller puts the songs
 * in its own.
 */
export async function songsByIds(
	cred: StoredCredential,
	ids: readonly string[]
): Promise<Record<string, unknown>[] | null> {
	const songs: Record<string, unknown>[] = [];
	for (let at = 0; at < ids.length; at += SONGS_PER_CALL) {
		const response = await nativeCall(cred, '/api/song', {
			params: { _filters: JSON.stringify({ id: ids.slice(at, at + SONGS_PER_CALL) }) }
		});
		if (response === null) return null;
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			return null;
		}
		const body = await readJson(response).catch(() => null);
		if (!Array.isArray(body)) return null;
		for (const entry of body) {
			if (typeof entry !== 'object' || entry === null) continue;
			const song = entry as Record<string, unknown>;
			if (typeof song.id === 'string') songs.push(song);
		}
	}
	return songs;
}

/**
 * Where each service stands for this account, or null when the server is not
 * Navidrome.
 *
 * Navidrome mounts each router only when the service is enabled, so a 404 is a
 * service turned off. Last.fm also needs an API key and secret, and reports
 * its key as empty without them. A Navidrome before 0.62.0 had no signed link
 * token and sent the user id in the callback. It is treated as not offering
 * Last.fm, since Heddohon passes back only what Navidrome signed.
 */
export async function scrobblerLinks(cred: StoredCredential): Promise<ScrobblerLinks | null> {
	const [lastfm, listenbrainz] = await Promise.all([
		nativeCall(cred, '/api/lastfm/link'),
		nativeCall(cred, '/api/listenbrainz/link')
	]);
	if (lastfm === null || listenbrainz === null) return null;

	const read = async (response: Response, needsKey: boolean): Promise<ServiceLink> => {
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			return { available: false };
		}
		const body = await jsonOf(response);
		if (needsKey && (!body.apiKey || !body.linkToken)) return { available: false };
		return { available: true, linked: body.status === true };
	};
	return { lastfm: await read(lastfm, true), listenbrainz: await read(listenbrainz, false) };
}

/**
 * Hands a ListenBrainz user token to Navidrome, which checks it with
 * ListenBrainz before storing it. False when ListenBrainz rejects the token.
 */
export async function linkListenBrainz(cred: StoredCredential, token: string): Promise<boolean> {
	const response = await nativeCall(cred, '/api/listenbrainz/link', { method: 'PUT', body: { token } });
	if (response === null) throw new UpstreamError('This music server cannot link ListenBrainz', 404, 'not_found');
	const body = await jsonOf(response);
	if (response.status === 400) return false;
	if (!response.ok) throw new UpstreamError(`Music server returned HTTP ${response.status}`, 502);
	return body.status === true;
}

export async function unlinkScrobbler(cred: StoredCredential, service: ScrobblerService): Promise<void> {
	const response = await nativeCall(cred, `/api/${service}/link`, { method: 'DELETE' });
	if (response === null || response.status === 404) {
		throw new UpstreamError('This music server cannot link that service', 404, 'not_found');
	}
	await response.body?.cancel().catch(() => undefined);
	if (!response.ok) throw new UpstreamError(`Music server returned HTTP ${response.status}`, 502);
}

/** The API key and a fresh signed link token, or null when Last.fm is off. */
export async function startLastfm(cred: StoredCredential): Promise<LastfmStart | null> {
	const response = await nativeCall(cred, '/api/lastfm/link');
	if (response === null || !response.ok) {
		await response?.body?.cancel().catch(() => undefined);
		return null;
	}
	const body = await jsonOf(response);
	if (typeof body.apiKey !== 'string' || body.apiKey === '') return null;
	if (typeof body.linkToken !== 'string' || body.linkToken === '') return null;
	return { apiKey: body.apiKey, linkToken: body.linkToken };
}

/**
 * Hands the token last.fm returned to Navidrome with Navidrome's signed link
 * token, which says whose account it is for. The endpoint takes no session.
 * False when Navidrome refuses either.
 */
export async function finishLastfm(linkToken: string, token: string): Promise<boolean> {
	const response = await upstreamFetch(
		upstreamUrl(base(), '/api/lastfm/link/callback', { uid: linkToken, token })
	);
	await response.body?.cancel().catch(() => undefined);
	return response.ok;
}

/*
 * Smart playlists, through `/api/playlist`: Navidrome's web interface keeps
 * its playlists there, each with `rules` (null on one made by hand) and
 * `path` (the file it was imported from, if any). A create or an update
 * sends `name`, `public` and `rules` alone, the fields its REST adapter lets
 * a user set; an update names only what it sends, and Navidrome leaves the
 * rest. Checked against Navidrome 0.64.2 on the test rig on 2026-10-20 (and
 * 0.66.0's source on 2026-12-23 for the native playlist calls): an
 * update of another user's answers 403, an unknown id 404, an unknown
 * operator 422, and an unknown field is stored (see `lib/smartrules.ts`).
 */

const playlistPath = (id: string) => `/api/playlist/${encodeURIComponent(assertSafeId(id))}`;

async function playlistCall(
	cred: StoredCredential,
	path: string,
	init: { method?: string; body?: unknown } = {}
): Promise<Response> {
	const response = await nativeCall(cred, path, init);
	if (response === null) throw new UpstreamError('This music server has no smart playlists', 404, 'not_found');
	if (response.ok) return response;
	await response.body?.cancel().catch(() => undefined);
	if (response.status === 403) throw new UpstreamError('The music server refused that change', 403, 'forbidden');
	if (response.status === 404) throw new UpstreamError('Playlist not found', 404, 'not_found');
	throw new UpstreamError(`Music server returned HTTP ${response.status}`, 502);
}

const hasRules = (rules: unknown) => typeof rules === 'object' && rules !== null && !Array.isArray(rules);

/**
 * The ids of the smart playlists the account can see, or null when the
 * server is not Navidrome. The listing has no filter for them: its `smart`
 * filter keeps the playlists without rules (0.64.2).
 */
export async function smartPlaylistIds(cred: StoredCredential): Promise<Set<string> | null> {
	const response = await nativeCall(cred, '/api/playlist');
	if (response === null) return null;
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new UpstreamError(`Music server returned HTTP ${response.status}`, 502);
	}
	const body = await readJson(response).catch(() => null);
	if (!Array.isArray(body)) throw new UpstreamError('The music server sent a playlist list that could not be read', 502, 'protocol');
	return new Set(
		body
			.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
			.filter((entry) => hasRules(entry.rules) && typeof entry.id === 'string')
			.map((entry) => entry.id as string)
	);
}

/** One playlist's rules, as Navidrome holds them, or null for a playlist made by hand. */
export async function smartPlaylistRules(
	cred: StoredCredential,
	id: string
): Promise<{ criteria: Record<string, unknown>; fromFile: boolean } | null> {
	const body = await jsonOf(await playlistCall(cred, playlistPath(id)));
	if (!hasRules(body.rules)) return null;
	return { criteria: body.rules as Record<string, unknown>, fromFile: typeof body.path === 'string' && body.path !== '' };
}

export async function createSmartPlaylist(
	cred: StoredCredential,
	name: string,
	criteria: Record<string, unknown>
): Promise<string> {
	const body = await jsonOf(
		await playlistCall(cred, '/api/playlist', { method: 'POST', body: { name, public: false, rules: criteria } })
	);
	if (typeof body.id !== 'string' || body.id === '') {
		throw new UpstreamError('The music server created the playlist but did not return it', 502, 'protocol');
	}
	return body.id;
}

export async function setSmartPlaylistRules(
	cred: StoredCredential,
	id: string,
	criteria: Record<string, unknown>
): Promise<void> {
	const response = await playlistCall(cred, playlistPath(id), { method: 'PUT', body: { rules: criteria } });
	await response.body?.cancel().catch(() => undefined);
}
