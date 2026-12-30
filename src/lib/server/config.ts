/**
 * Administrator-supplied configuration.
 *
 * Every value comes from the process environment, or from what the first-run
 * setup saved (`setup.json` in the data directory; see `setup.ts`) for the
 * few values it may hold. The environment wins. No request can influence a
 * value once the deployment is set up: the operator decides which upstream
 * servers exist, and a user supplies only a username and a password.
 */
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishOrigins } from './origin';
import { building } from '$app/env';

export type BackendKind = 'subsonic' | 'jellyfin';

export interface UpstreamConfig {
	kind: BackendKind;
	/** Normalised base URL, no trailing slash. */
	url: string;
	/** Human readable name shown on the login screen. */
	label: string;
}

export interface OidcConfig {
	/**
	 * The issuer as given, a trailing slash kept: Authentik's ends in one and
	 * Keycloak's does not, and the `iss` of a token is compared with it.
	 */
	issuer: string;
	clientId: string;
	/** Null for a public client, which proves itself with PKCE alone. */
	clientSecret: string | null;
	/** The provider's name on the sign-in button. */
	label: string;
}

/**
 * Where accounts, sessions, settings and links are kept. SQLite in the data
 * directory unless `HEDDOHON_DATABASE_URL` names a PostgreSQL server.
 */
type DatabaseConfig =
	| { kind: 'sqlite' }
	| {
			kind: 'postgres';
			/** The URL as given, credentials included if it carried any. Never logged. */
			connectionString: string;
			user: string | undefined;
			password: string | undefined;
			/** An `sslmode` to set on the URL, or undefined to leave the URL's own. */
			sslmode: 'disable' | 'no-verify' | 'verify-full' | undefined;
			/** Copy the SQLite database across on first start, if there is one. */
			importSqlite: boolean;
			/** `host:port/database`, for the log. */
			label: string;
	  };

export interface AppConfig {
	secret: string;
	dataDir: string;
	sessionMaxHours: number;
	cookieSecure: boolean | 'auto';
	upstreamTimeoutMs: number;
	/** Disk budget for the cover cache, in bytes. Zero switches it off. */
	coverCacheBytes: number;
	/** Hours between scheduled backups in `HEDDOHON_BACKUP_HOURS`; zero is off. */
	backupHours: number;
	/** How many scheduled backups are kept by `HEDDOHON_BACKUP_KEEP`. */
	backupKeep: number;
	upstreams: UpstreamConfig[];
	/**
	 * The addresses this deployment is opened at, as saved by the setup or an
	 * administrator: `http://192.168.1.10:3000`, `https://music.example.com`.
	 * A request that arrives on one of them is served as from that address;
	 * see `origin.ts`. Empty where the environment sets `ORIGIN`, and where
	 * none was saved.
	 */
	origins: string[];
	appName: string;
	registrationHint: string | null;
	/** Whether accounts may make song links, and whether links open. */
	sharing: boolean;
	/** Whether the original file can be downloaded from the player. */
	downloads: boolean;
	/** What a full volume slider plays at, from 0.01 to 1 (`HEDDOHON_VOLUME_LIMIT`, in percent). */
	volumeLimit: number;
	/** Whether a browser can control playback on the account's other browsers; see `remote.ts`. */
	remoteControl: boolean;
	/**
	 * Whether a visitor without an account on the host's music server can join
	 * a listen-together party under a name and, while the host lets the party
	 * add, look through the host's library (`together-guests.ts`). Off, such a
	 * visitor listens only.
	 */
	togetherGuests: boolean;
	/** Whether accounts may show each other what they play; see `listening.ts`. Each account is off until it turns it on. */
	listeners: boolean;
	/** LRCLIB base URL for lyrics the music server lacks, or null when off. */
	lrclibUrl: string | null;
	/** Base URL of the AutoEq results for headphone corrections, or null when off; see `autoeq.ts`. */
	autoeqUrl: string | null;
	/** MusicBrainz base URL for the "New releases" shelf, or null when off; see `newreleases.ts`. */
	musicbrainzUrl: string | null;
	/** Discord's address, for posting plays to a channel's webhook, or null when off; see `integrations.ts`. */
	discordUrl: string | null;
	/**
	 * Whether the desktop app's Discord activity shows a cover from this server,
	 * by a signed link Discord fetches without a sign-in (`presencecover.ts`).
	 * Off, it is Cover Art Archive's, by the album's MusicBrainz release.
	 */
	discordCovers: boolean;
	/** The ListenBrainz API, for scrobbles this server sends itself, or null when off; see `integrations.ts`. */
	listenbrainzUrl: string | null;
	/** Whether the library can be browsed by its folders on disk: the Folders page and playing a folder. */
	folders: boolean;
	/**
	 * The theme an account starts in, and the one pages without an account
	 * (sign-in, a shared link) are drawn in. A value of `data-theme`.
	 */
	defaultTheme: 'terminal' | 'dark' | 'light' | 'glitch';
	/** Whether the music server's internet radio stations are offered and played through this server; see `radio.ts`. */
	radio: boolean;
	/** Whether a station may be on a private address. Off unless asked for. */
	radioPrivate: boolean;
	/**
	 * What the Heddohon plugin for Navidrome proves itself with, or null when
	 * its endpoint is off; see `plugin.ts`.
	 */
	navidromePluginToken: string | null;
	/**
	 * Whether accounts may make tokens for the MCP endpoint, through which an AI
	 * assistant browses the library and changes playlists; see `mcp.ts`.
	 */
	mcp: boolean;
	/**
	 * Whether the server may measure how songs sound (loudness, tempo, key and
	 * a vector for "sounds like"), reading the library as an analysis account
	 * an administrator gives it; see `analysis/README.md`. Off, nothing of it
	 * runs and its card in Settings is not shown; a saved analysis account
	 * stays sealed and unused.
	 */
	analysis: boolean;
	/**
	 * Whether a listener may play a song as karaoke, its vocals turned down,
	 * made on this server from the song (`karaoke/karaoke.ts`). Off, the route
	 * answers 404 and the player does not offer it.
	 */
	karaoke: boolean;
	/**
	 * Whether every account must have a second factor (a TOTP app or a
	 * passkey) to use the app; see `twofactor.ts`. An account without one is
	 * held to setting it up.
	 */
	requireTwoFactor: boolean;
	/**
	 * The OpenID Connect provider an account may link and then sign in
	 * through, or null when none is configured; see `oidc.ts`.
	 */
	oidc: OidcConfig | null;
	/** Whether profile pages, People and their public links are on; see `profilepage.ts`. On unless switched off. */
	profiles: boolean;
	/**
	 * SHA-256 fingerprints of the certificates an Android app this server
	 * vouches for is signed with; see `routes/.well-known/assetlinks.json`.
	 */
	androidFingerprints: string[];
	database: DatabaseConfig;
}

export class ConfigError extends Error {}

/**
 * The deployment has not been told its secret or its music server, and
 * nothing else is wrong with it. The request gate answers with the setup
 * page (`hooks.server.ts`), where every other ConfigError is a 500.
 */
export class SetupRequired extends ConfigError {
	constructor(readonly missing: { secret: boolean; upstream: boolean }) {
		super(
			'Heddohon is not set up: ' +
				[missing.secret ? 'HEDDOHON_SECRET' : null, missing.upstream ? 'a music server' : null]
					.filter(Boolean)
					.join(' and ') +
				' is missing. The setup page takes them, or set them in the environment.'
		);
	}
}

/**
 * What the setup may save, by the variable each stands in for. A short list:
 * the two values a deployment cannot start without, the choices a first run
 * is asked about (the database among them: SQLite in the data directory, or
 * a PostgreSQL server the setup has connected to), and what an administrator
 * can change afterwards under Settings: the addresses the deployment is opened
 * at (`ORIGIN`), the size of the cover cache, the scheduled database backup
 * interval and count, and the switch of each optional feature (`FEATURES` in
 * `features.ts`) and whether a second factor is required
 * (`HEDDOHON_REQUIRE_TWO_FACTOR`). The third-party addresses those
 * features fetch from, what lets the server fetch from this network
 * (`HEDDOHON_RADIO_PRIVATE`) and the plugin's token stay with the
 * environment, where only the operator's own hands reach.
 */
export const SETUP_NAMES = [
	'HEDDOHON_SECRET',
	'HEDDOHON_SUBSONIC_URL',
	'HEDDOHON_SUBSONIC_LABEL',
	'HEDDOHON_JELLYFIN_URL',
	'HEDDOHON_JELLYFIN_LABEL',
	'HEDDOHON_DEFAULT_THEME',
	'HEDDOHON_SHARING',
	'HEDDOHON_DOWNLOADS',
	'HEDDOHON_LYRICS_LRCLIB',
	'HEDDOHON_NEW_RELEASES',
	'HEDDOHON_AUTOEQ',
	'HEDDOHON_DISCORD',
	'HEDDOHON_DISCORD_COVERS',
	'HEDDOHON_LISTENBRAINZ',
	'HEDDOHON_MCP',
	'HEDDOHON_ANALYSIS',
	'HEDDOHON_KARAOKE',
	'HEDDOHON_REQUIRE_TWO_FACTOR',
	'HEDDOHON_PROFILES',
	'HEDDOHON_TOGETHER_GUESTS',
	'HEDDOHON_COVER_CACHE_MB',
	'HEDDOHON_BACKUP_HOURS',
	'HEDDOHON_BACKUP_KEEP',
	'HEDDOHON_DATABASE_URL',
	'HEDDOHON_DATABASE_USER',
	'HEDDOHON_DATABASE_PASSWORD',
	'HEDDOHON_DATABASE_SSL',
	'ORIGIN'
] as const;
export type SetupName = (typeof SETUP_NAMES)[number];

const SETUP_FILE = 'setup.json';

/** The data directory as the environment names it. The saved values are found through it, so it cannot be one of them. */
function dataDirName(): string {
	return process.env.HEDDOHON_DATA_DIR?.trim() || '/data';
}

let saved: Partial<Record<SetupName, string>> | null = null;

/**
 * The saved values, read once. No file is no values. A file that cannot be
 * read, or is not what the setup writes, is an error and not an empty one: an
 * empty one would offer the setup again, over a deployment that has accounts.
 */
function savedValues(): Partial<Record<SetupName, string>> {
	if (saved) return saved;
	const path = join(dataDirName(), SETUP_FILE);
	let text: string;
	try {
		text = readFileSync(path, 'utf8');
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// A data directory that is not there yet has no file either; `dataDirectory` reports on the directory.
		if (code === 'ENOENT' || code === 'ENOTDIR') return (saved = {});
		throw new ConfigError(`${path} could not be read (${code ?? 'error'}). It holds what the setup page saved.`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new ConfigError(`${path} is not valid JSON. It holds what the setup page saved; delete it to run the setup again.`);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new ConfigError(`${path} is not an object of saved values.`);
	}
	const values: Partial<Record<SetupName, string>> = {};
	for (const name of SETUP_NAMES) {
		// Own properties only, and strings only: the file is data.
		const value = Object.prototype.hasOwnProperty.call(parsed, name) ? (parsed as Record<string, unknown>)[name] : undefined;
		if (typeof value === 'string') values[name] = value;
	}
	return (saved = values);
}

/**
 * Adds to the saved values and has the configuration read again. Written
 * beside the file and renamed over it, so a crash leaves the old file or the
 * new one. Readable by this user alone: it can hold the secret.
 */
export function saveSetup(values: Partial<Record<SetupName, string>>): void {
	const path = join(dataDirectory(), SETUP_FILE);
	const next: Partial<Record<SetupName, string>> = { ...savedValues() };
	for (const name of SETUP_NAMES) {
		const value = values[name];
		if (typeof value !== 'string') continue;
		// An empty value takes the saved one away, and the default stands again.
		if (value.trim() === '') delete next[name];
		else next[name] = value.trim();
	}
	const scratch = `${path}.${process.pid}.tmp`;
	writeFileSync(scratch, JSON.stringify(next, null, '\t') + '\n', { mode: 0o600 });
	// The mode above is masked by the umask, and does nothing to a file that
	// was already there.
	chmodSync(scratch, 0o600);
	renameSync(scratch, path);
	resetConfig();
}

/**
 * The secret, where it was taken out of the saved file while this process
 * runs (`forgetSavedSecret`). It is nowhere but here then, until the operator
 * has set it in the environment and restarted.
 */
let heldSecret: string | null = null;

/**
 * Takes the secret out of `setup.json`, for an operator who has copied it to
 * set in the environment. This process goes on with it in memory, so nobody is
 * signed out; the next start reads it from the environment. Started again
 * without it there, the deployment asks for its setup once more and makes a
 * new one, and the credentials sealed under the old one cannot be read.
 * False where the file holds none.
 */
export function forgetSavedSecret(): boolean {
	const kept = savedValues().HEDDOHON_SECRET;
	if (!kept) return false;
	if (!fromEnvironment('HEDDOHON_SECRET')) heldSecret = kept;
	saveSetup({ HEDDOHON_SECRET: '' });
	return true;
}

/** Has the next `config()` read the environment and the saved values again. */
export function resetConfig(): void {
	cached = null;
	saved = null;
}

/**
 * The SHA-256 of the certificate the released Android app is signed with, as
 * `keytool` and `apksigner` print it. The key is in the repository's secrets.
 */
const ANDROID_RELEASE_KEY =
	'3C:D0:5B:A1:45:77:D7:1F:68:4E:61:51:AF:7C:0F:3F:BE:10:15:A8:BB:52:B2:28:FA:54:B4:11:AC:14:DE:52';

/** A fingerprint as 32 pairs of hex digits with colons between, upper case. */
const FINGERPRINT = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/;

/**
 * The released app's key and those in `HEDDOHON_ANDROID_FINGERPRINTS`, a
 * comma-separated list for an app signed by someone else. An entry that is not
 * a fingerprint is an error: the app would open with an address bar and
 * nothing would say why.
 */
function androidFingerprints(): string[] {
	const extra = (env('HEDDOHON_ANDROID_FINGERPRINTS') ?? '')
		.split(',')
		.map((entry) => entry.trim().toUpperCase())
		.filter(Boolean);
	for (const entry of extra) {
		if (!FINGERPRINT.test(entry)) {
			throw new ConfigError(
				`HEDDOHON_ANDROID_FINGERPRINTS holds ${JSON.stringify(entry)}, which is not a SHA-256 fingerprint (32 pairs of hex digits, colons between)`
			);
		}
	}
	return [...new Set([ANDROID_RELEASE_KEY, ...extra])];
}

/** A variable as the environment has it, or as the setup saved it where the environment has none. */
function env(name: string): string | undefined {
	const given = process.env[name]?.trim();
	if (given) return given;
	if ((SETUP_NAMES as readonly string[]).includes(name)) {
		const kept = savedValues()[name as SetupName]?.trim();
		if (kept) return kept;
	}
	if (name === 'HEDDOHON_SECRET' && heldSecret) return heldSecret;
	return undefined;
}

function normaliseUrl(name: string, raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new ConfigError(`${name} is not a valid URL: ${JSON.stringify(raw)}`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new ConfigError(`${name} must be http:// or https://, got ${parsed.protocol}`);
	}
	if (parsed.search || parsed.hash) {
		throw new ConfigError(`${name} must not contain a query string or fragment`);
	}
	// Keeps a sub-path (Navidrome behind /music) and drops the trailing slash,
	// so callers join with `${base}/rest/...`.
	const path = parsed.pathname.replace(/\/+$/, '');
	return `${parsed.origin}${path}`;
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
	const raw = env(name);
	if (raw === undefined) return fallback;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value)) {
		throw new ConfigError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
	}
	return Math.min(max, Math.max(min, value));
}

function boolEnv(name: string, fallback: boolean | 'auto'): boolean | 'auto' {
	const raw = env(name)?.toLowerCase();
	if (raw === undefined) return fallback;
	if (raw === 'auto') return 'auto';
	if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
	if (['0', 'false', 'no', 'off'].includes(raw)) return false;
	throw new ConfigError(`${name} must be true, false or auto`);
}

/** A plain on or off, for a setting where `boolEnv`'s `auto` means nothing. */
function flagEnv(name: string, fallback: boolean): boolean {
	const raw = env(name)?.toLowerCase();
	if (raw === undefined) return fallback;
	if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
	if (['0', 'false', 'no', 'off'].includes(raw)) return false;
	throw new ConfigError(`${name} must be true or false`);
}

/**
 * `HEDDOHON_DEFAULT_THEME`, by the names Settings shows. The stored values
 * are older than those names: Liquid is `dark` and Paper is `light`.
 */
const THEMES_BY_NAME = { terminal: 'terminal', liquid: 'dark', paper: 'light', glitch: 'glitch' } as const;

function themeEnv(name: string): AppConfig['defaultTheme'] {
	const raw = env(name)?.toLowerCase();
	if (raw === undefined) return 'terminal';
	if (Object.prototype.hasOwnProperty.call(THEMES_BY_NAME, raw)) {
		return THEMES_BY_NAME[raw as keyof typeof THEMES_BY_NAME];
	}
	throw new ConfigError(`${name} must be terminal, liquid, paper or glitch`);
}

/**
 * `HEDDOHON_NAVIDROME_PLUGIN_TOKEN`, which turns on the endpoint the Navidrome
 * plugin posts plays to (`plugin.ts`). Whoever holds it can add plays to the
 * history of any Navidrome account here, so it is held to the length asked of
 * `HEDDOHON_SECRET`. It is typed into Navidrome's settings, and so may not be
 * that secret, which opens every stored credential.
 */
function navidromePluginToken(secret: string): string | null {
	const token = env('HEDDOHON_NAVIDROME_PLUGIN_TOKEN');
	if (token === undefined) return null;
	if (token.length < 32) {
		throw new ConfigError(
			`HEDDOHON_NAVIDROME_PLUGIN_TOKEN must be at least 32 characters (got ${token.length}). ` +
				'Generate one with: openssl rand -hex 32'
		);
	}
	if (token === secret) {
		throw new ConfigError('HEDDOHON_NAVIDROME_PLUGIN_TOKEN must not be the value of HEDDOHON_SECRET');
	}
	return token;
}

/**
 * The session lifetime where `HEDDOHON_SESSION_HOURS` is not set: 30 days. The
 * upper bound, 100 years, keeps the expiry inside what a date holds.
 */
const DEFAULT_SESSION_HOURS = 30 * 24;
const MAX_SESSION_HOURS = 100 * 365 * 24;

/** The bounds of the scheduled backup interval (hours) and copies kept, for the environment and Settings. */
export const MAX_BACKUP_HOURS = 8760;
export const MAX_BACKUP_KEEP = 1000;

/** Who this process runs as, for an error message. `getuid` is absent on Windows. */
function identity(): string {
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	return uid === undefined || gid === undefined ? 'this container' : `uid ${uid}:${gid}`;
}

/**
 * The data directory, created and proven writable before anything uses it.
 *
 * Unchecked, an unwritable directory surfaced as `SQLITE_CANTOPEN` from the
 * first sign-in POST (the rate limiter is the first thing to touch the
 * database), a 500 that does not name the mount.
 *
 * `mkdirSync` alone does not catch it. Docker creates a missing bind-mount
 * source owned by root, the image runs unprivileged (99:100 on Unraid), so the
 * directory exists, `recursive: true` succeeds and the first write is denied.
 *
 * As a ConfigError it takes the path of every other misconfiguration:
 * hooks.server.ts serves a plain 500 and logs `config-invalid`, and `/healthz`
 * reports `misconfigured`, which fails the container's HEALTHCHECK.
 */
function dataDirectory(): string {
	const dir = dataDirName();

	try {
		mkdirSync(dir, { recursive: true });
	} catch (err) {
		throw new ConfigError(
			`HEDDOHON_DATA_DIR ${dir} does not exist and could not be created ` +
				`(${err instanceof Error ? err.message : String(err)}). ` +
				`Heddohon runs as ${identity()}.`
		);
	}

	// W_OK to create the database, X_OK to reach anything inside. A directory
	// can grant one without the other.
	try {
		accessSync(dir, constants.W_OK | constants.X_OK);
	} catch {
		throw new ConfigError(
			`HEDDOHON_DATA_DIR ${dir} is not writable by ${identity()}. ` +
				'It holds the database and the cover cache, so nothing works without it. ' +
				'The image gives the directory to the user it runs as when the container starts, ' +
				'unless the container is started as a user (`--user`, `user:` in a compose file, ' +
				'`--user 99:100` under Extra Parameters on Unraid). Remove that and set PUID and PGID ' +
				'to choose the user, or give that user the host directory mounted there, for example ' +
				'`chown -R 99:100 /mnt/user/appdata/heddohon` on Unraid.'
		);
	}

	return dir;
}

/** Whether the environment itself gives a variable, which a saved value then does not replace. */
export function fromEnvironment(name: string): boolean {
	return Boolean(process.env[name]?.trim());
}

/**
 * Addresses as origins: one or several, apart by spaces, commas or lines,
 * each `http://` or `https://` with a host and at most a port. A ConfigError
 * says which one is not.
 */
export function parseOrigins(raw: string): string[] {
	const found: string[] = [];
	for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
		let url: URL;
		try {
			url = new URL(part);
		} catch {
			throw new ConfigError(`${JSON.stringify(part)} is not an address`);
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			throw new ConfigError(`${JSON.stringify(part)} must start with http:// or https://`);
		}
		if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
			throw new ConfigError(`${JSON.stringify(part)} must be an address alone, with nothing after the host and port`);
		}
		if (!found.includes(url.origin)) found.push(url.origin);
	}
	if (found.length > 8) throw new ConfigError('At most 8 addresses');
	return found;
}

/**
 * The addresses saved for this deployment, where the environment sets no
 * `ORIGIN`. With one address in `ORIGIN` every request is served on it, and a
 * saved list is not read. Several, apart by commas or spaces and each starting
 * `http://` or `https://`, are the list in place of the saved one (issue
 * #356). See `origin.ts`.
 */
function savedOrigins(): string[] {
	const given = process.env.ORIGIN?.trim() ?? '';
	const parts = given.split(/[\s,]+/).filter(Boolean);
	// As `saved-origin.js` reads it (`vite.config.ts`): anything else is one address.
	if (parts.length > 1 && parts.every((part) => /^https?:\/\//i.test(part))) {
		try {
			return parseOrigins(given);
		} catch (err) {
			throw new ConfigError(`ORIGIN: ${err instanceof Error ? err.message : 'not valid'}`);
		}
	}
	if (given) return [];
	const kept = savedValues().ORIGIN;
	if (!kept) return [];
	try {
		return parseOrigins(kept);
	} catch (err) {
		throw new ConfigError(`ORIGIN in ${join(dataDirName(), SETUP_FILE)}: ${err instanceof Error ? err.message : 'not valid'}`);
	}
}

/**
 * `HEDDOHON_SETUP`, on unless set to false. Off, a deployment missing its
 * secret or its music server answers 500 as every other misconfiguration
 * does, and there is no setup page to find.
 */
export function setupOffered(): boolean {
	return flagEnv('HEDDOHON_SETUP', true);
}

/**
 * A music server's address as the configuration keeps it, or a ConfigError
 * that says what is wrong with it. For the setup page, which checks an
 * address by the rules the environment's are held to.
 */
export function upstreamAddress(raw: string): string {
	return normaliseUrl('The address', raw);
}

function build(): AppConfig {
	// First: the saved values are in it, and an unwritable one is a fault the
	// setup page could not get past.
	const dataDir = dataDirectory();
	const secret = env('HEDDOHON_SECRET');
	const anyUpstream = Boolean(
		env('HEDDOHON_SUBSONIC_URL') ?? env('HEDDOHON_NAVIDROME_URL') ?? env('HEDDOHON_JELLYFIN_URL')
	);
	if ((!secret || !anyUpstream) && setupOffered()) {
		throw new SetupRequired({ secret: !secret, upstream: !anyUpstream });
	}
	if (!secret) {
		throw new ConfigError(
			'HEDDOHON_SECRET is required. Generate one with: openssl rand -base64 48'
		);
	}
	if (secret.length < 32) {
		throw new ConfigError(
			`HEDDOHON_SECRET must be at least 32 characters (got ${secret.length}). ` +
				'It is the key that protects stored upstream credentials.'
		);
	}

	const upstreams: UpstreamConfig[] = [];

	const subsonicUrl = env('HEDDOHON_SUBSONIC_URL') ?? env('HEDDOHON_NAVIDROME_URL');
	if (subsonicUrl) {
		upstreams.push({
			kind: 'subsonic',
			url: normaliseUrl('HEDDOHON_SUBSONIC_URL', subsonicUrl),
			label: env('HEDDOHON_SUBSONIC_LABEL') ?? 'Navidrome'
		});
	}

	const jellyfinUrl = env('HEDDOHON_JELLYFIN_URL');
	if (jellyfinUrl) {
		upstreams.push({
			kind: 'jellyfin',
			url: normaliseUrl('HEDDOHON_JELLYFIN_URL', jellyfinUrl),
			label: env('HEDDOHON_JELLYFIN_LABEL') ?? 'Jellyfin'
		});
	}

	if (upstreams.length === 0) {
		throw new ConfigError(
			'No music server configured. Set HEDDOHON_SUBSONIC_URL (Navidrome/Subsonic) ' +
				'and/or HEDDOHON_JELLYFIN_URL.'
		);
	}

	return {
		secret,
		dataDir,
		sessionMaxHours: intEnv('HEDDOHON_SESSION_HOURS', DEFAULT_SESSION_HOURS, 1, MAX_SESSION_HOURS),
		cookieSecure: boolEnv('HEDDOHON_COOKIE_SECURE', 'auto'),
		upstreamTimeoutMs: intEnv('HEDDOHON_UPSTREAM_TIMEOUT_MS', 20_000, 1_000, 120_000),
		// Megabytes in, bytes out. 0 switches the cache off.
		coverCacheBytes: intEnv('HEDDOHON_COVER_CACHE_MB', 512, 0, 65_536) * 1024 * 1024,
		// Scheduled database backups under HEDDOHON_DATA_DIR/backups; off unless asked.
		backupHours: intEnv('HEDDOHON_BACKUP_HOURS', 0, 0, MAX_BACKUP_HOURS),
		backupKeep: intEnv('HEDDOHON_BACKUP_KEEP', 7, 1, MAX_BACKUP_KEEP),
		upstreams,
		origins: savedOrigins(),
		appName: env('HEDDOHON_APP_NAME') ?? 'Heddohon',
		registrationHint: env('HEDDOHON_LOGIN_HINT') ?? null,
		sharing: flagEnv('HEDDOHON_SHARING', true),
		downloads: flagEnv('HEDDOHON_DOWNLOADS', true),
		// The level a full volume slider plays at, in percent, for every player
		// this server serves: the app, listen-together guests and share links.
		volumeLimit: intEnv('HEDDOHON_VOLUME_LIMIT', 100, 1, 100) / 100,
		// The browsers are known to one process only, so a deployment of several
		// behind a load balancer turns it off.
		remoteControl: flagEnv('HEDDOHON_REMOTE_CONTROL', true),
		// Off unless asked for: a guest reads the host's library as the host's
		// account sees it, without an account of its own.
		togetherGuests: flagEnv('HEDDOHON_TOGETHER_GUESTS', false),
		// On, an account that chooses to is shown to every other account on this
		// server with what it plays. It rides on the remote control streams, so it
		// needs those too.
		listeners: flagEnv('HEDDOHON_LISTENERS', true),
		// Off unless asked for: it sends the artist, title, album and length of
		// every track whose lyrics are opened to a third party.
		lrclibUrl: flagEnv('HEDDOHON_LYRICS_LRCLIB', false)
			? normaliseUrl('HEDDOHON_LYRICS_LRCLIB_URL', env('HEDDOHON_LYRICS_LRCLIB_URL') ?? 'https://lrclib.net')
			: null,
		// Off unless asked for: the host fetched from learns this server's
		// address and the headphones chosen.
		autoeqUrl: flagEnv('HEDDOHON_AUTOEQ', false)
			? normaliseUrl(
					'HEDDOHON_AUTOEQ_URL',
					env('HEDDOHON_AUTOEQ_URL') ?? 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results'
				)
			: null,
		// Off unless asked for: an account that turns the shelf on has the names of
		// the artists it plays most sent to MusicBrainz.
		musicbrainzUrl: flagEnv('HEDDOHON_NEW_RELEASES', false)
			? normaliseUrl('HEDDOHON_MUSICBRAINZ_URL', env('HEDDOHON_MUSICBRAINZ_URL') ?? 'https://musicbrainz.org')
			: null,
		// Both off unless asked for: an account can then send the title, artist
		// and album of what it plays to a third party it chose.
		discordUrl: flagEnv('HEDDOHON_DISCORD', false)
			? normaliseUrl('HEDDOHON_DISCORD_URL', env('HEDDOHON_DISCORD_URL') ?? 'https://discord.com')
			: null,
		// Off unless asked for: Discord then fetches covers from this server's
		// address, which it learns.
		discordCovers: flagEnv('HEDDOHON_DISCORD_COVERS', false),
		listenbrainzUrl: flagEnv('HEDDOHON_LISTENBRAINZ', false)
			? normaliseUrl('HEDDOHON_LISTENBRAINZ_URL', env('HEDDOHON_LISTENBRAINZ_URL') ?? 'https://api.listenbrainz.org')
			: null,
		// Off for a library whose layout on disk is not for its listeners: the
		// page shows folder names as the music server stores them.
		folders: flagEnv('HEDDOHON_FOLDERS', true),
		defaultTheme: themeEnv('HEDDOHON_DEFAULT_THEME'),
		// The stations are the music server administrator's list, and a stream
		// is fetched only when a listener plays one. A station on a private
		// address is refused unless `radioPrivate` is set.
		radio: flagEnv('HEDDOHON_RADIO', true),
		radioPrivate: flagEnv('HEDDOHON_RADIO_PRIVATE', false),
		navidromePluginToken: navidromePluginToken(secret),
		// Off unless asked for: what an assistant reads through it reaches the
		// provider of the assistant's model, which is a third party.
		mcp: flagEnv('HEDDOHON_MCP', false),
		// Off unless asked for: it holds an account's login on the music server
		// with no request behind it, and takes about a second of one core a song.
		analysis: flagEnv('HEDDOHON_ANALYSIS', false),
		karaoke: flagEnv('HEDDOHON_KARAOKE', false),
		requireTwoFactor: flagEnv('HEDDOHON_REQUIRE_TWO_FACTOR', false),
		oidc: oidcConfig(),
		profiles: flagEnv('HEDDOHON_PROFILES', true),
		androidFingerprints: androidFingerprints(),
		database: databaseConfig()
	};
}

/**
 * `HEDDOHON_OIDC_ISSUER` and the client the provider was given for this
 * server. The secret can come from a file (a Docker secret) through
 * `HEDDOHON_OIDC_CLIENT_SECRET_FILE`, as the database password can. The
 * error messages name the variable and never the secret.
 */
function oidcConfig(): OidcConfig | null {
	const issuer = env('HEDDOHON_OIDC_ISSUER');
	if (!issuer) return null;
	let parsed: URL;
	try {
		parsed = new URL(issuer);
	} catch {
		throw new ConfigError(`HEDDOHON_OIDC_ISSUER is not a valid URL: ${JSON.stringify(issuer)}`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new ConfigError(`HEDDOHON_OIDC_ISSUER must be http:// or https://, got ${parsed.protocol}`);
	}
	if (parsed.search || parsed.hash) throw new ConfigError('HEDDOHON_OIDC_ISSUER must not contain a query string or fragment');

	const clientId = env('HEDDOHON_OIDC_CLIENT_ID');
	if (!clientId) throw new ConfigError('HEDDOHON_OIDC_CLIENT_ID is required with HEDDOHON_OIDC_ISSUER');

	let clientSecret = env('HEDDOHON_OIDC_CLIENT_SECRET') ?? null;
	const secretFile = env('HEDDOHON_OIDC_CLIENT_SECRET_FILE');
	if (secretFile) {
		try {
			clientSecret = readFileSync(secretFile, 'utf8').trim() || null;
		} catch {
			throw new ConfigError(`HEDDOHON_OIDC_CLIENT_SECRET_FILE ${secretFile} could not be read`);
		}
	}

	return { issuer, clientId, clientSecret, label: env('HEDDOHON_OIDC_LABEL') ?? 'single sign-on' };
}

/**
 * `HEDDOHON_DATABASE_URL`, with the user and password from their own variables
 * when set, so a password can stay out of the URL (or come from a Docker
 * secret through `HEDDOHON_DATABASE_PASSWORD_FILE`).
 *
 * The error messages name the variable and never its value, which can hold a
 * password.
 */
function databaseConfig(): DatabaseConfig {
	const raw = env('HEDDOHON_DATABASE_URL');
	if (!raw) return { kind: 'sqlite' };

	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError('HEDDOHON_DATABASE_URL is not a valid URL');
	}
	if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
		throw new ConfigError('HEDDOHON_DATABASE_URL must start with postgres:// (PostgreSQL is the one server supported)');
	}
	if (!url.hostname) throw new ConfigError('HEDDOHON_DATABASE_URL has no host');

	let password = env('HEDDOHON_DATABASE_PASSWORD');
	const passwordFile = env('HEDDOHON_DATABASE_PASSWORD_FILE');
	if (passwordFile) {
		try {
			password = readFileSync(passwordFile, 'utf8').trim();
		} catch {
			throw new ConfigError(`HEDDOHON_DATABASE_PASSWORD_FILE ${passwordFile} could not be read`);
		}
	}

	const sslSetting = env('HEDDOHON_DATABASE_SSL')?.toLowerCase();
	let sslmode: 'disable' | 'no-verify' | 'verify-full' | undefined;
	if (sslSetting === undefined) sslmode = undefined;
	else if (['off', 'false', 'disable'].includes(sslSetting)) sslmode = 'disable';
	// Encrypted, certificate not checked: a self-signed server on the LAN.
	else if (sslSetting === 'require') sslmode = 'no-verify';
	else if (['verify', 'verify-full'].includes(sslSetting)) sslmode = 'verify-full';
	else throw new ConfigError('HEDDOHON_DATABASE_SSL must be off, require or verify-full');

	const database = url.pathname.replace(/^\//, '') || 'postgres';
	return {
		kind: 'postgres',
		connectionString: raw,
		user: env('HEDDOHON_DATABASE_USER'),
		password,
		sslmode,
		importSqlite: flagEnv('HEDDOHON_DATABASE_IMPORT', true),
		label: `${url.hostname}:${url.port || '5432'}/${database}`
	};
}

let cached: AppConfig | null = null;

/** Throws ConfigError if the deployment is misconfigured. */
export function config(): AppConfig {
	if (building) {
		// `vite build` imports server modules to analyse them, without a
		// deployment's environment.
		return {
			secret: 'x'.repeat(32),
			dataDir: '/data',
			sessionMaxHours: DEFAULT_SESSION_HOURS,
			cookieSecure: 'auto',
			upstreamTimeoutMs: 20_000,
			coverCacheBytes: 0,
			backupHours: 0,
			backupKeep: 7,
			upstreams: [],
			origins: [],
			appName: 'Heddohon',
			registrationHint: null,
			sharing: true,
			downloads: true,
			volumeLimit: 1,
			remoteControl: true,
			togetherGuests: false,
			listeners: true,
			lrclibUrl: null,
			autoeqUrl: null,
			musicbrainzUrl: null,
			discordUrl: null,
			discordCovers: false,
			listenbrainzUrl: null,
			folders: true,
			defaultTheme: 'terminal',
			radio: true,
			radioPrivate: false,
			navidromePluginToken: null,
			mcp: false,
			analysis: false,
			karaoke: false,
			requireTwoFactor: false,
			oidc: null,
			profiles: true,
			androidFingerprints: [ANDROID_RELEASE_KEY],
			database: { kind: 'sqlite' }
		};
	}
	if (!cached) {
		cached = build();
		publishOrigins(cached.origins);
	}
	return cached;
}

export function upstreamFor(kind: BackendKind): UpstreamConfig {
	const found = config().upstreams.find((u) => u.kind === kind);
	if (!found) throw new ConfigError(`No ${kind} server is configured on this deployment.`);
	return found;
}
