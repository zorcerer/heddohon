/**
 * Mock music servers for the end-to-end suite.
 *
 * Each answers the endpoints the app calls with the shapes Navidrome and
 * Jellyfin return, over a library small enough to reason about and large
 * enough to page. Both run in the test process, so a test reads the call
 * counts and changes the state directly.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import { crc32, deflateSync } from 'node:zlib';

/** Starts a server on a free loopback port and resolves once it listens. */
function listen(handler) {
	const server = http.createServer(handler);
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			resolve({
				url: `http://127.0.0.1:${port}`,
				close: () => new Promise((done) => server.close(() => done()))
			});
		});
	});
}

/** Counts calls per endpoint. `take` reads and resets one counter. */
function counter() {
	const counts = new Map();
	return {
		hit: (name) => counts.set(name, (counts.get(name) ?? 0) + 1),
		get: (name) => counts.get(name) ?? 0,
		reset: () => counts.clear()
	};
}

const PNG = Buffer.from(
	'89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
		'1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
	'hex'
);

/** An 8px PNG of one colour, for checks that read the colour of a cover. */
function solidPng([r, g, b]) {
	const chunk = (type, data) => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([length, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(8, 0);
	header.writeUInt32BE(8, 4);
	header[8] = 8; // bit depth
	header[9] = 2; // truecolour
	const row = Buffer.from([0, ...Array(8).fill([r, g, b]).flat()]);
	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', header),
		chunk('IDAT', deflateSync(Buffer.concat(Array(8).fill(row)))),
		chunk('IEND', Buffer.alloc(0))
	]);
}

/**
 * Enough genres for the genres page to set its six largest apart from the
 * A to Z (it does past eight). Jazz is left out: a test asks for it and
 * expects the page for a genre the server does not have.
 */
const GENRES = [
	['Rock', 12, 24],
	['Electronic', 9, 80],
	['Hip-Hop', 7, 61],
	['Ambient', 6, 40],
	['Folk', 5, 38],
	['Classical', 4, 52],
	['Soul', 3, 27],
	['Metal', 3, 30],
	['Blues', 2, 16],
	['Pop', 2, 21],
	['Reggae', 1, 9],
	['Soundtrack', 1, 14],
	['Drum & Bass', 1, 8],
	['80s', 1, 11]
].map(([value, albumCount, songCount]) => ({ value, albumCount, songCount }));

/**
 * A Subsonic server with `artistCount` artists. Artist `ar{i}` has album
 * `al{i}`, which holds songs `s{i}a` and `s{i}b`, and `ar0` has a second
 * album, `al0x`. Songs `s0a` and `s1a` start starred, a day apart. `starred`
 * maps each starred id to the time of its star.
 */
/** A ZIP with nothing in it: its end record alone. */
const EMPTY_ZIP = Buffer.concat([Buffer.from('PK\x05\x06'), Buffer.alloc(18)]);

export async function startSubsonic({ artistCount = 250 } = {}) {
	const calls = counter();
	const state = {
		username: 'testuser',
		password: 'testpass',
		/** More accounts on the same server, by name, each with its password. */
		others: new Map([
			['seconduser', 'secondpass'],
			['analyst', 'analyst-pass']
		]),
		/** Song ids one account cannot read, by its name: `getSong` answers error 70, as for a library it has no access to. */
		hidden: new Map(),
		starred: new Map([
			['s0a', '2026-01-01T00:00:00Z'],
			['s1a', '2026-01-02T00:00:00Z']
		]),
		/**
		 * The libraries `getMusicFolders` lists. Each holds a folder per artist
		 * (`d-ar{i}`) and one empty folder, `d-empty`, under a top folder
		 * `d-lib`. An artist's folder holds its album's (`d-al{i}`), which holds
		 * the album's two songs and a video. With two, the second holds only
		 * `d-ar2`.
		 */
		musicFolders: [{ id: 1, name: 'Music' }],
		/** The libraries each listing call was narrowed to, by `musicFolderId`, as `{ method, folders }`. */
		folderAsks: [],
		/** Ratings by song or album id, 1 to 5, as `setRating` leaves them. */
		ratings: new Map(),
		/** Synced lyrics by song id, as `[{ start, value }]` in milliseconds, for `getLyricsBySongId`. */
		lyrics: new Map(),
		/**
		 * Last plays by song id, as ISO dates, which `search3` with an empty query
		 * reports in OpenSubsonic's `played`, as Navidrome does.
		 */
		played: new Map(),
		/** What `scrobble` was called with, in order: `{ id, submission, time }`, each as sent or null. */
		scrobbles: [],
		/** Song and album ids that answer `getSong` or `getAlbum` with error 70, as a deleted one does. */
		missing: new Set(),
		/** Milliseconds to hold an endpoint's answer, by method name. */
		delays: new Map(),
		/** Methods answered with headers and the start of a body that never ends. */
		stalled: new Set(),
		/**
		 * What `stream` answers with, as `{ type, body }`. The default is 1000
		 * bytes no browser can decode, which is all the HTTP suite needs.
		 */
		audio: null,
		/**
		 * Answer `stream` with a 200 from byte 0 whatever `Range` asks, without
		 * `Accept-Ranges`, as Navidrome does while a transcode is running.
		 */
		ignoreRange: false,
		/** Milliseconds between the first and second half of a `stream` body, to keep a read in progress. */
		streamSlowMs: 0,
		/**
		 * With `ignoreRange`: asked for an estimated length, declare 64 bytes
		 * more than the body and close the connection after it, and asked
		 * without one, send no length. Navidrome 0.64.2 does both on the first
		 * request for a transcode.
		 */
		estimateOff: false,
		/** OpenSubsonic `releaseTypes` by album id, such as `['EP']`. An album without an entry sends none. */
		releaseTypes: new Map(),
		/** Fields to put over an album's own, by id: `{ songCount, duration, isCompilation }`. */
		albumShapes: new Map(),
		/** Internet radio stations, as `{ id, name, streamUrl, homePageUrl }`. None unless a test adds them. */
		radio: [],
		/** Cover ids answered with a solid colour, as `[r, g, b]`, instead of the 1px PNG. */
		coverColors: new Map(),
		/** Titles to answer with in place of a song's own, by song id. */
		songTitles: new Map(),
		/** OpenSubsonic `replayGain` to answer with, by song id, as tags carry it. */
		replayGains: new Map(),
		/** The content type to answer a cover with in place of `image/png`, by cover id. */
		coverTypes: new Map(),
		/** Bytes added after every cover, for a cover of a known weight. */
		coverPadding: 0,
		/** What `getUser` says of the account: `adminRole`. */
		admin: true,
		/**
		 * Navidrome's `ND_ENABLEDOWNLOADS`: the account's `downloadRole`, and
		 * whether `download` sends an album's ZIP or its error 50.
		 */
		downloads: true,
		/** Albums `download` was asked for, in order. */
		downloadsAsked: [],
		/** Set, `download` sends the start of the ZIP and holds the rest; `end()` each to finish it. */
		holdDownloads: false,
		heldDownloads: [],
		/**
		 * What `getUser` says of the other accounts, by name, over an ordinary
		 * account's roles (`streamRole` and nothing more). `null` for a name
		 * makes `getUser` fail, as a server that will not say. An account said
		 * not to stream is refused by `stream` with error 50.
		 */
		roles: new Map(),
		/**
		 * Gonic 0.23.0: `getUser` says `streamRole: false` for every account
		 * (the field is never set and has no `omitempty`), and `stream` plays
		 * for all of them anyway.
		 */
		streamRoleUnreliable: false,
		/** Every name a request signed in as, in order, accepted or not. */
		seen: [],
		/** Songs on each album from `getAlbum`, up to 26: `s1a`, `s1b`, `s1c` and on. */
		albumSongs: 2,
		/**
		 * Albums `getSimilarSongs2` answers with, one song from each, taken from
		 * the artists after the one asked about. Zero answers with none, as a
		 * server without an agent does.
		 */
		similarAlbums: 0,
		/**
		 * Albums `getRandomSongs` answers with when asked within a genre or a
		 * span of years, one song from each, from album 20 on. Zero answers with
		 * none.
		 */
		alikeAlbums: 0,
		/** What that request asked for: its genre, or its years. */
		alikeAsked: null,
		/** The songs in playlist `pl1`, in order; `createPlaylist` with its id replaces them. */
		playlistEntries: ['s1a', 's2a'],
		/** Each `updatePlaylist` call's playlist, songs added and positions removed, in order. Answered with success and applied to nothing. */
		playlistUpdates: [],
		/** The last Subsonic call, and whether it came as a form POST. */
		lastRequest: null,
		/** Who `getPlaylist` names as the owner of `pl1`; null for the signed-in user. */
		playlistOwner: null,
		/** Whether `pl1` is public; `updatePlaylist` with `public` sets it. */
		playlistPublic: false,
		/** Entries of `pl1` counted in `songCount` but left out of the list, as Navidrome does for a missing file. */
		hiddenEntries: 0,
		/** The last request that wrote a playlist, which a verifying read may follow. */
		lastWrite: null,
		/**
		 * Songs `getSimilarSongs` answers with, one from each album after the
		 * seed's (for a song, album or artist id alike). Zero answers with none,
		 * as Navidrome does without an external agent.
		 */
		mixSize: 0,
		/** A genre every song carries, and `getSongsByGenre` answers for with 30 songs; null for none. */
		songGenre: null,
		/** Artist indexes whose second song is an MP3, and whose second song is on a second copy of the album. */
		lossy: new Set(),
		copied: new Set(),
		/**
		 * Navidrome's own API (`/auth/login`, `/api/lastfm/link`,
		 * `/api/listenbrainz/link`). Null makes this a Subsonic server that is
		 * not Navidrome, which answers those paths with 404. Session tokens
		 * numbered below `acceptFrom` are refused, as expired ones are.
		 */
		navidrome: {
			enabled: { lastfm: true, listenbrainz: true },
			linked: { lastfm: false, listenbrainz: false },
			issued: 0,
			acceptFrom: 0,
			/** Who each issued token belongs to, by its number. */
			names: new Map(),
			linkTokens: new Set(),
			listenBrainzToken: null
		},
		/**
		 * Smart playlists, by id: `{ name, rules, owner, public, path }`, kept
		 * through Navidrome's `/api/playlist` and listed by Subsonic as
		 * `readonly`, with `smartSongs` as their songs whatever the rules. An
		 * `owner` of null is the signed-in user; `path` names the `.nsp` file
		 * one was imported from. Each `PUT` body, in order, in `smartWrites`.
		 */
		smart: new Map(),
		smartSongs: ['s5a', 's6a', 's7a'],
		smartWrites: [],
		smartMade: 0,
		/**
		 * Song ids whose art is the album's, not the file's, as a library with
		 * a `cover.jpg` beside the tracks answers `hasCoverArt: false`. And
		 * song ids whose record was first released in 1973 and reissued in
		 * the file's own year, as a remaster carries both.
		 */
		folderArt: new Set(),
		/** Navidrome's `imageHash` per song id, sent in its own API's answer, as 0.64.2 does. */
		imageHashes: new Map(),
		reissues: new Set(),
		/** Real library-relative paths by song id, for a library whose folders differ from its tags. */
		realPaths: new Map(),
		/** Answer playlist entries with Navidrome's synthetic path, as EnableReportRealPaths=false does. */
		fakePaths: false,
		/** Answer `POST /auth/login` with 429, as Navidrome's limit on sign-ins does. */
		loginLimited: false,
		/** Answer `POST /auth/login` with 503, as a Navidrome that is starting does behind a proxy. */
		loginFailing: false
	};

	const name = (i) => `Artist ${String(i).padStart(4, '0')}`;
	const song = (i, side) => ({
		id: `s${i}${side}`,
		title: state.songTitles.get(`s${i}${side}`) ?? `Song ${i}${side}`,
		album: `Album ${i}`,
		albumId: `al${i}`,
		artist: name(i),
		artistId: `ar${i}`,
		coverArt: `al-${i}`,
		duration: 180,
		track: side.charCodeAt(0) - 96,
		suffix: 'flac',
		path: state.realPaths.get(`s${i}${side}`) ?? `${name(i)}/Album ${i}/0${side.charCodeAt(0) - 96} - Song ${i}${side}.flac`,
		bitRate: 900,
		bitDepth: 16,
		samplingRate: 44100,
		size: 20_000_000,
		starred: state.starred.get(`s${i}${side}`),
		userRating: state.ratings.get(`s${i}${side}`),
		...(state.songGenre ? { genre: state.songGenre } : {}),
		...(state.replayGains.has(`s${i}${side}`) ? { replayGain: state.replayGains.get(`s${i}${side}`) } : {}),
		// For the library report: the second song of an album an MP3, or on a
		// second copy of the album.
		...(side === 'b' && state.lossy.has(i) ? { suffix: 'mp3', bitRate: 320, bitDepth: undefined, size: 7_000_000 } : {}),
		...(side === 'b' && state.copied.has(i) ? { albumId: `al${i}-copy` } : {})
	});
	const album = (i, id = `al${i}`) => ({
		id,
		name: id === `al${i}` ? `Album ${i}` : `Album ${i} (reissue)`,
		artist: name(i),
		artistId: `ar${i}`,
		coverArt: `al-${i}`,
		songCount: 2,
		duration: 360,
		year: 2000 + (i % 20),
		userRating: state.ratings.get(id),
		...(state.releaseTypes.has(id) ? { releaseTypes: state.releaseTypes.get(id) } : {}),
		...(state.albumShapes.get(id) ?? {}),
		// A 2009 edition of a record from 1979, and a date with no year (Navidrome
		// sends 0), which leaves the edition's year.
		...(i === 29 ? { originalReleaseDate: { year: 1979, month: 5, day: 1 } } : {}),
		...(i === 28 ? { originalReleaseDate: { year: 0 } } : {})
	});
	const artist = (i) => ({ id: `ar${i}`, name: name(i), albumCount: i === 0 ? 2 : 1, coverArt: `ar-${i}` });
	const index = (id) => Number.parseInt(String(id).replace(/^\D+/, ''), 10);

	/**
	 * The same song as Navidrome's own API answers it: `trackNumber`, a cover
	 * flag rather than a cover id, a starred time of its own, and the
	 * ReplayGain values flat.
	 */
	const navSong = (i, side) => {
		const s = song(i, side);
		return {
			id: s.id,
			title: s.title,
			path: s.path,
			album: s.album,
			albumId: s.albumId,
			artist: s.artist,
			artistId: s.artistId,
			albumArtist: s.artist,
			duration: s.duration,
			trackNumber: s.track,
			discNumber: s.discNumber ?? 0,
			year: 2000 + (i % 20),
			releaseYear: 2000 + (i % 20),
			...(state.reissues.has(s.id) ? { originalYear: 1973 } : {}),
			genre: s.genre ?? '',
			hasCoverArt: !state.folderArt.has(s.id),
			...(state.imageHashes.has(s.id) ? { imageHash: state.imageHashes.get(s.id) } : {}),
			size: s.size,
			suffix: s.suffix,
			bitRate: s.bitRate,
			bitDepth: s.bitDepth ?? null,
			sampleRate: s.samplingRate,
			channels: 2,
			...(s.starred ? { starred: true, starredAt: s.starred } : {}),
			...(s.userRating ? { rating: s.userRating } : {}),
			...(s.playCount === undefined ? {} : { playCount: s.playCount }),
			...(s.replayGain
				? { rgTrackGain: s.replayGain.trackGain, rgAlbumGain: s.replayGain.albumGain, rgTrackPeak: s.replayGain.trackPeak, rgAlbumPeak: s.replayGain.albumPeak }
				: {})
		};
	};

	const ok = (extra) => ({ 'subsonic-response': { status: 'ok', version: '1.16.1', ...extra } });
	const failed = (code, message) => ({
		'subsonic-response': { status: 'failed', version: '1.16.1', error: { code, message } }
	});

	/** The ListenBrainz token the mock treats as valid. */
	const LISTENBRAINZ_TOKEN = '0b6a6f3e-1111-4222-8333-444455556666';

	const native = (req, res, url, body) => {
		const nd = state.navidrome;
		const reply = (status, payload = {}) => {
			res.statusCode = status;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(payload));
		};
		if (!nd) return reply(404);
		let sent = {};
		try {
			sent = body ? JSON.parse(body) : {};
		} catch {
			return reply(422, { error: 'invalid request payload' });
		}

		if (url.pathname === '/auth/login' && req.method === 'POST') {
			// Before the credential check, as Navidrome's limit counts requests
			// per address whatever they carry.
			if (state.loginLimited) return reply(429, { error: 'Too Many Requests' });
			if (state.loginFailing) return reply(503, { error: 'Service Unavailable' });
			// The same accounts the Subsonic side signs in, and the same
			// passwords: a Navidrome has one user list.
			state.seen.push(sent.username);
			const expected = sent.username === state.username ? state.password : state.others.get(sent.username);
			if (expected === undefined || sent.password !== expected) {
				return reply(401, { error: 'Invalid username or password' });
			}
			nd.issued += 1;
			nd.names.set(`nd-${nd.issued}`, sent.username);
			return reply(200, { id: `u-${sent.username}`, username: sent.username, token: `nd-${nd.issued}` });
		}
		if (url.pathname === '/api/lastfm/link/callback' && nd.enabled.lastfm) {
			if (!nd.linkTokens.has(url.searchParams.get('uid')) || url.searchParams.get('token') !== 'lastfm-ok') {
				return reply(400, { error: 'invalid link token' });
			}
			nd.linked.lastfm = true;
			return reply(200);
		}

		const bearer = /^Bearer nd-(\d+)$/.exec(req.headers['x-nd-authorization'] ?? '');
		if (!bearer || Number(bearer[1]) < nd.acceptFrom || Number(bearer[1]) > nd.issued) {
			return reply(401, { error: 'Not authenticated' });
		}
		// Whose token it is, for what a user alone may read.
		const who = nd.names.get(`nd-${bearer[1]}`) ?? state.username;
		// Songs by id, as Navidrome 0.64.2 answers `/api/song`: the filter's
		// value is a list of ids, and the answer comes in the server's order,
		// which is neither the request's nor the library's. Here it is the
		// reverse, so a caller that keeps the order it asked in is visible.
		if (url.pathname === '/api/song' && req.method === 'GET') {
			let filter = {};
			try {
				filter = JSON.parse(url.searchParams.get('_filters') ?? '{}');
			} catch {
				return reply(500, { error: 'invalid filter' });
			}
			const ids = Array.isArray(filter.id) ? filter.id.map(String) : [];
			const songs = ids
				.filter((id) => {
					const i = index(id);
					return !state.missing.has(id) && !state.hidden.get(who)?.has(id) && i >= 0 && i < artistCount;
				})
				.map((id) => navSong(index(id), id.endsWith('b') ? 'b' : 'a'))
				.reverse();
			const delay = state.delays.get('/api/song') ?? 0;
			const answer = () => reply(200, songs);
			return delay > 0 ? new Promise((resolve) => setTimeout(() => resolve(answer()), delay)) : answer();
		}
		// Playlists as Navidrome 0.64.2 answers them, smart ones alone held here:
		// another user's refused with 403, an unknown id 404, an operator it
		// does not know 422.
		if (url.pathname === '/api/playlist' || url.pathname.startsWith('/api/playlist/')) {
			const id = decodeURIComponent(url.pathname.slice('/api/playlist/'.length));
			const view = (key, entry) => ({
				id: key,
				name: entry.name,
				ownerName: entry.owner ?? state.username,
				public: entry.public,
				path: entry.path ?? '',
				rules: entry.rules
			});
			const OPS = ['is', 'isnot', 'gt', 'lt', 'contains', 'notcontains', 'startswith', 'endswith', 'intherange', 'before', 'after', 'inthelast', 'notinthelast', 'inplaylist', 'notinplaylist', 'ismissing', 'ispresent'];
			const known = (rules) =>
				(rules.all ?? rules.any ?? []).every((entry) =>
					Object.entries(entry).every(([op, value]) => (op === 'all' || op === 'any' ? known({ [op]: value }) : OPS.includes(op.toLowerCase())))
				);
			if (url.pathname === '/api/playlist' && req.method === 'GET') {
				const hand = [{ id: 'pl1', name: 'Mock Playlist', ownerName: state.username, public: state.playlistPublic, path: '', rules: null }];
				return reply(200, [...hand, ...[...state.smart].map(([key, entry]) => view(key, entry))]);
			}
			if (url.pathname === '/api/playlist' && req.method === 'POST') {
				if (sent.rules && !known(sent.rules)) return reply(422, { error: 'Invalid request payload' });
				state.smartMade += 1;
				const key = `sm${state.smartMade}`;
				state.smart.set(key, { name: sent.name, rules: sent.rules ?? null, owner: null, public: sent.public === true, path: '' });
				return reply(200, { id: key });
			}
			if (id === 'pl1' && req.method === 'GET') return reply(200, { id: 'pl1', name: 'Mock Playlist', ownerName: state.username, path: '', rules: null });
			const entry = state.smart.get(id);
			if (!entry) return reply(404, { error: `playlist(id:${id}) not found` });
			if (req.method === 'GET') return reply(200, view(id, entry));
			if (entry.owner !== null && entry.owner !== state.username) return reply(403, { error: 'Updating playlist: Permission denied' });
			if (req.method === 'PUT') {
				if (sent.rules && !known(sent.rules)) return reply(422, { error: 'Invalid request payload' });
				state.smartWrites.push(sent);
				if ('rules' in sent) entry.rules = sent.rules;
				if ('name' in sent) entry.name = sent.name;
				return reply(200, view(id, entry));
			}
			if (req.method === 'DELETE') {
				state.smart.delete(id);
				return reply(200, {});
			}
			return reply(405);
		}
		const service = /^\/api\/(lastfm|listenbrainz)\/link$/.exec(url.pathname)?.[1];
		if (!service || !nd.enabled[service]) return reply(404);
		if (req.method === 'GET' && service === 'lastfm') {
			const linkToken = `lt-${nd.linkTokens.size + 1}`;
			nd.linkTokens.add(linkToken);
			return reply(200, { status: nd.linked.lastfm, apiKey: 'mock-lastfm-key', linkToken });
		}
		if (req.method === 'GET') return reply(200, { status: nd.linked.listenbrainz });
		if (req.method === 'DELETE') {
			nd.linked[service] = false;
			return reply(200);
		}
		if (req.method === 'PUT' && service === 'listenbrainz') {
			if (sent.token !== LISTENBRAINZ_TOKEN) return reply(400, { error: 'Invalid token' });
			nd.linked.listenbrainz = true;
			nd.listenBrainzToken = sent.token;
			return reply(200, { status: true, user: 'lbuser' });
		}
		return reply(405);
	};

	const respond = (req, res, form = '') => {
		const url = new URL(req.url, 'http://mock');
		const method = url.pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
		// A form POST's fields count as parameters, as they do on Navidrome.
		const p = new URLSearchParams(url.search);
		for (const [key, value] of new URLSearchParams(form)) p.append(key, value);
		state.lastRequest = { method, post: req.method === 'POST' };
		if (method === 'createPlaylist' || method === 'updatePlaylist') state.lastWrite = state.lastRequest;
		const send = (body) => {
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(body));
		};

		state.seen.push(p.get('u'));
		const password = p.get('u') === state.username ? state.password : state.others.get(p.get('u'));
		// As text: with no user and no salt the sum is a number, which the hash refuses.
		const expected = createHash('md5').update(`${password}${p.get('s')}`).digest('hex');
		if (password === undefined || p.get('t') !== expected) return send(failed(40, 'Wrong username or password'));

		// A listing narrowed to libraries, as Navidrome takes `musicFolderId` more
		// than once: artist 2 is in the second library where there are two.
		const folders = p.getAll('musicFolderId');
		if (folders.length > 0) state.folderAsks.push({ method, folders });
		const inFolders = (i) => folders.length === 0 || method === 'getIndexes' || folders.includes(state.musicFolders.length >= 2 && i === 2 ? '2' : '1');

		switch (method) {
			case 'ping':
				return send(ok({}));
			case 'getArtists': {
				const letters = new Map();
				for (let i = 0; i < artistCount; i++) {
					if (!inFolders(i)) continue;
					const key = name(i)[0];
					if (!letters.has(key)) letters.set(key, []);
					letters.get(key).push(artist(i));
				}
				return send(ok({ artists: { index: [...letters].map(([key, list]) => ({ name: key, artist: list })) } }));
			}
			case 'getArtist': {
				const i = index(p.get('id'));
				if (!(i >= 0 && i < artistCount)) return send(failed(70, 'Artist not found'));
				const albums = i === 0 ? [album(0), album(0, 'al0x')] : [album(i)];
				return send(ok({ artist: { ...artist(i), album: albums } }));
			}
			// Artist 0 has the whole artist page: a biography, related artists and
			// most played tracks. The others have none of it.
			case 'getArtistInfo2':
				if (p.get('id') !== 'ar0') return send(ok({ artistInfo2: {} }));
				return send(
					ok({
						artistInfo2: {
							biography: 'Artist 0000 is a mock artist. '.repeat(12).trim(),
							musicBrainzId: 'b09c8a50-7bfa-434f-a2cf-f9bf9f6f91a5',
							lastFmUrl: 'https://www.last.fm/music/Artist+0000',
							similarArtist: [1, 2, 3, 4, 5, 6].map((i) => artist(i))
						}
					})
				);
			// Album 4 has a MusicBrainz id, in capitals, and an address that is not
			// a web page. The others have neither.
			case 'getAlbumInfo2':
				if (p.get('id') !== 'al4') return send(ok({ albumInfo: {} }));
				return send(ok({ albumInfo: { musicBrainzId: 'DE5C6A49-A5EC-41D9-9117-A128898FA099', lastFmUrl: 'javascript:alert(1)' } }));
			case 'getSongsByGenre': {
				if (!state.songGenre || p.get('genre') !== state.songGenre) return send(ok({ songsByGenre: {} }));
				// Five songs each of six artists, for the cap on one artist in a mix.
				return send(ok({ songsByGenre: { song: Array.from({ length: 30 }, (_, k) => song(100 + (k % 6), String.fromCharCode(97 + Math.floor(k / 6)))) } }));
			}
			case 'getSimilarSongs': {
				const from = index(p.get('id'));
				const songs = Array.from({ length: state.mixSize }, (_, k) => song((from + k + 1) % artistCount, 'a'));
				return send(ok({ similarSongs: songs.length > 0 ? { song: songs } : {} }));
			}
			case 'getSimilarSongs2': {
				const from = index(p.get('id'));
				const songs = Array.from({ length: state.similarAlbums }, (_, k) => song((from + k + 1) % artistCount, 'a'));
				return send(ok({ similarSongs2: songs.length > 0 ? { song: songs } : {} }));
			}
			// A search for an artist's name: their own track, a track of theirs on
			// the next artist's album as a guest (OpenSubsonic `artists`), and a track
			// that matched on its title alone. Anything else finds nothing.
			case 'search3': {
				// The whole library, a page at a time, as Navidrome answers syncing
				// clients, with `played` on the songs `state.played` holds.
				if (p.get('query') === '') {
					const all = Array.from({ length: artistCount * 2 }, (_, k) => song(k >> 1, k % 2 ? 'b' : 'a'));
					const offset = Number(p.get('songOffset') ?? 0);
					const page = all
						.slice(offset, offset + Number(p.get('songCount') ?? 20))
						.map((entry) => (state.played.has(entry.id) ? { ...entry, played: state.played.get(entry.id) } : entry));
					return send(ok({ searchResult3: page.length > 0 ? { song: page } : {} }));
				}
				const match = /^Artist (\d{4})$/.exec(p.get('query') ?? '');
				if (!match) {
					// Any other query as Navidrome reads one: every word in the title,
					// the artist or the album.
					const words = (p.get('query') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
					const hits = Array.from({ length: artistCount * 2 }, (_, k) => song(k >> 1, k % 2 ? 'b' : 'a'))
						.filter((_, k) => inFolders(k >> 1))
						.filter((entry) => words.every((word) => `${entry.title} ${entry.artist} ${entry.album}`.toLowerCase().includes(word)))
						.slice(0, Number(p.get('songCount') ?? 20));
					// And the albums whose name and artist hold every word, as Navidrome
					// answers `albumCount`.
					const albums = Array.from({ length: artistCount }, (_, k) => album(k))
						.filter((_, k) => inFolders(k))
						.filter((entry) => words.every((word) => `${entry.name} ${entry.artist}`.toLowerCase().includes(word)))
						.slice(0, Number(p.get('albumCount') ?? 20));
					const result = { ...(hits.length > 0 ? { song: hits } : {}), ...(albums.length > 0 ? { album: albums } : {}) };
					return send(ok(Object.keys(result).length > 0 ? { searchResult3: result } : {}));
				}
				const i = Number(match[1]);
				const host = (i + 1) % artistCount;
				const guest = {
					...song(host, 'b'),
					artists: [
						{ id: `ar${host}`, name: name(host) },
						{ id: `ar${i}`, name: name(i) }
					],
					albumArtists: [{ id: `ar${host}`, name: name(host) }],
					displayAlbumArtist: name(host),
					year: 2020
				};
				const own = { ...song(i, 'a'), albumArtists: [{ id: `ar${i}`, name: name(i) }] };
				return send(ok({ searchResult3: { song: [own, guest, song((i + 2) % artistCount, 'a')] } }));
			}
			case 'getTopSongs':
				if (p.get('artist') !== name(0)) return send(ok({ topSongs: {} }));
				return send(ok({ topSongs: { song: [song(0, 'a'), song(0, 'b'), song(1, 'a'), song(2, 'a')] } }));
			case 'getAlbum': {
				const id = p.get('id') ?? '';
				// An internal failure, worded as Navidrome words one.
				if (id === 'broken') return send(failed(0, 'open /var/lib/navidrome/navidrome.db: database is locked'));
				const i = index(id);
				if (state.missing.has(id) || !(i >= 0 && i < artistCount)) return send(failed(70, 'Album not found'));
				const songs = Array.from({ length: state.albumSongs }, (_, k) => song(i, String.fromCharCode(97 + k)));
				return send(ok({ album: { ...album(i, id), song: songs } }));
			}
			case 'scrobble':
				state.scrobbles.push({ id: p.get('id'), submission: p.get('submission'), time: p.get('time') });
				return send(ok({}));
			case 'getSong': {
				const id = p.get('id') ?? '';
				const i = index(id);
				if (state.missing.has(id) || state.hidden.get(p.get('u'))?.has(id) || !(i >= 0 && i < artistCount)) return send(failed(70, 'Song not found'));
				return send(ok({ song: song(i, id.endsWith('b') ? 'b' : 'a') }));
			}
			case 'getStarred2': {
				const songs = [...state.starred.keys()].filter((id) => !id.startsWith('al')).map((id) => song(index(id), id.endsWith('b') ? 'b' : 'a'));
				const albums = [...state.starred.keys()].filter((id) => id.startsWith('al')).map((id) => ({ ...album(index(id)), starred: state.starred.get(id) }));
				return send(ok({ starred2: { song: songs, album: albums, artist: [] } }));
			}
			case 'star':
				for (const id of [...p.getAll('id'), ...p.getAll('albumId')]) state.starred.set(id, new Date().toISOString());
				return send(ok({}));
			case 'unstar':
				for (const id of [...p.getAll('id'), ...p.getAll('albumId')]) state.starred.delete(id);
				return send(ok({}));
			case 'getLyricsBySongId': {
				const lines = state.lyrics.get(p.get('id'));
				return send(ok({ lyricsList: lines ? { structuredLyrics: [{ synced: true, line: lines }] } : {} }));
			}
			case 'getMusicFolders':
				return send(ok({ musicFolders: { musicFolder: state.musicFolders } }));
			case 'getIndexes': {
				const artists =
					p.get('musicFolderId') === '2'
						? [2]
						: Array.from({ length: Math.min(12, artistCount) }, (_, i) => i).filter(
								(i) => state.musicFolders.length < 2 || i !== 2
							);
				const entries = [...artists.map((i) => ({ id: `d-ar${i}`, name: name(i) })), { id: 'd-empty', name: 'Empty' }];
				return send(ok({ indexes: { index: [{ name: 'A', artist: entries }] } }));
			}
			// As Navidrome 0.55 and later answer it: the folders on disk, each
			// naming the one above it, up to the library's own top folder.
			case 'getMusicDirectory': {
				const id = p.get('id') ?? '';
				if (id === 'd-lib') {
					const tops = Array.from({ length: Math.min(12, artistCount) }, (_, i) => ({ id: `d-ar${i}`, isDir: true, title: name(i), parent: 'd-lib' }));
					return send(ok({ directory: { id, name: 'Music', child: tops } }));
				}
				if (id === 'd-empty') return send(ok({ directory: { id, name: 'Empty', parent: 'd-lib' } }));
				const folder = /^d-(ar|al)(\d+)$/.exec(id);
				const i = folder ? Number(folder[2]) : -1;
				if (!folder || i >= artistCount) return send(failed(70, 'Directory not found'));
				if (folder[1] === 'ar') {
					const child = [{ id: `d-al${i}`, isDir: true, title: `Album ${i}`, coverArt: `al-${i}`, parent: id }];
					return send(ok({ directory: { id, name: name(i), parent: 'd-lib', child } }));
				}
				const child = [
					{ ...song(i, 'a'), isDir: false, parent: id },
					{ ...song(i, 'b'), isDir: false, parent: id },
					{ id: `v${i}`, isDir: false, isVideo: true, title: 'A video', parent: id }
				];
				return send(ok({ directory: { id, name: `Album ${i}`, parent: `d-ar${i}`, child } }));
			}
			// 0 removes the rating, as Navidrome does; anything outside 0 to 5 is refused.
			case 'setRating': {
				const rating = Number(p.get('rating'));
				if (!Number.isInteger(rating) || rating < 0 || rating > 5) return send(failed(10, 'Invalid rating'));
				if (rating === 0) state.ratings.delete(p.get('id'));
				else state.ratings.set(p.get('id'), rating);
				return send(ok({}));
			}
			case 'getAlbumList2':
				return send(ok({ albumList2: { album: Array.from({ length: Math.min(12, artistCount) }, (_, i) => album(i)).filter((_, i) => inFolders(i)) } }));
			case 'getInternetRadioStations':
				return send(ok({ internetRadioStations: { internetRadioStation: state.radio } }));
			case 'getGenres':
				return send(ok({ genres: { genre: GENRES } }));
			// `pl1` is the signed-in user's. `pl2` and `pl3` are another user's,
			// public and private: Navidrome 0.64.2 lists both to an administrator,
			// and a private one of another's to nobody else.
			case 'getPlaylists':
				return send(
					ok({
						playlists: {
							playlist: [
								{ id: 'pl1', name: 'Mock Playlist', songCount: 2, duration: 360, owner: state.username, public: state.playlistPublic },
								{ id: 'pl2', name: 'Their Public Playlist', songCount: 1, duration: 180, owner: 'seconduser', public: true },
								{ id: 'pl3', name: 'Their Private Playlist', songCount: 1, duration: 180, owner: 'seconduser', public: false },
								...[...state.smart].map(([id, entry]) => ({
									id,
									name: entry.name,
									songCount: state.smartSongs.length,
									duration: 180 * state.smartSongs.length,
									owner: entry.owner ?? state.username,
									public: entry.public,
									readonly: true
								}))
							]
						}
					})
				);
			case 'getPlaylist': {
				if (state.smart.has(p.get('id'))) {
					const entry = state.smart.get(p.get('id'));
					const songs = state.smartSongs.map((id) => song(index(id), id.slice(-1)));
					return send(
						ok({
							playlist: { id: p.get('id'), name: entry.name, songCount: songs.length, duration: 180 * songs.length, owner: entry.owner ?? state.username, public: entry.public, readonly: true, entry: songs }
						})
					);
				}
				if (p.get('id') === 'pl2') {
					return send(ok({ playlist: { id: 'pl2', name: 'Their Public Playlist', songCount: 1, duration: 180, owner: 'seconduser', public: true, entry: [song(3, 'a')] } }));
				}
				if (p.get('id') !== 'pl1') return send(failed(70, 'Playlist not found'));
				const entry = state.playlistEntries.map((id) => {
					const s = song(index(id), id.slice(-1));
					if (!state.fakePaths) return s;
					const disc = s.discNumber ?? 0;
					const fake =
						`${s.artist}/${s.album}/` +
						(disc ? `${String(disc).padStart(2, '0')}-` : '') +
						`${String(s.track).padStart(2, '0')} - ${s.title}.${s.suffix}`;
					return { ...s, path: fake };
				});
				return send(
					ok({
						playlist: {
							id: 'pl1',
							name: 'Mock Playlist',
							songCount: entry.length + state.hiddenEntries,
							duration: 180 * entry.length,
							owner: state.playlistOwner ?? state.username,
							public: state.playlistPublic,
							entry
						}
					})
				);
			}
			// With a `playlistId`, the playlist's entries replaced by the `songId`s
			// given, in their order, as Navidrome does.
			case 'createPlaylist': {
				if (p.get('playlistId') !== 'pl1') return send(failed(70, 'Playlist not found'));
				state.playlistEntries = p.getAll('songId');
				return send(ok({}));
			}
			// Another user's playlist is refused, with the code Navidrome 0.64.2 answers.
			case 'updatePlaylist':
				// A smart playlist takes a name and public, and no change to its songs.
				if (state.smart.has(p.get('playlistId'))) {
					const entry = state.smart.get(p.get('playlistId'));
					if (p.has('songIdToAdd') || p.has('songIndexToRemove') || (entry.owner ?? state.username) !== state.username) {
						return send(failed(50, 'User is not authorized for the given operation'));
					}
					if (p.has('name')) entry.name = p.get('name');
					if (p.has('public')) entry.public = p.get('public') === 'true';
					return send(ok({}));
				}
				if (p.get('playlistId') === 'pl2' || p.get('playlistId') === 'pl3') {
					return send(failed(50, 'User is not authorized for the given operation'));
				}
				if (p.has('public')) state.playlistPublic = p.get('public') === 'true';
				state.playlistUpdates.push({ id: p.get('playlistId'), add: p.getAll('songIdToAdd'), remove: p.getAll('songIndexToRemove').map(Number) });
				return send(ok({}));
			case 'getRandomSongs':
				if (p.has('genre') || p.has('fromYear')) {
					state.alikeAsked = { genre: p.get('genre'), fromYear: p.get('fromYear'), toYear: p.get('toYear') };
					const songs = Array.from({ length: state.alikeAlbums }, (_, k) => song((20 + k) % artistCount, 'a'));
					return send(ok({ randomSongs: songs.length > 0 ? { song: songs } : {} }));
				}
				return send(ok({ randomSongs: { song: [song(1, 'a'), song(2, 'a')].filter((_, k) => inFolders(k + 1)) } }));
			case 'getUser':
				{
					const asked = p.get('username') ?? p.get('u');
					if (asked === state.username) {
						return send(
							ok({ user: { username: state.username, adminRole: state.admin, streamRole: !state.streamRoleUnreliable, downloadRole: state.downloads } })
						);
					}
					const roles = state.roles.get(asked);
					if (roles === null) return send(failed(50, 'Not authorized'));
					return send(ok({ user: { username: asked, adminRole: false, streamRole: !state.streamRoleUnreliable, ...roles } }));
				}
			case 'download': {
				// An album's ZIP as Navidrome sends it, without a length; a refusal is
				// a 200 with the error envelope, as Navidrome answers one (0.64.2).
				const id = p.get('id') ?? '';
				state.downloadsAsked.push(id);
				if (!state.downloads) return send(failed(50, 'downloads are disabled'));
				const i = index(id);
				if (state.missing.has(id) || !(i >= 0 && i < artistCount)) return send(failed(70, 'data not found'));
				res.setHeader('content-type', 'application/zip');
				res.setHeader('content-disposition', `attachment; filename="Album ${i}.zip"`);
				if (state.holdDownloads) {
					res.write(EMPTY_ZIP.subarray(0, 4));
					state.heldDownloads.push({ end: () => res.end(EMPTY_ZIP.subarray(4)) });
					return;
				}
				return res.end(EMPTY_ZIP);
			}
			case 'getCoverArt': {
				// Navidrome names a song's cover `mf-` and the song's id. The
				// mock's songs carry their album's cover, which is the id its
				// colours and types are kept under.
				const asked = p.get('id') ?? '';
				const own = /^mf-(s\d+([ab]))(?:_[0-9a-f]+)?$/.exec(asked);
				const id = own ? song(index(own[1].slice(1)), own[2]).coverArt : asked;
				if (id === 'html') {
					res.setHeader('content-type', 'text/html');
					return res.end('<script>parent.stolen = document.cookie</script>');
				}
				res.setHeader('content-type', state.coverTypes.get(id) ?? 'image/png');
				const cover = state.coverColors.has(id) ? solidPng(state.coverColors.get(id)) : PNG;
				return res.end(state.coverPadding ? Buffer.concat([cover, Buffer.alloc(state.coverPadding)]) : cover);
			}
			case 'stream': {
				// An account `getUser` says may not stream is refused, as Navidrome
				// does; Gonic says so of everyone and plays for everyone.
				if (!state.streamRoleUnreliable && state.roles.get(p.get('u') ?? '')?.streamRole === false) {
					return send(failed(50, 'User is not authorized for the given operation'));
				}
				// A check's own answer, for a stream that fails: true when it has answered.
				if (state.onStream?.(p.get('id'), req, res)) return;
				// A function is called for each request, with the song's id: a body that
				// differs from one read to the next, or from one song to the next.
				const audio = state.audio?.body;
				const body = typeof audio === 'function' ? audio(p.get('id')) : (audio ?? Buffer.alloc(1000, 7));
				const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
				res.setHeader('content-type', state.audio?.type ?? 'audio/flac');
				if (state.ignoreRange) {
					if (state.estimateOff) {
						if (p.get('estimateContentLength') !== 'true') return res.end(body);
						res.setHeader('content-length', body.length + 64);
						return res.write(body, () => res.socket?.destroy());
					}
					res.setHeader('content-length', body.length);
					if (state.streamSlowMs > 0) {
						const half = Math.floor(body.length / 2);
						res.write(body.subarray(0, half));
						return setTimeout(() => res.end(body.subarray(half)), state.streamSlowMs);
					}
					return res.end(body);
				}
				res.setHeader('accept-ranges', 'bytes');
				if (!range) return res.end(body);
				const start = Number(range[1]);
				const end = range[2] ? Number(range[2]) : body.length - 1;
				res.statusCode = 206;
				res.setHeader('content-range', `bytes ${start}-${end}/${body.length}`);
				return res.end(body.subarray(start, end + 1));
			}
			case 'deletePlaylist':
				state.smart.delete(p.get('id'));
				return send(ok({}));
			default:
				return send(ok({}));
		}
	};

	const server = await listen((req, res) => {
		const method = new URL(req.url, 'http://mock').pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
		calls.hit(method);
		const url = new URL(req.url, 'http://mock');
		if (!url.pathname.startsWith('/rest/')) {
			let body = '';
			req.on('data', (chunk) => (body += chunk));
			req.on('end', () => native(req, res, url, body));
			return;
		}
		let form = '';
		req.on('data', (chunk) => (form += chunk));
		req.on('end', () => {
			if (state.stalled.has(method)) {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.write('{"subsonic-response":');
				return;
			}
			const delay = state.delays.get(method) ?? 0;
			if (delay > 0) setTimeout(() => respond(req, res, form), delay);
			else respond(req, res, form);
		});
	});

	return { ...server, calls, state, LISTENBRAINZ_TOKEN };
}

/**
 * A Jellyfin server with three album artists and two artists that only appear
 * on tracks. `Artist B` is album artist of two albums.
 */
export async function startJellyfin({ quickConnect = false } = {}) {
	const calls = counter();
	const artists = [
		{ Id: 'a1', Name: 'Artist A', Type: 'MusicArtist', ImageTags: {} },
		{ Id: 'a2', Name: 'Artist B', Type: 'MusicArtist', ImageTags: {} },
		{ Id: 'g1', Name: 'Guest Singer', Type: 'MusicArtist', ImageTags: {} },
		{ Id: 'a3', Name: 'Various Artists', Type: 'MusicArtist', ImageTags: {} },
		{ Id: 'g2', Name: 'Compilation Track Artist', Type: 'MusicArtist', ImageTags: {} }
	];
	const albums = [
		{ Id: 'b1', Name: 'First', Type: 'MusicAlbum', IsFolder: true, AlbumArtists: [{ Id: 'a1', Name: 'Artist A' }] },
		{
			Id: 'b2',
			Name: 'Second',
			Type: 'MusicAlbum',
			IsFolder: true,
			AlbumArtists: [{ Id: 'a2', Name: 'Artist B' }],
			// As Jellyfin builds them from the provider ids, and one no page should link.
			ExternalUrls: [
				{ Name: 'MusicBrainz Album', Url: 'https://musicbrainz.org/release/11111111-2222-3333-4444-555555555555' },
				{ Name: 'MusicBrainz Release Group', Url: 'https://musicbrainz.org/release-group/66666666-7777-8888-9999-000000000000' },
				{ Name: 'Signed in', Url: 'https://someone:secret@elsewhere.example/' }
			]
		},
		{ Id: 'b3', Name: 'Third', Type: 'MusicAlbum', IsFolder: true, AlbumArtists: [{ Id: 'a2', Name: 'Artist B' }] },
		{ Id: 'b4', Name: 'Compilation', Type: 'MusicAlbum', IsFolder: true, AlbumArtists: [{ Id: 'a3', Name: 'Various Artists' }] }
	];
	/**
	 * The libraries, and the folders on disk under the music one: `fb` (a
	 * plain folder, "Artist B") holds the album `b2`, which holds its tracks.
	 * Each folder's ancestors are listed nearest first, ending at the server's
	 * own root, as `/Items/{id}/Ancestors` answers.
	 */
	const views = [
		{ Id: 'lib1', Name: 'Music', Type: 'CollectionFolder', CollectionType: 'music', IsFolder: true },
		{ Id: 'lib2', Name: 'Films', Type: 'CollectionFolder', CollectionType: 'movies', IsFolder: true }
	];
	const root = { Id: 'root', Name: 'Media Folders', Type: 'UserRootFolder', IsFolder: true };
	const folderB = { Id: 'fb', Name: 'Artist B', Type: 'Folder', IsFolder: true };
	const media = {
		Container: 'flac',
		Size: 1024,
		Bitrate: 1_000_000,
		MediaStreams: [{ Type: 'Audio', Codec: 'flac', BitDepth: 16, SampleRate: 44100, Channels: 2, BitRate: 1_000_000 }]
	};
	const tracks = [1, 2, 3].map((n) => ({
		Id: `t${n}`,
		Name: `Track ${n}`,
		Type: 'Audio',
		Album: 'Second',
		AlbumId: 'b2',
		AlbumArtist: 'Artist B',
		ArtistItems: [{ Id: 'a2', Name: 'Artist B' }],
		RunTimeTicks: 1_800_000_000,
		IndexNumber: n,
		MediaSources: [media]
	}));
	const trackItem = (n) => ({
		Id: `jt${n}`,
		Name: `Jellyfin Track ${n}`,
		Type: 'Audio',
		Album: 'First',
		AlbumId: 'b1',
		ArtistItems: [{ Id: 'a1', Name: 'Artist A' }],
		RunTimeTicks: 1_800_000_000,
		MediaSources: [media]
	});
	/** A two-disc album, for a smart playlist sorted by album descending. */
	const discTracks = [1, 2, 3, 4].map((n) => ({
		Id: `md${n}`,
		Name: `Disc ${n <= 2 ? 1 : 2} Track ${n <= 2 ? n : n - 2}`,
		Type: 'Audio',
		Album: 'Discs',
		AlbumId: 'b5',
		AlbumArtist: 'Artist B',
		ArtistItems: [{ Id: 'a2', Name: 'Artist B' }],
		RunTimeTicks: 1_800_000_000,
		IndexNumber: n <= 2 ? n : n - 2,
		ParentIndexNumber: n <= 2 ? 1 : 2
	}));
	/** Playlist `jpl`, in order: the entry id, and which track it is. */
	const playlist = [1, 2, 3].map((n) => ({ id: `e${n}`, track: n }));
	/**
	 * Songs the user has played: `{ Id, AlbumId, PlayCount, LastPlayedDate }`.
	 * Jellyfin keeps plays on songs only, so its albums carry none.
	 */
	/** Item ids the user has made a favourite, which every item it answers with carries in `UserData`. */
	/** `playlistPublic`: whether `jpl` is public, as a new Jellyfin playlist is. */
	/**
	 * `quickConnect`: whether Quick Connect is on, and `quickConnectApproved`
	 * whether the one request it holds (secret `qc-secret`, code `123456`) has
	 * been approved by a signed-in user.
	 */
	/**
	 * `made`: playlists made through `POST /Playlists`, by id (`jsm1`, ...):
	 * `{ name, entries: [{ id, songId }] }`, owned by this user, as a smart
	 * playlist Heddohon fills (`smartplaylists.ts`) is.
	 */
	const state = {
		audio: null,
		/** Called for `/Audio/{id}/stream` and `/Audio/{id}/universal`: `(path, req, res)`, true when it answered. */
		onStream: null,
		/** Add a two-disc album `b5` to the library listing. */
		multiDisc: false,
		/** SortName overrides by track id, as Jellyfin's own sort names. */
		sortNames: new Map(),
		played: [],
		favourites: new Set(),
		playlistPublic: true,
		quickConnect,
		quickConnectApproved: false,
		made: new Map(),
		/** The account's `EnableContentDownloading` right, as its `Policy` reports it. */
		downloads: true,
		/** Changed by tests to simulate a new Jellyfin user under the same name. */
		userId: 'u1'
	};
	let madeCount = 0;
	let entryCount = 0;
	/**
	 * The whole library as `/Items` lists it a page at a time (`forEachSong`):
	 * the first album's three tracks and the second's, each added on a date of
	 * its own, with the play count and last play `state.played` holds.
	 */
	const libraryTracks = () =>
		[trackItem(1), trackItem(2), trackItem(3), ...tracks, ...(state.multiDisc ? discTracks : [])].map((track, i) => {
			const played = state.played.find((entry) => entry.Id === track.Id);
			return {
				...track,
				...(state.sortNames.has(track.Id) ? { SortName: state.sortNames.get(track.Id) } : {}),
				DateCreated: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
				UserData: played ? { PlayCount: played.PlayCount, LastPlayedDate: played.LastPlayedDate, Played: true } : { PlayCount: 0, Played: false }
			};
		});
	const madeEntry = (entry) => ({ ...libraryTracks().find((track) => track.Id === entry.songId), PlaylistItemId: entry.id });

	/** An item as Jellyfin answers with it for this user: with its favourite state. */
	const withUserData = (item) =>
		item && typeof item === 'object' && typeof item.Id === 'string' && item.Type !== 'UserRootFolder'
			? { ...item, UserData: { ...(item.UserData ?? {}), IsFavorite: state.favourites.has(item.Id) } }
			: item;

	const server = await listen((req, res) => {
		const url = new URL(req.url, 'http://mock');
		const send = (body, status = 200) => {
			res.statusCode = status;
			res.setHeader('content-type', 'application/json');
			const decorated = Array.isArray(body?.Items) ? { ...body, Items: body.Items.map(withUserData) } : withUserData(body);
			res.end(JSON.stringify(decorated));
		};
		const types = url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes');
		calls.hit(`${req.method} ${url.pathname}${types ? ` ${types}` : ''}`);

		if (req.method === 'POST' && url.pathname === '/Users/AuthenticateByName') {
			let raw = '';
			req.on('data', (chunk) => (raw += chunk));
			req.on('end', () => {
				const body = JSON.parse(raw || '{}');
				if (body.Username !== 'jfuser' || body.Pw !== 'jfpass') return send({}, 401);
				send({ AccessToken: 'jf-token', User: { Id: state.userId, Name: 'jfuser' } });
			});
			return;
		}
		// A track's stream or transcode: `{ type, body }` for a check that has to stay on a track.
		if (/^\/Audio\/[^/]+\/(stream|universal)$/.test(url.pathname)) {
			if (state.onStream?.(url.pathname, req, res)) return;
			if (state.audio) {
				res.setHeader('content-type', state.audio.type);
				return res.end(state.audio.body);
			}
		}
		if (url.pathname === '/QuickConnect/Enabled') return send(state.quickConnect);
		if (state.quickConnect && req.method === 'POST' && url.pathname === '/QuickConnect/Initiate') {
			return send({ Secret: 'qc-secret', Code: '123456' });
		}
		if (state.quickConnect && url.pathname === '/QuickConnect/Connect') {
			return url.searchParams.get('secret') === 'qc-secret' ? send({ Authenticated: state.quickConnectApproved }) : send({}, 404);
		}
		if (state.quickConnect && req.method === 'POST' && url.pathname === '/Users/AuthenticateWithQuickConnect') {
			return state.quickConnectApproved
				? send({ AccessToken: 'jf-token', User: { Id: state.userId, Name: 'jfuser' } })
				: send({}, 400);
		}
		// Favourites, by the route Heddohon uses: POST adds, DELETE removes, and
		// the answer is the item's user data.
		const favourite = /^\/Users\/u1\/FavoriteItems\/([^/]+)$/.exec(url.pathname);
		if (favourite && (req.method === 'POST' || req.method === 'DELETE')) {
			if (req.method === 'POST') state.favourites.add(favourite[1]);
			else state.favourites.delete(favourite[1]);
			return send({ IsFavorite: state.favourites.has(favourite[1]), ItemId: favourite[1] });
		}
		// The favourites of one kind, as the favourites page and "play favourites" ask.
		if (url.pathname === '/Items' && url.searchParams.get('Filters') === 'IsFavorite') {
			const pool = { Audio: tracks, MusicAlbum: albums, MusicArtist: artists }[types] ?? [];
			return send({ Items: pool.filter((entry) => state.favourites.has(entry.Id)) });
		}
		// The tracks an artist is on: Guest Singer sings on one of Artist B's.
		if (url.pathname === '/Items' && types === 'Audio' && url.searchParams.get('ArtistIds') === 'g1') {
			return send({ Items: [{ ...tracks[1], ArtistItems: [...tracks[1].ArtistItems, { Id: 'g1', Name: 'Guest Singer' }] }] });
		}
		// An album's tracks, as the album page asks for them.
		if (url.pathname === '/Items' && types === 'Audio' && url.searchParams.get('ParentId')) {
			const all = [trackItem(1), trackItem(2), trackItem(3), ...tracks, ...(state.multiDisc ? discTracks : [])];
			return send({ Items: all.filter((track) => track.AlbumId === url.searchParams.get('ParentId')) });
		}
		if (url.pathname === '/UserViews') return send({ Items: views });
		if (url.pathname === '/Items/lib1') return send(views[0]);
		if (url.pathname === '/Items/fb') return send(folderB);
		if (url.pathname === '/Items/t1') return send({ ...tracks[0], IsFolder: false });
		if (url.pathname === '/Items/fb/Ancestors') return send([views[0], root]);
		if (url.pathname === '/Items/b2/Ancestors') return send([folderB, views[0], root]);
		// A folder's children, which the album page also asks for, by type.
		const parent = url.searchParams.get('ParentId');
		if (url.pathname === '/Items' && parent && !types) {
			const children = { lib1: [folderB], fb: [albums[1]], b2: tracks.map((track) => ({ ...track, IsFolder: false })) };
			return send({ Items: children[parent] ?? [] });
		}
		if (url.pathname === '/Users/u1') return send({ Id: 'u1', Name: 'jfuser', Policy: { IsAdministrator: false, EnableContentDownloading: state.downloads } });
		if (url.pathname === '/Items' && types === 'MusicArtist') return send({ Items: artists });
		if (url.pathname === '/Items' && types === 'Audio' && url.searchParams.get('Filters') === 'IsPlayed') {
			const key = url.searchParams.get('SortBy') === 'PlayCount' ? 'PlayCount' : 'LastPlayedDate';
			const items = state.played
				.map(({ Id, AlbumId, PlayCount, LastPlayedDate }) => ({
					...tracks.find((track) => track.Id === Id),
					Id,
					Type: 'Audio',
					AlbumId,
					UserData: { PlayCount, LastPlayedDate, Played: true }
				}))
				.sort((a, b) => (a.UserData[key] < b.UserData[key] ? 1 : a.UserData[key] > b.UserData[key] ? -1 : 0));
			return send({ Items: items });
		}
		if (url.pathname === '/Items' && types === 'MusicAlbum') return send({ Items: albums });
		// An instant mix of the first album or of one of its tracks, and those
		// tracks by id; any other item has no mix.
		if (/^\/Items\/(b1|t[123])\/InstantMix$/.test(url.pathname)) return send({ Items: tracks });
		if (/^\/Items\/[^/]+\/InstantMix$/.test(url.pathname)) return send({ Items: [] });
		if (url.pathname === '/Items' && url.searchParams.get('Ids')) {
			const ids = url.searchParams.get('Ids').split(',');
			return send({ Items: [...tracks, ...albums].filter((item) => ids.includes(item.Id)) });
		}
		// A playlist of three tracks, each entry with an id of its own, which is
		// what Jellyfin moves and removes entries by.
		// The playlists: `jpl` this user's, `jother` another user's public one.
		// Jellyfin 12.1.0 says whose a playlist is only by answering its owner
		// on `/Playlists/{id}/Users` and anyone else with 403.
		if (url.pathname === '/Items' && types === 'Playlist') {
			const made = [...state.made].map(([Id, list]) => ({ Id, Name: list.name, Type: 'Playlist', ChildCount: list.entries.length }));
			return send({ Items: [{ Id: 'jpl', Name: 'Jellyfin Playlist', Type: 'Playlist' }, { Id: 'jother', Name: 'Their Playlist', Type: 'Playlist' }, ...made] });
		}
		if (req.method === 'POST' && url.pathname === '/Playlists') {
			let raw = '';
			req.on('data', (chunk) => (raw += chunk));
			req.on('end', () => {
				const sent = JSON.parse(raw || '{}');
				const Id = `jsm${++madeCount}`;
				state.made.set(Id, { name: sent.Name, entries: (sent.Ids ?? []).map((songId) => ({ id: `m${++entryCount}`, songId })) });
				send({ Id });
			});
			return;
		}
		const madeAt = /^\/(?:Playlists|Items)\/(jsm\d+)(\/.*)?$/.exec(url.pathname);
		if (madeAt) {
			const list = state.made.get(madeAt[1]);
			const rest = madeAt[2] ?? '';
			if (!list) return send({}, 404);
			if (req.method === 'DELETE' && url.pathname.startsWith('/Items/') && !rest) {
				state.made.delete(madeAt[1]);
				res.statusCode = 204;
				return res.end();
			}
			if (url.pathname.startsWith('/Items/') && !rest) return send({ Id: madeAt[1], Name: list.name, Type: 'Playlist', ChildCount: list.entries.length });
			if (req.method === 'GET' && rest === '/Users') return send([]);
			if (req.method === 'GET' && !rest) return send({ OpenAccess: false, Shares: [] });
			if (rest === '/Items' && req.method === 'GET') return send({ Items: list.entries.map(madeEntry) });
			if (rest === '/Items' && req.method === 'POST') {
				for (const songId of (url.searchParams.get('ids') ?? '').split(',').filter(Boolean)) list.entries.push({ id: `m${++entryCount}`, songId });
				res.statusCode = 204;
				return res.end();
			}
			if (rest === '/Items' && req.method === 'DELETE') {
				const gone = new Set((url.searchParams.get('entryIds') ?? '').split(','));
				list.entries = list.entries.filter((entry) => !gone.has(entry.id));
				res.statusCode = 204;
				return res.end();
			}
			return send({}, 404);
		}
		// The whole library, a page at a time, as `forEachSong` reads it.
		if (url.pathname === '/Items' && types === 'Audio' && url.searchParams.get('Recursive') === 'true' && url.searchParams.has('StartIndex') && url.searchParams.get('SortBy') === 'SortName') {
			const start = Number(url.searchParams.get('StartIndex'));
			const limit = Number(url.searchParams.get('Limit') ?? 1000);
			return send({ Items: libraryTracks().slice(start, start + limit) });
		}
		if (url.pathname === '/Items/jother') return send({ Id: 'jother', Name: 'Their Playlist', Type: 'Playlist' });
		if (req.method === 'GET' && url.pathname === '/Playlists/jpl/Users') return send([]);
		if (req.method === 'GET' && url.pathname === '/Playlists/jother/Items') return send({ Items: [trackItem(1)] });
		if (req.method === 'GET' && url.pathname === '/Playlists/jother') return send({ OpenAccess: true, Shares: [] });
		if (url.pathname.startsWith('/Playlists/jother')) return send({}, 403);
		if (req.method === 'GET' && url.pathname === '/Playlists/jpl') return send({ OpenAccess: state.playlistPublic, Shares: [] });
		if (req.method === 'POST' && url.pathname === '/Playlists/jpl') {
			let raw = '';
			req.on('data', (chunk) => (raw += chunk));
			req.on('end', () => {
				const sent = JSON.parse(raw || '{}');
				if (typeof sent.IsPublic === 'boolean') state.playlistPublic = sent.IsPublic;
				res.statusCode = 204;
				res.end();
			});
			return;
		}
		if (url.pathname === '/Items/jpl') return send({ Id: 'jpl', Name: 'Jellyfin Playlist', Type: 'Playlist' });
		// Artists and albums by id, each with its type, as the adapter checks it.
		const item = [...artists, ...albums].find((entry) => url.pathname === `/Items/${entry.Id}`);
		if (req.method === 'GET' && item) return send(item);
		if (req.method === 'GET' && url.pathname === '/Playlists/jpl/Items') {
			return send({ Items: playlist.map((entry) => ({ ...trackItem(entry.track), PlaylistItemId: entry.id })) });
		}
		const moveTo = /^\/Playlists\/jpl\/Items\/([^/]+)\/Move\/(\d+)$/.exec(url.pathname);
		if (req.method === 'POST' && moveTo) {
			const from = playlist.findIndex((entry) => entry.id === moveTo[1]);
			if (from < 0) return send({}, 404);
			const [moved] = playlist.splice(from, 1);
			playlist.splice(Number(moveTo[2]), 0, moved);
			res.statusCode = 204;
			return res.end();
		}
		if (url.pathname === '/Items') return send({ Items: [] });
		return send({}, 404);
	});

	return { ...server, calls, state };
}

/** The correction the mock AutoEq serves for the Sennheiser HD 650, as AutoEq writes it. */
export const HD650_PARAMETRIC = `Preamp: -6.1 dB
Filter 1: ON LSC Fc 105 Hz Gain 6.4 dB Q 0.70
Filter 2: ON PK Fc 8800 Hz Gain 5.1 dB Q 1.42
Filter 3: ON PK Fc 118 Hz Gain -3.1 dB Q 0.50
Filter 4: OFF PK Fc 37 Hz Gain 0.7 dB Q 3.96
Filter 5: ON HSC Fc 10000 Hz Gain -2.1 dB Q 0.70
`;

/**
 * The `results` directory of AutoEq: `INDEX.md`, answered with an ETag and a
 * 304 for a request that names it, and the ParametricEQ.txt of one profile.
 * The index lists a profile whose file is missing and one whose path climbs
 * out of the directory. `calls` counts `index`, `index304` and `profile`.
 */
export async function startAutoEq() {
	const calls = counter();
	const state = { etag: '"v1"', down: false };
	const index = () => `# Index
This is a list of all equalization profiles.

- [Sennheiser HD 650](./oratory1990/over-ear/Sennheiser%20HD%20650) by oratory1990
- [Sennheiser HD 650](./crinacle/GRAS%2043AG-7%20over-ear/Sennheiser%20HD%20650) by crinacle on GRAS 43AG-7
- [Sennheiser HD 650 (2020)](./crinacle/GRAS%2043AG-7%20over-ear/Sennheiser%20HD%20650%20(2020)) by crinacle on GRAS 43AG-7
- [1MORE Aero (ANC Off)](./HypetheSonics/GRAS%20RA0045%20in-ear/1MORE%20Aero%20(ANC%20Off)) by HypetheSonics on GRAS RA0045
- [Climber](./../../secret/Climber) by nobody
- [${'](./'.repeat(100_000)}
`;
	const server = await listen((req, res) => {
		const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
		if (state.down) {
			res.statusCode = 503;
			return res.end();
		}
		if (path === '/results/INDEX.md') {
			res.setHeader('etag', state.etag);
			if (req.headers['if-none-match'] === state.etag) {
				calls.hit('index304');
				res.statusCode = 304;
				return res.end();
			}
			calls.hit('index');
			res.setHeader('content-type', 'text/plain; charset=utf-8');
			return res.end(index());
		}
		calls.hit('profile');
		if (path === '/results/oratory1990/over-ear/Sennheiser HD 650/Sennheiser HD 650 ParametricEQ.txt') {
			res.setHeader('content-type', 'text/plain; charset=utf-8');
			return res.end(HD650_PARAMETRIC);
		}
		res.statusCode = 404;
		res.end('404: Not Found');
	});
	return { ...server, url: `${server.url}/results`, calls, state };
}

/**
 * A host that radio stations live on. `/live` is an audio stream (`state.audio`,
 * as `{ type, body }`, 2000 bytes of `audio/mpeg` unless set), `/moved` redirects
 * to it, `/list.m3u` and `/list.pls` are playlists that name it, `/hls.m3u8` is
 * an HLS playlist, `/page` is a web page, and `/loop` redirects to itself.
 * `calls` counts each path.
 */
export async function startStationHost() {
	const calls = counter();
	const state = { audio: null };
	const server = await listen((req, res) => {
		const { pathname } = new URL(req.url, 'http://x');
		calls.hit(pathname);
		const live = `http://${req.headers.host}/live`;
		switch (pathname) {
			case '/live': {
				res.setHeader('content-type', state.audio?.type ?? 'audio/mpeg');
				return res.end(state.audio?.body ?? Buffer.alloc(2000, 7));
			}
			case '/moved':
				res.statusCode = 302;
				res.setHeader('location', '/live');
				return res.end();
			case '/loop':
				res.statusCode = 302;
				res.setHeader('location', '/loop');
				return res.end();
			case '/list.m3u':
				res.setHeader('content-type', 'audio/x-mpegurl');
				return res.end(`#EXTM3U\n#EXTINF:-1,Mock station\n${live}\n`);
			case '/list.pls':
				res.setHeader('content-type', 'audio/x-scpls');
				return res.end(`[playlist]\nNumberOfEntries=1\nFile1=${live}\nTitle1=Mock station\n`);
			case '/hls.m3u8':
				res.setHeader('content-type', 'audio/x-mpegurl');
				return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment0.aac\n');
			case '/page':
				res.setHeader('content-type', 'text/html');
				return res.end('<html><body>secret</body></html>');
			default:
				res.statusCode = 404;
				return res.end();
		}
	});
	return { ...server, calls, state };
}

/** The one webhook and the one user token the mock below knows. */
export const OUTSIDE = {
	webhook: '/api/webhooks/123456789012345678/' + 'w'.repeat(68),
	listenBrainzToken: '0b6a6f3e-1111-4222-8333-444455556666'
};

/**
 * Discord and ListenBrainz, as far as `integrations.ts` asks of them: a
 * webhook that can be read and posted to, and a user token that can be checked
 * and scrobbled with. `posts` holds what was posted, in order, as
 * `{ to: 'discord' | 'listenbrainz', body }`, and for a Discord post sent as a
 * form, the `files` that came with it as `{ filename, type, bytes }`.
 */
export async function startOutside() {
	const calls = counter();
	/** `webhookGone` answers the webhook with 404, as Discord does once it is deleted. */
	const state = { webhookGone: false };
	const posts = [];
	const server = await listen((req, res) => {
		const url = new URL(req.url, 'http://x');
		const send = (body, status = 200) => {
			res.statusCode = status;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(body));
		};
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => {
			calls.hit(`${req.method} ${url.pathname}`);
			const whole = Buffer.concat(chunks);
			let raw = whole.toString('utf8');
			const files = [];
			// A form: `payload_json` is the message, and every other part is a file.
			const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(req.headers['content-type'] ?? '')?.[1];
			if (boundary) {
				for (const part of whole.toString('latin1').split(`--${boundary}`).slice(1, -1)) {
					const [head, ...rest] = part.split('\r\n\r\n');
					const content = rest.join('\r\n\r\n').replace(/\r\n$/, '');
					const filename = /filename="([^"]*)"/.exec(head)?.[1];
					if (/name="payload_json"/.test(head)) raw = Buffer.from(content, 'latin1').toString('utf8');
					else files.push({ filename, type: /content-type: (.+)/i.exec(head)?.[1]?.trim(), bytes: Buffer.from(content, 'latin1') });
				}
			}
			const token = req.headers.authorization === `Token ${OUTSIDE.listenBrainzToken}`;
			if (url.pathname.startsWith('/api/webhooks/')) {
				if (url.pathname !== OUTSIDE.webhook || state.webhookGone) return send({ message: 'Unknown Webhook', code: 10015 }, 404);
				if (req.method === 'GET') return send({ id: '123456789012345678', name: 'Now playing' });
				posts.push({ to: 'discord', body: JSON.parse(raw), files });
				res.statusCode = 204;
				return res.end();
			}
			if (url.pathname === '/1/validate-token') {
				return send(token ? { code: 200, message: 'Token valid.', valid: true, user_name: 'listener' } : { code: 200, message: 'Token invalid.', valid: false });
			}
			if (url.pathname === '/1/submit-listens' && req.method === 'POST') {
				if (!token) return send({ code: 401, error: 'Invalid authorization token.' }, 401);
				posts.push({ to: 'listenbrainz', body: JSON.parse(raw) });
				return send({ status: 'ok' });
			}
			send({}, 404);
		});
	});
	return { ...server, calls, state, posts };
}

/**
 * MusicBrainz, for the "New releases" shelf: an artist search that knows
 * Artist 0003, and the release groups of that artist and of Artist 0000 (whose
 * MusicBrainz id the Subsonic mock gives). `requests` holds each request's
 * path, time and user agent.
 */
export async function startMusicBrainz() {
	const requests = [];
	const day = (offset) => new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	const group = (id, title, date, type = 'Album', secondary = []) => ({
		id,
		title,
		'first-release-date': date,
		'primary-type': type,
		'secondary-types': secondary
	});
	const groups = {
		'b09c8a50-7bfa-434f-a2cf-f9bf9f6f91a5': () => [
			group('a10c0000-0000-4000-8000-000000000001', 'Fresh Start', day(-20)),
			// In the library already, live, and old.
			group('a10c0000-0000-4000-8000-000000000002', 'Album 0', day(-5)),
			group('a10c0000-0000-4000-8000-000000000003', 'Live at Home', day(-3), 'Album', ['Live']),
			group('a10c0000-0000-4000-8000-000000000004', 'Debut', '2001-05-01'),
			// Not a MusicBrainz id, so not one for the shelf's link.
			group('rg-not-an-id', 'Not An Id', day(-1))
		],
		'33333333-3333-4333-8333-333333333333': () => [
			group('33333333-3333-4333-8333-000000000001', 'Next One', day(40), 'EP'),
			group('33333333-3333-4333-8333-000000000002', 'A Single', day(-2), 'Single')
		]
	};
	const server = await listen((req, res) => {
		const url = new URL(req.url, 'http://x');
		requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), at: Date.now(), agent: req.headers['user-agent'] });
		res.setHeader('content-type', 'application/json');
		if (url.pathname === '/ws/2/artist') {
			const known = url.searchParams.get('query') === 'artist:"Artist 0003"';
			return res.end(
				JSON.stringify({
					artists: known
						? [
								{ id: '33333333-3333-4333-8333-333333333333', name: 'Artist 0003', score: 100 },
								{ id: '44444444-4444-4444-8444-444444444444', name: 'Artist 0003 Tribute', score: 80 }
							]
						: []
				})
			);
		}
		if (url.pathname === '/ws/2/release-group') {
			const artist = url.searchParams.get('artist') ?? '';
			const listed = Object.hasOwn(groups, artist) ? groups[artist]() : [];
			return res.end(JSON.stringify({ 'release-group-count': listed.length, 'release-groups': listed }));
		}
		res.statusCode = 404;
		res.end('{}');
	});
	return { url: server.url, requests, close: server.close };
}

/**
 * A WAV of `seconds` of silence, 8 kHz mono 8-bit, which a browser decodes and
 * plays: for `state.audio`, where a check needs `timeupdate` to fire (the
 * stream's body is not audio otherwise), and for `npm run dev:mock`.
 */
/**
 * A sine of `seconds` at `amplitude` (0 to 1) of full scale and `frequency`
 * (440Hz unless given, under 4000Hz), as 8-bit WAV: audio with a level and a
 * pitch, for sound analysis to measure.
 */
export function toneWav(seconds, amplitude, frequency = 440) {
	const wav = silentWav(seconds);
	for (let i = 0; i < 8000 * seconds; i++) {
		wav[44 + i] = Math.round(128 + 127 * amplitude * Math.sin((2 * Math.PI * frequency * i) / 8000));
	}
	return wav;
}

export function silentWav(seconds) {
	const rate = 8000;
	const data = rate * seconds;
	const wav = Buffer.alloc(44 + data, 128);
	wav.write('RIFF', 0);
	wav.writeUInt32LE(36 + data, 4);
	wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate, 28);
	wav.writeUInt16LE(1, 32);
	wav.writeUInt16LE(8, 34);
	wav.write('data', 36);
	wav.writeUInt32LE(data, 40);
	return wav;
}
