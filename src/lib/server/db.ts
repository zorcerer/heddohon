/**
 * Persistence: accounts, sessions, settings, play state, share links,
 * profiles and the sign-in throttle.
 *
 * SQLite in the data directory by default, or PostgreSQL with
 * `HEDDOHON_DATABASE_URL` set. The cover cache is on disk either way.
 *
 * Every caller goes through `store()`, asynchronous since PostgreSQL is. The
 * SQL is written once, with `?` placeholders, in the subset both engines read
 * the same way. Timestamps are milliseconds: BIGINT on PostgreSQL, returned as
 * numbers.
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { config } from './config';
import { settleKeySalt } from './crypto';
import { log, reason } from './log';

export interface AccountRow {
	id: string;
	backend: string;
	username: string;
	remote_user_id: string | null;
	credential: string;
	created_at: number;
	last_login_at: number;
	/** Bumped when the credential changes hands; see `rememberDevice` in auth.ts. Null reads as 0. */
	device_epoch: number | null;
}

export interface ShareRow {
	id: string;
	token_digest: string;
	account_id: string;
	backend: string;
	song_id: string;
	created_at: number;
	expires_at: number;
	kind: string | null;
	/** Tracks started through the link, and when the last one was; null on a link never played. */
	plays: number | null;
	last_played_at: number | null;
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id              TEXT PRIMARY KEY,
  backend         TEXT NOT NULL,
  username        TEXT NOT NULL,
  remote_user_id  TEXT,
  credential      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  last_login_at   INTEGER NOT NULL,
  UNIQUE (backend, username)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_digest      TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,
  last_seen_at      INTEGER NOT NULL,
  client_pseudonym  TEXT,
  -- "Firefox on Android", for the list in Settings; see device.ts.
  device            TEXT
);
CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

-- Failed sign-in counters, so restarting the container is not a way to clear
-- them. See ratelimit.ts for what the keys are and why there are two.
CREATE TABLE IF NOT EXISTS login_attempts (
  key         TEXT PRIMARY KEY,
  failures    INTEGER NOT NULL,
  window_from INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  account_id  TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  data        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS play_state (
  account_id  TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  data        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- Song links one account hands to others. Only the HMAC digest of a link's
-- token is kept, as with sessions; see shares.ts. The id is the handle the
-- owner withdraws a link by, and is never part of the link.
CREATE TABLE IF NOT EXISTS shares (
  id            TEXT PRIMARY KEY,
  token_digest  TEXT NOT NULL UNIQUE,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  backend       TEXT NOT NULL,
  -- The shared item's id: a song, or by kind an album or a playlist.
  song_id       TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  -- "song", "album" or "playlist"; null in a row from before albums and
  -- playlists could be shared, which is a song.
  kind          TEXT
);
CREATE INDEX IF NOT EXISTS shares_account_idx ON shares(account_id);
CREATE INDEX IF NOT EXISTS shares_expiry_idx ON shares(expires_at);

-- Tracks an account has played past the scrobble threshold, newest last, for
-- the history page; see history.ts for how many are kept.
CREATE TABLE IF NOT EXISTS plays (
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  song_id     TEXT NOT NULL,
  played_at   INTEGER NOT NULL,
  -- The track as it was when played, for the stats page; see history.ts.
  -- Null in a row from before these were kept.
  title       TEXT,
  artist      TEXT,
  artist_id   TEXT,
  album       TEXT,
  album_id    TEXT,
  cover_art   TEXT,
  duration    INTEGER,
  -- How this server heard of the play ("heddohon", "navidrome" or
  -- "music-server"; see PlaySource in history.ts), and for a play made
  -- here, the browser ("Firefox on Linux"). Null in a row from before these
  -- were kept.
  source      TEXT,
  device      TEXT
);
CREATE INDEX IF NOT EXISTS plays_account_idx ON plays(account_id, played_at);

-- Smart playlists Heddohon evaluates itself, for a music server that has none
-- (Jellyfin); see smartplaylists.ts. rules is the editor's model as JSON after
-- checkRules, written the song ids last written upstream, null until the first
-- evaluation. Keyed by account and playlist: a rule set written through one
-- credential is never served under another.
CREATE TABLE IF NOT EXISTS smart_playlists (
  account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  playlist_id  TEXT NOT NULL,
  rules        TEXT NOT NULL,
  written      TEXT,
  evaluated_at INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (account_id, playlist_id)
);

-- The account's daily mixes, made at its first visit of the day and kept
-- until the next; see mixes.ts. data is the mixes as JSON, songs included.
CREATE TABLE IF NOT EXISTS daily_mixes (
  account_id  TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  made_on     TEXT NOT NULL,
  made_at     INTEGER NOT NULL,
  data        TEXT NOT NULL
);

-- Tokens an AI assistant's client reaches the MCP endpoint with. Only the
-- HMAC digest of a token is kept, as with sessions; see mcp.ts. The id is the
-- handle the owner withdraws a token by.
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id            TEXT PRIMARY KEY,
  token_digest  TEXT NOT NULL UNIQUE,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  -- 1 where the token may change playlists, favourites and ratings.
  writes        INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_tokens_account_idx ON mcp_tokens(account_id);

-- An account's now-playing link, one at most: the HMAC digest of its token;
-- see nowplaying.ts.
CREATE TABLE IF NOT EXISTS now_playing_links (
  account_id    TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  token_digest  TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL
);

-- What an account has linked outside the music server: a Discord webhook, a
-- ListenBrainz token. The secret is sealed as a credential is; see
-- integrations.ts.
CREATE TABLE IF NOT EXISTS integrations (
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  secret      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (account_id, kind)
);

-- What an account shows of itself to the others signed in to this server: a
-- name, a picture and whether what it plays is shown. The handle is what the
-- others know it by, in place of the account's id; see listening.ts.
CREATE TABLE IF NOT EXISTS profiles (
  account_id  TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  handle      TEXT NOT NULL UNIQUE,
  name        TEXT,
  shown       INTEGER NOT NULL,
  -- A JPEG in base64, or null; see MAX_AVATAR_BYTES in listening.ts.
  avatar      TEXT,
  avatar_at   INTEGER,
  updated_at  INTEGER NOT NULL
);

-- A second factor at sign-in; see twofactor.ts. The TOTP secret is sealed as
-- a credential is, under a key of its own. confirmed is 0 while it is being
-- set up, until the first code from the app. last_step is the time step of
-- the last code taken, so no code is taken twice.
CREATE TABLE IF NOT EXISTS totp (
  account_id  TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  secret      TEXT NOT NULL,
  confirmed   INTEGER NOT NULL,
  last_step   INTEGER,
  created_at  INTEGER NOT NULL
);

-- Single-use codes for when the second factor is lost: the HMAC digest of
-- each, deleted as it is used.
CREATE TABLE IF NOT EXISTS recovery_codes (
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  digest      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (account_id, digest)
);

-- An account's passkeys: the credential id as the browser names it
-- (base64url) and the public key (SubjectPublicKeyInfo, base64url).
CREATE TABLE IF NOT EXISTS passkeys (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  public_key    TEXT NOT NULL,
  algorithm     INTEGER NOT NULL,
  sign_count    INTEGER NOT NULL,
  name          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX IF NOT EXISTS passkeys_account_idx ON passkeys(account_id);

-- A sign-in the music server accepted, waiting for its second factor: the
-- HMAC digest of the token in the browser's cookie, and the music server's
-- answer sealed, stored as the account's only once the factor is given.
CREATE TABLE IF NOT EXISTS sign_in_steps (
  token_digest  TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  upstream      TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sign_in_steps_expiry_idx ON sign_in_steps(expires_at);

-- WebAuthn challenges handed out and not yet answered, by the HMAC digest of
-- the challenge. Each is taken once. account_id is null for a sign-in with a
-- passkey alone, where the account is not known until the answer; step is
-- the digest of the sign-in a second-step challenge belongs to.
CREATE TABLE IF NOT EXISTS passkey_challenges (
  digest      TEXT PRIMARY KEY,
  purpose     TEXT NOT NULL,
  account_id  TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  step        TEXT,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS passkey_challenges_expiry_idx ON passkey_challenges(expires_at);

-- An account's identity at the OpenID Connect provider; see oidc.ts. issuer
-- and subject are the ID token's iss and sub, which the provider gives to
-- one person for good. One identity an account, and one account an identity.
CREATE TABLE IF NOT EXISTS oidc_links (
  account_id    TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  issuer        TEXT NOT NULL,
  subject       TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  UNIQUE (issuer, subject)
);

-- An account's profile page; see profilepage.ts. albums is a JSON array of
-- four slots, each null or the album as it was when picked. listed shows the
-- page to the other accounts here; recent and top_artists add the account's
-- history to it. link_digest is the HMAC digest of the public link's token.
-- recent_hidden (added later) is a JSON object of the album ids taken out of
-- "Listened to lately", each with when.
CREATE TABLE IF NOT EXISTS profile_pages (
  account_id    TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  bio           TEXT,
  albums        TEXT NOT NULL,
  listed        INTEGER NOT NULL,
  recent        INTEGER NOT NULL,
  top_artists   INTEGER NOT NULL,
  link_digest   TEXT UNIQUE,
  link_made_at  INTEGER,
  updated_at    INTEGER NOT NULL
);

-- Values the server keeps for itself, not for an account: whose cover fill is
-- repeated daily (coverfill.ts) and, on PostgreSQL, whether the SQLite import
-- has run.
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
`;

/*
 * The same tables for PostgreSQL. Millisecond timestamps pass 2^31, so every
 * INTEGER is BIGINT. The index serves the lower-cased username lookup; see
 * `usernameMatch` in auth.ts.
 */
const POSTGRES_SCHEMA = `${SQLITE_SCHEMA.replace(/\bINTEGER\b/g, 'BIGINT')}
DROP INDEX IF EXISTS accounts_username_idx;
CREATE INDEX IF NOT EXISTS accounts_username_ascii_idx ON accounts (backend, lower(username COLLATE "C"));
`;

/**
 * Columns added after a table first shipped. `CREATE TABLE IF NOT EXISTS`
 * leaves an existing table as it was, so each is added when the database
 * opens. New ones go at the end and are nullable.
 */
const ADDED_COLUMNS: { table: string; column: string; type: string }[] = [
	{ table: 'sessions', column: 'device', type: 'TEXT' },
	{ table: 'shares', column: 'kind', type: 'TEXT' },
	{ table: 'accounts', column: 'device_epoch', type: 'INTEGER' },
	{ table: 'plays', column: 'title', type: 'TEXT' },
	{ table: 'plays', column: 'artist', type: 'TEXT' },
	{ table: 'plays', column: 'artist_id', type: 'TEXT' },
	{ table: 'plays', column: 'album', type: 'TEXT' },
	{ table: 'plays', column: 'album_id', type: 'TEXT' },
	{ table: 'plays', column: 'cover_art', type: 'TEXT' },
	{ table: 'plays', column: 'duration', type: 'INTEGER' },
	{ table: 'plays', column: 'source', type: 'TEXT' },
	{ table: 'plays', column: 'device', type: 'TEXT' },
	// Epoch millis: BIGINT, past PostgreSQL's 32-bit INTEGER. SQLite reads it as an integer.
	{ table: 'shares', column: 'plays', type: 'BIGINT' },
	{ table: 'shares', column: 'last_played_at', type: 'BIGINT' },
	{ table: 'profile_pages', column: 'recent_hidden', type: 'TEXT' }
];

/**
 * Indexes over columns in `ADDED_COLUMNS`, created after those: in the schema
 * above they would fail on a database from before the column.
 *
 * `plays_album_idx` serves `forgottenAlbums` in history.ts, and
 * `plays_artist_idx` serves the new-artist check there.
 */
const LATER_INDEXES = `
CREATE INDEX IF NOT EXISTS plays_album_idx ON plays(account_id, album_id, played_at);
CREATE INDEX IF NOT EXISTS plays_artist_idx ON plays(account_id, (COALESCE(artist_id, artist)), played_at);
`;

function addColumnsSqlite(instance: Database.Database) {
	for (const { table, column, type } of ADDED_COLUMNS) {
		const present = (instance.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
			(info) => info.name === column
		);
		if (!present) instance.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
	}
}

async function addColumnsPostgres(pool: pg.Pool) {
	for (const { table, column, type } of ADDED_COLUMNS) {
		await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
	}
}

/** The PostgreSQL schema Heddohon keeps its tables in. */
const SCHEMA = 'heddohon';

export interface Store {
	readonly kind: 'sqlite' | 'postgres';
	get<R>(sql: string, ...params: unknown[]): Promise<R | undefined>;
	all<R>(sql: string, ...params: unknown[]): Promise<R[]>;
	run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
	/**
	 * Runs `work` with no other `exclusive` call for the same key running, for
	 * a read and a write that must not interleave. On PostgreSQL it is a
	 * transaction holding an advisory lock on the key. On SQLite, which runs
	 * one statement at a time in this process, `work` must be a single
	 * statement.
	 */
	exclusive<T>(key: string, work: (store: Store) => Promise<T>): Promise<T>;
	/**
	 * Writes the database as it stands to `file`, a SQLite database in one
	 * file, whichever kind this one is; see `backup.ts`. Sign-ins and the
	 * sign-in throttle are left out, as from the import below: a session ended
	 * after the copy was made would otherwise work again once it was restored.
	 */
	backup(file: string): Promise<void>;
}

/**
 * The tables that move between databases, and their columns: read from a
 * SQLite file into PostgreSQL (`importFromSqlite`) and written from
 * PostgreSQL into a SQLite file (`backup`). Accounts first: the others refer
 * to them. `sessions`, `mcp_tokens`, `now_playing_links`, `login_attempts`,
 * `sign_in_steps` and `passkey_challenges` are not in it. The second factors
 * are, and the links to an identity provider: restored without them, every
 * account would lose its own.
 */
const COPIED_TABLES = {
	accounts: ['id', 'backend', 'username', 'remote_user_id', 'credential', 'created_at', 'last_login_at', 'device_epoch'],
	settings: ['account_id', 'data', 'updated_at'],
	play_state: ['account_id', 'data', 'updated_at'],
	shares: ['id', 'token_digest', 'account_id', 'backend', 'song_id', 'created_at', 'expires_at', 'kind', 'plays', 'last_played_at'],
	plays: ['account_id', 'song_id', 'played_at', 'title', 'artist', 'artist_id', 'album', 'album_id', 'cover_art', 'duration', 'source', 'device'],
	smart_playlists: ['account_id', 'playlist_id', 'rules', 'written', 'evaluated_at', 'created_at', 'updated_at'],
	integrations: ['account_id', 'kind', 'secret', 'created_at'],
	profiles: ['account_id', 'handle', 'name', 'shown', 'avatar', 'avatar_at', 'updated_at'],
	totp: ['account_id', 'secret', 'confirmed', 'last_step', 'created_at'],
	recovery_codes: ['account_id', 'digest', 'created_at'],
	passkeys: ['id', 'account_id', 'public_key', 'algorithm', 'sign_count', 'name', 'created_at', 'last_used_at'],
	oidc_links: ['account_id', 'issuer', 'subject', 'created_at', 'last_used_at'],
	profile_pages: ['account_id', 'bio', 'albums', 'listed', 'recent', 'top_artists', 'link_digest', 'link_made_at', 'updated_at', 'recent_hidden'],
	meta: ['key', 'value']
} as const;

/** The row in `meta` that says a SQLite file was copied into this PostgreSQL database. */
const IMPORT_MARKER = 'sqlite_import';

/** Where the SQLite database lives, and where an import reads it from. */
function sqliteFile(): string {
	return join(config().dataDir, 'heddohon.db');
}

function openSqlite(file: string): Database.Database {
	const instance = new Database(file);
	instance.pragma('journal_mode = WAL');
	instance.pragma('foreign_keys = ON');
	instance.pragma('busy_timeout = 5000');
	instance.exec(SQLITE_SCHEMA);
	addColumnsSqlite(instance);
	instance.exec(LATER_INDEXES);
	return instance;
}

class SqliteStore implements Store {
	readonly kind = 'sqlite' as const;
	/*
	 * Prepared once per SQL text. better-sqlite3 compiles on every `prepare`,
	 * and the session and settings statements run several times per cover on a
	 * library page. For fixed SQL only: the cache never evicts.
	 */
	#statements = new Map<string, Database.Statement>();

	constructor(private readonly handle: Database.Database) {}

	#prepare(sql: string): Database.Statement {
		let prepared = this.#statements.get(sql);
		if (!prepared) {
			prepared = this.handle.prepare(sql);
			this.#statements.set(sql, prepared);
		}
		return prepared;
	}

	async get<R>(sql: string, ...params: unknown[]): Promise<R | undefined> {
		return this.#prepare(sql).get(...params) as R | undefined;
	}

	async all<R>(sql: string, ...params: unknown[]): Promise<R[]> {
		return this.#prepare(sql).all(...params) as R[];
	}

	async run(sql: string, ...params: unknown[]): Promise<{ changes: number }> {
		return { changes: this.#prepare(sql).run(...params).changes };
	}

	exclusive<T>(_key: string, work: (store: Store) => Promise<T>): Promise<T> {
		return work(this);
	}

	/*
	 * SQLite's online backup, which copies a database in use page by page and
	 * starts over when a write lands, so the copy is one moment of it. Copying
	 * `heddohon.db` by hand misses what is still in `heddohon.db-wal`.
	 */
	async backup(file: string): Promise<void> {
		await this.handle.backup(file);
		const copy = new Database(file);
		try {
			copy.exec(
				'DELETE FROM sessions; DELETE FROM mcp_tokens; DELETE FROM login_attempts; DELETE FROM sign_in_steps; DELETE FROM passkey_challenges;'
			);
			// One file, without a `-wal` beside it, and without the deleted rows.
			copy.pragma('journal_mode = DELETE');
			copy.exec('VACUUM');
		} finally {
			copy.close();
		}
	}
}

/** `?` to `$1`, `$2`... None of the SQL here has a `?` inside a string. */
function numbered(sql: string): string {
	let n = 0;
	return sql.replace(/\?/g, () => `$${++n}`);
}

class PostgresStore implements Store {
	readonly kind = 'postgres' as const;
	/** A pool, or one client inside a transaction. */
	constructor(private readonly db: pg.Pool | pg.PoolClient) {}

	async get<R>(sql: string, ...params: unknown[]): Promise<R | undefined> {
		return (await this.db.query(numbered(sql), params)).rows[0] as R | undefined;
	}

	async all<R>(sql: string, ...params: unknown[]): Promise<R[]> {
		return (await this.db.query(numbered(sql), params)).rows as R[];
	}

	async run(sql: string, ...params: unknown[]): Promise<{ changes: number }> {
		return { changes: (await this.db.query(numbered(sql), params)).rowCount ?? 0 };
	}

	/*
	 * Under READ COMMITTED each statement reads a snapshot from its own start,
	 * so one statement is not enough: of 160 link creations sent at once, 103
	 * counted fewer than 100 and inserted. The advisory lock is released with
	 * the transaction.
	 */
	async exclusive<T>(key: string, work: (store: Store) => Promise<T>): Promise<T> {
		if (!(this.db instanceof pg.Pool)) return work(this);
		const client = await this.db.connect();
		try {
			await client.query('BEGIN');
			await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
			const result = await work(new PostgresStore(client));
			await client.query('COMMIT');
			return result;
		} catch (err) {
			await client.query('ROLLBACK').catch(() => undefined);
			throw err;
		} finally {
			client.release();
		}
	}

	/*
	 * Every table read in one transaction, so the rows agree with each other
	 * (REPEATABLE READ holds one snapshot; a settings row never arrives without
	 * its account), then written to a new SQLite file with the schema above.
	 * The import marker stays behind: restored into an empty PostgreSQL
	 * database, the file is imported, and the marker is written then.
	 */
	async backup(file: string): Promise<void> {
		if (!(this.db instanceof pg.Pool)) throw new Error('a backup is not made inside a transaction');
		const rows = new Map<string, Record<string, unknown>[]>();
		const client = await this.db.connect();
		try {
			await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
			for (const [table, columns] of Object.entries(COPIED_TABLES)) {
				rows.set(table, (await client.query(`SELECT ${columns.join(', ')} FROM ${table}`)).rows);
			}
			await client.query('COMMIT');
		} catch (err) {
			await client.query('ROLLBACK').catch(() => undefined);
			throw err;
		} finally {
			client.release();
		}

		const copy = openSqlite(file);
		try {
			copy.transaction(() => {
				for (const [table, columns] of Object.entries(COPIED_TABLES)) {
					const insert = copy.prepare(
						`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
					);
					for (const row of rows.get(table) ?? []) {
						if (table === 'meta' && row.key === IMPORT_MARKER) continue;
						insert.run(...columns.map((column) => row[column] ?? null));
					}
				}
			})();
			copy.pragma('journal_mode = DELETE');
		} finally {
			copy.close();
		}
	}
}

// BIGINT (and COUNT(*)) as a number, exact up to 2^53 milliseconds.
pg.types.setTypeParser(20, (value) => Number(value));

let opening: Promise<Store> | null = null;
/** Closes what `open` opened: the SQLite handle, or the PostgreSQL pool. */
let closeOpen: (() => Promise<void>) | null = null;

/**
 * Closes the database as the server shuts down (`hooks.server.ts`), so the
 * SQLite write-ahead log is checkpointed and PostgreSQL's connections end
 * cleanly. A database that was never opened has nothing to close.
 */
export async function closeStore(): Promise<void> {
	const close = closeOpen;
	closeOpen = null;
	opening = null;
	await close?.();
}

/** The database, opened (and on PostgreSQL, created and imported into) once. */
export function store(): Promise<Store> {
	if (!opening) {
		opening = open()
			.then(async (database) => {
				// Before anything can derive a key: the salt is read from this
				// database (`crypto.ts`). A refusal closes it again, so the next
				// request opens it afresh.
				try {
					await settleKeySalt(database);
				} catch (err) {
					const close = closeOpen;
					closeOpen = null;
					await close?.().catch(() => {});
					throw err;
				}
				return database;
			})
			.catch((err) => {
				// Not cached as a failure: a database still starting beside this
				// container is tried again on the next request.
				opening = null;
				throw err;
			});
	}
	return opening;
}

async function open(): Promise<Store> {
	const cfg = config();
	const database = cfg.database;
	if (database.kind === 'sqlite') {
		// config() has created the directory and proved it writable.
		const handle = openSqlite(sqliteFile());
		closeOpen = async () => void handle.close();
		return new SqliteStore(handle);
	}

	/*
	 * The user, the password and the TLS mode go into the URL. The driver
	 * merges the parsed URL over its options, including keys the URL leaves
	 * out, so `user` and `ssl` passed beside it were replaced with nothing and
	 * the first connection had no user name.
	 */
	const url = new URL(database.connectionString);
	if (database.user) url.username = database.user;
	if (database.password) url.password = database.password;
	if (database.sslmode) url.searchParams.set('sslmode', database.sslmode);
	/*
	 * A schema of Heddohon's own. In `public`, shared with another application,
	 * `CREATE TABLE IF NOT EXISTS` would adopt that application's `accounts`,
	 * `sessions` or `settings`. Set at connection start-up, so every pooled
	 * connection has it from its first query.
	 */
	url.searchParams.set('options', `-c search_path=${SCHEMA}`);

	const pool = new pg.Pool({
		connectionString: url.toString(),
		max: 10,
		connectionTimeoutMillis: 5000,
		idleTimeoutMillis: 30_000,
		statement_timeout: 10_000,
		// `statement_timeout` is enforced by the server, which cannot do so once
		// it stops answering: with the database paused, a query (and `/healthz`)
		// waited indefinitely. This one is kept by the client.
		query_timeout: 8_000,
		application_name: 'heddohon'
	});
	// Reports an idle client the server dropped (a restart, a proxy timeout).
	// Without a listener the unhandled 'error' event ends the process.
	pool.on('error', (err) => log.warn('database-connection-lost', { detail: reason(err) }));

	await pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
	await pool.query(POSTGRES_SCHEMA);
	await addColumnsPostgres(pool);
	await pool.query(LATER_INDEXES);
	if (database.importSqlite) await importFromSqlite(pool);
	log.info('database', { kind: 'postgres', at: database.label, schema: SCHEMA });

	// Without TLS the session and share digests, sealed credentials, settings
	// and queues cross the network as they are.
	const tls = await pool
		.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')
		.then((result) => result.rows[0]?.ssl === true)
		.catch(() => false);
	if (!tls) {
		log.warn('database-unencrypted', {
			at: database.label,
			detail: 'the connection to PostgreSQL is not encrypted; set HEDDOHON_DATABASE_SSL=require or verify-full if it crosses a network'
		});
	}
	closeOpen = () => pool.end();
	return new PostgresStore(pool);
}

/*
 * A one-time copy of an existing SQLite database into PostgreSQL.
 *
 * Runs on the first start against an empty PostgreSQL database, when
 * `heddohon.db` is in the data directory and `HEDDOHON_DATABASE_IMPORT` is not
 * `false`. Sessions and throttle counters are not copied, so everyone signs in
 * once. Credentials are copied sealed, so `HEDDOHON_SECRET` must be the same.
 *
 * One transaction: a failure leaves PostgreSQL empty and the next start tries
 * again. A row in `meta` records the import, so a database emptied later is
 * not filled from the old file again.
 */
async function importFromSqlite(pool: pg.Pool): Promise<void> {
	const marker = await pool.query('SELECT value FROM meta WHERE key = $1', [IMPORT_MARKER]);
	if (marker.rowCount) return;

	const existing = await pool.query('SELECT COUNT(*) AS count FROM accounts');
	const file = sqliteFile();
	const record = (value: string) =>
		pool.query('INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [IMPORT_MARKER, value]);

	if (Number(existing.rows[0]?.count) > 0) return void (await record('skipped: database not empty'));
	if (!existsSync(file)) return void (await record('skipped: no SQLite file'));

	const source = new Database(file, { readonly: true, fileMustExist: true });
	const counts: Record<string, number> = {};

	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		for (const [table, wanted] of Object.entries(COPIED_TABLES)) {
			// Only the columns the file has: a file from before a column was added
			// (`ADDED_COLUMNS`) is copied without it. Asked for by name, a missing
			// column failed the whole table, which was then skipped as absent.
			let present: Set<string>;
			try {
				present = new Set(
					(source.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((info) => info.name)
				);
			} catch {
				present = new Set();
			}
			const columns = wanted.filter((column) => present.has(column));
			let rows: Record<string, unknown>[];
			try {
				rows = columns.length
					? (source.prepare(`SELECT ${columns.join(', ')} FROM ${table}`).all() as Record<string, unknown>[])
					: [];
			} catch {
				// A database from before this table existed.
				rows = [];
			}
			const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
			const insert = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;
			for (const row of rows) await client.query(insert, columns.map((column) => row[column]));
			counts[table] = rows.length;
		}
		await client.query('INSERT INTO meta (key, value) VALUES ($1, $2)', [
			IMPORT_MARKER,
			`imported ${new Date().toISOString()}`
		]);
		await client.query('COMMIT');
	} catch (err) {
		await client.query('ROLLBACK').catch(() => undefined);
		throw err;
	} finally {
		client.release();
		source.close();
	}
	log.warn('database-imported', { from: 'sqlite', ...counts });
}

export function now(): number {
	return Date.now();
}
