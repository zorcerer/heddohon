/**
 * The browsers of one account that have the player open, and the commands one
 * sends to another: pause the desktop from the phone, or move the phone's
 * queue to the desktop.
 *
 * Each browser holds a server-sent events stream open (`/api/remote/events`),
 * which makes it a peer and is how commands reach it. The registry is in this
 * process's memory. A restart drops every stream and the browsers reconnect.
 * With several processes behind a load balancer, a browser sees only the peers
 * on its own process.
 *
 * A command goes only to a peer of the same account, and a report of what a
 * peer plays is taken only from the session that opened its stream.
 *
 * The one thing that crosses accounts is in `listening.ts`: what an account
 * that chose to be shown is playing, sent down every stream.
 *
 * Beside the browsers are the account's other apps, where the Navidrome
 * plugin reports what they play (`plugin.ts`): Symfonium on a phone, say. An
 * app is shown to the account's own browsers, which can pick its track up. It
 * takes no command: Navidrome has no way to send one to a client.
 */
import { randomUUID } from 'node:crypto';

/** What a browser says it is playing, shown to the account's other browsers. */
export interface RemoteState {
	songId: string;
	title: string;
	artist: string | null;
	coverArt: string | null;
	/** The album and its id, for a link to it where the track is shown to other accounts; see `listening.ts`. */
	album: string | null;
	albumId: string | null;
	/** Seconds, as of `at`. */
	position: number;
	duration: number;
	playing: boolean;
	volume: number;
	/** Epoch millis the report arrived, set here rather than trusted. */
	at: number;
}

export interface RemotePeer {
	id: string;
	/** "Firefox on Linux", from the stream request's user agent; see `deviceLabel`. */
	device: string | null;
	/** Epoch millis the stream opened, which tells two browsers of one kind apart. */
	since: number;
	/** Null until the browser has something to play. */
	state: RemoteState | null;
}

/** Another app playing as the account, as the account's browsers are sent it. */
export interface RemoteApp {
	/** Made here from Navidrome's id for the player, which is not sent. */
	id: string;
	/** The client's name as it gives it to Navidrome ("Symfonium"), cleaned, or null. */
	name: string | null;
	state: RemoteState;
	/**
	 * Whether the app says where it is in the track. Most only say that a
	 * track started, and `position` is then where it would be had it played
	 * without a pause since.
	 */
	exact: boolean;
}

export type RemoteCommand =
	| { type: 'toggle' | 'play' | 'pause' | 'next' | 'previous' }
	| { type: 'seek'; position: number }
	| { type: 'volume'; volume: number }
	/** Plays these tracks from `index`, at `position`, paused unless `playing`. */
	| { type: 'transfer'; ids: string[]; index: number; position: number; playing: boolean }
	/** Asks the peer to send its own queue to `to` with `transfer`, and pause. */
	| { type: 'handoff'; to: string };

interface Peer extends RemotePeer {
	accountId: string;
	/** The session that opened the stream; see `sessionHandle`. */
	session: string;
	send(event: string, data: unknown): void;
}

/**
 * Peers one account may hold, one per open tab. An account has at most 50
 * sessions. 20 bounds a script that opens streams in a loop.
 */
const MAX_PEERS_PER_ACCOUNT = 20;

const accounts = new Map<string, Map<string, Peer>>();

interface App extends RemoteApp {
	/** Whether the account lets the other accounts see what its apps play; see `listening.ts`. */
	shared: boolean;
	/** Ends the entry when no report says the app stopped. */
	expiry: ReturnType<typeof setTimeout>;
}

/** Apps held for one account, the one longest unheard dropped first. A listener has a phone, a desktop client and a speaker. */
const MAX_APPS_PER_ACCOUNT = 8;

/**
 * How far a playing browser's progress report may be from where the last
 * announced state puts it before the peer list is sent again, in seconds. The
 * report arrives every 5 seconds, and clients already move the position on
 * from `at`; a seek is outside this.
 */
const PROGRESS_TOLERANCE_S = 3;

/**
 * How long past the end of its track a playing app is held. Navidrome reports
 * a session expired 5 seconds past the end; this is for a report that never
 * comes, with the plugin stopped or this server restarted in between.
 */
const APP_GRACE_MS = 20_000;
/** How long a paused app is held, which is how long Navidrome holds one. */
const APP_PAUSED_MS = 30 * 60_000;

/** By account, then by Navidrome's id for the player. Held whether or not a browser of the account is connected. */
const apps = new Map<string, Map<string, App>>();

/**
 * Told the account whenever what its browsers play may have changed: a report,
 * or a stream closing. `listening.ts` sets it, to keep what an account shows
 * the others current. A hook, so this module does not import that one.
 */
let watcher: ((accountId: string) => void) | null = null;

export function watch(changed: (accountId: string) => void): void {
	watcher = changed;
}

function view(peer: Peer): RemotePeer {
	return { id: peer.id, device: peer.device, since: peer.since, state: peer.state };
}

/** Tells every peer of the account who else is there, and what each is playing. */
function announce(accountId: string): void {
	const peers = accounts.get(accountId);
	if (!peers) return;
	const list = [...peers.values()].map(view);
	const others = appsOf(accountId);
	// The server's clock goes with the list, so a browser can work out how far a
	// playing peer has got since its report, whatever its own clock says.
	const now = Date.now();
	for (const peer of peers.values()) peer.send('peers', { now, peers: list, apps: others });
}

/** The account's other apps, the most recently heard first. */
function appsOf(accountId: string): RemoteApp[] {
	return [...(apps.get(accountId)?.values() ?? [])]
		.sort((a, b) => b.state.at - a.state.at)
		.map(({ id, name, state, exact }) => ({ id, name, state, exact }));
}

function dropApp(accountId: string, player: string): boolean {
	const held = apps.get(accountId);
	const app = held?.get(player);
	if (!held || !app) return false;
	clearTimeout(app.expiry);
	held.delete(player);
	if (held.size === 0) apps.delete(accountId);
	return true;
}

/**
 * Records what another app of the account plays, as the Navidrome plugin
 * reports it, or with null that it stopped. `player` is Navidrome's id for
 * the client, and `shared` whether the account lets other accounts see it.
 * The account's browsers are told, and `listening.ts` through the watcher.
 */
export function reportApp(
	accountId: string,
	player: string,
	app: { id: string; name: string | null; state: Omit<RemoteState, 'at'>; exact: boolean; shared: boolean } | null
): void {
	const before = apps.get(accountId)?.get(player);
	if (!app) {
		if (!dropApp(accountId, player)) return;
	} else {
		if (before) clearTimeout(before.expiry);
		let held = apps.get(accountId);
		if (!held) apps.set(accountId, (held = new Map()));
		if (!before && held.size >= MAX_APPS_PER_ACCOUNT) {
			dropApp(accountId, [...held].reduce((a, b) => (a[1].state.at <= b[1].state.at ? a : b))[0]);
		}
		const state = { ...app.state, at: Date.now() };
		// A track of no known length is held as a paused app is.
		const left =
			app.state.playing && state.duration > 0
				? Math.max(0, state.duration - state.position) * 1000 + APP_GRACE_MS
				: APP_PAUSED_MS;
		const expiry = setTimeout(() => reportApp(accountId, player, null), left);
		// Not a reason to keep the process from exiting.
		expiry.unref();
		// Once an app has said where it is, it is taken to go on saying it.
		held.set(player, { id: app.id, name: app.name, state, exact: app.exact || before?.exact === true, shared: app.shared, expiry });
	}
	announce(accountId);
	watcher?.(accountId);
}

/** Whether the account has an app held. */
export function hasApps(accountId: string): boolean {
	return apps.has(accountId);
}

/** Sets whether what the account's apps play may be shown to other accounts, on the ones held now. */
export function shareApps(accountId: string, shared: boolean): void {
	const held = apps.get(accountId);
	if (!held) return;
	for (const app of held.values()) app.shared = shared;
	watcher?.(accountId);
}

/** What each app of the account that is playing, and may be shown to others, was last reported at. */
export function playingInApps(accountId: string): { peer: string; state: RemoteState }[] {
	const playing: { peer: string; state: RemoteState }[] = [];
	for (const app of apps.get(accountId)?.values() ?? []) {
		if (app.shared && app.state.playing) playing.push({ peer: `app:${app.id}`, state: app.state });
	}
	return playing;
}

/** Adds a browser whose stream has just opened. Null when the account holds as many as it may. */
export function join(
	accountId: string,
	session: string,
	device: string | null,
	send: (event: string, data: unknown) => void
): RemotePeer | null {
	let peers = accounts.get(accountId);
	if (!peers) accounts.set(accountId, (peers = new Map()));
	if (peers.size >= MAX_PEERS_PER_ACCOUNT) return null;
	const peer: Peer = { id: randomUUID(), device, since: Date.now(), state: null, accountId, session, send };
	peers.set(peer.id, peer);
	peer.send('hello', { id: peer.id });
	announce(accountId);
	return view(peer);
}

/** Removes a browser whose stream has closed. */
export function leave(accountId: string, id: string): void {
	const peers = accounts.get(accountId);
	if (!peers?.delete(id)) return;
	if (peers.size === 0) accounts.delete(accountId);
	else announce(accountId);
	watcher?.(accountId);
}

/**
 * Whether `next` only moves the position by the amount expected since
 * `previous` was reported. Everything else in the two states must match.
 */
function expectedProgress(previous: RemoteState, next: Omit<RemoteState, 'at'>, now: number): boolean {
	const same =
		previous.songId === next.songId &&
		previous.title === next.title &&
		previous.artist === next.artist &&
		previous.coverArt === next.coverArt &&
		previous.album === next.album &&
		previous.albumId === next.albumId &&
		previous.duration === next.duration &&
		previous.playing === next.playing &&
		previous.volume === next.volume;
	if (!same) return false;
	const expected = previous.position + (previous.playing && next.playing ? (now - previous.at) / 1000 : 0);
	return Math.abs(next.position - expected) <= (next.playing ? PROGRESS_TOLERANCE_S : 0.001);
}

/**
 * Records what a peer is playing, and tells the others. False when `id` is not
 * a stream this session opened.
 *
 * A progress report that continues the announced position is stored without
 * broadcasting the peer list: every browser moves that position from `at` and
 * the server clock, and the 5 second reports otherwise wake every stream.
 */
export function report(accountId: string, session: string, id: string, state: Omit<RemoteState, 'at'> | null): boolean {
	const peer = accounts.get(accountId)?.get(id);
	if (!peer || peer.session !== session) return false;
	const previous = peer.state;
	const now = Date.now();
	peer.state = state ? { ...state, at: now } : null;
	if (!previous || !state || !expectedProgress(previous, state, now)) announce(accountId);
	watcher?.(accountId);
	return true;
}

/** Whether the account has a browser with the player open. */
export function present(accountId: string): boolean {
	return accounts.has(accountId);
}

/** What each of the account's browsers that is playing has reported, with the browser's id. */
export function playingOn(accountId: string): { peer: string; state: RemoteState }[] {
	const playing: { peer: string; state: RemoteState }[] = [];
	for (const peer of accounts.get(accountId)?.values() ?? []) {
		if (peer.state?.playing) playing.push({ peer: peer.id, state: peer.state });
	}
	return playing;
}

/** Sends an event to one browser of the account. */
export function tell(accountId: string, id: string, event: string, data: unknown): void {
	accounts.get(accountId)?.get(id)?.send(event, data);
}

/** Sends an event to every browser with a stream open, with the data `dataFor` makes for its account. */
export function tellEveryone(event: string, dataFor: (accountId: string) => unknown): void {
	for (const [accountId, peers] of accounts) {
		const data = dataFor(accountId);
		for (const peer of peers.values()) peer.send(event, data);
	}
}

/** Sends a command to a peer of the account. False when there is no such peer. */
export function relay(accountId: string, to: string, command: RemoteCommand): boolean {
	const peer = accounts.get(accountId)?.get(to);
	if (!peer) return false;
	peer.send('command', command);
	return true;
}
