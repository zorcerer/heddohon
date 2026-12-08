/**
 * Karaoke: a song with its vocals turned down, made on this server when a
 * listener asks for it and held in memory while it is played. How the vocals
 * are found is in `separate.ts`.
 *
 * The song is read with the listener's own login, as playback reads it, and
 * never transcoded. The worker (`worker.ts`) is handed the music server's
 * stream: ffmpeg decodes the whole file to stereo at 44.1kHz, the rate the
 * model was trained at (a file at another rate is resampled here, on the
 * server; `decode.ts`), and the worker answers a 16-bit WAV. Nothing is
 * written to disk.
 *
 * One song is made at a time, for the whole server: a song takes about one
 * core for a sixteenth of its length (`separate.ts`). At most `MAX_WAITING`
 * wait behind it, 2 of them an account's (the track playing and the next);
 * past that the request is refused, and the player tries again.
 *
 * Held per account and song, for 30 minutes after it was last read, and
 * dropped with the account's sessions. A WAV is 10.6MB a minute: a song is
 * refused past `MAX_SECONDS`, an account keeps its `HELD_PER_ACCOUNT` most
 * recently read, and `MAX_TOTAL_BYTES` is held in all, the least recently
 * read dropped first.
 *
 * The worker ends `WORKER_IDLE_MS` after its last song, and what it held
 * goes with it: about 95MB of its own while it lives (18MB of it the model's
 * WebAssembly memory), and every copy of the song it decoded. Playing
 * karaoke, the next song is made as each one starts, minutes apart, so the
 * worker is there only while a song is made; starting it and loading the
 * model again takes 0.1 to 0.3s. With the decode in the main thread, the
 * worker kept 5 minutes and 256MB held in all, a container that had made
 * three 4m41s songs held 560MB, against 90MB before the first (measured
 * 2026-12-08).
 */
import { resolve } from 'node:path';
import { Worker, type Transferable } from 'node:worker_threads';
import workerUrl from 'virtual:karaoke-worker';
import { log, reason } from '../log';
import { MAX_SECONDS } from './decode';

/** How much of the vocals is left in: a tenth, so a singer has a guide. */
const LEVEL = 0.1;
export { MAX_SECONDS };
const MAX_TOTAL_BYTES = 192 * 1024 * 1024;
/** The track playing and the next. */
const HELD_PER_ACCOUNT = 2;
const IDLE_MS = 30 * 60_000;
const WORKER_IDLE_MS = 30_000;
const MAX_WAITING = 4;
const MAX_WAITING_PER_ACCOUNT = 2;
/** The model, shipped in the repository and the image. */
const MODEL = resolve('models/umxhq-vocals.onnx');

/**
 * Why a song has no karaoke: `busy`, too many waiting; `long`, past
 * `MAX_SECONDS`; `failed`, the decode or the model failed.
 */
export class KaraokeError extends Error {
	readonly kind: 'busy' | 'long' | 'failed';
	constructor(kind: KaraokeError['kind'], message: string) {
		super(message);
		this.name = 'KaraokeError';
		this.kind = kind;
	}
}

interface Entry {
	account: string;
	made: Promise<Uint8Array>;
	wav: Uint8Array | null;
	usedAt: number;
}

const held = new Map<string, Entry>();
let chain: Promise<unknown> = Promise.resolve();
let waiting: Entry[] = [];

/** Drops everything held for an account; see `destroyAllSessions`. */
export function forgetKaraoke(account: string): void {
	for (const [key, entry] of held) {
		if (entry.account === account) held.delete(key);
	}
}

function sweep(): void {
	const now = Date.now();
	for (const [key, entry] of held) {
		if (entry.wav && now - entry.usedAt > IDLE_MS) held.delete(key);
	}
	// Newest first, so an account's oldest are past its count.
	const made = [...held.entries()].filter(([, entry]) => entry.wav).sort((a, b) => b[1].usedAt - a[1].usedAt);
	const kept = new Map<string, number>();
	for (const [key, entry] of made) {
		const count = (kept.get(entry.account) ?? 0) + 1;
		kept.set(entry.account, count);
		if (count > HELD_PER_ACCOUNT) held.delete(key);
	}
	let total = 0;
	for (const entry of held.values()) total += entry.wav?.byteLength ?? 0;
	for (const [key, entry] of made.reverse()) {
		if (!held.has(key)) continue;
		if (total <= MAX_TOTAL_BYTES) return;
		held.delete(key);
		total -= entry.wav!.byteLength;
	}
}

/**
 * The karaoke of `songId` for `account`, made from the audio `open` answers
 * if nothing holds it. Resolves once it is made; rejects with a
 * `KaraokeError`, or with whatever `open` throws.
 */
export function karaokeFor(
	account: string,
	songId: string,
	open: () => Promise<ReadableStream<Uint8Array>>,
	ffmpeg = 'ffmpeg'
): Promise<Uint8Array> {
	sweep();
	const key = `${account}\u0000${songId}`;
	const existing = held.get(key);
	if (existing) {
		existing.usedAt = Date.now();
		return existing.made;
	}
	if (waiting.length >= MAX_WAITING || waiting.filter((entry) => entry.account === account).length >= MAX_WAITING_PER_ACCOUNT) {
		return Promise.reject(new KaraokeError('busy', 'Karaoke is being made for other songs. Try again shortly.'));
	}

	const entry: Entry = { account, made: Promise.resolve(new Uint8Array()), wav: null, usedAt: Date.now() };
	waiting.push(entry);
	const run = chain.then(async () => separateInWorker(await open(), ffmpeg));
	chain = run.catch(() => undefined);
	entry.made = run.then(
		(wav) => {
			entry.wav = wav;
			entry.usedAt = Date.now();
			waiting = waiting.filter((other) => other !== entry);
			sweep();
			return wav;
		},
		(err) => {
			waiting = waiting.filter((other) => other !== entry);
			if (held.get(key) === entry) held.delete(key);
			log.warn('karaoke-failed', { detail: reason(err) });
			throw err;
		}
	);
	held.set(key, entry);
	return entry.made;
}

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let next = 0;
const pending = new Map<number, { done: (wav: Uint8Array) => void; fail: (err: Error) => void }>();

function started(): Worker {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = null;
	if (worker) return worker;
	const created = new Worker(workerUrl);
	// Not a reason to keep the process alive on shutdown.
	created.unref();
	created.on('message', (message: { id: number; wav?: Uint8Array; error?: string; long?: boolean }) => {
		const waiter = pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id);
		if (message.wav) waiter.done(message.wav);
		else waiter.fail(new KaraokeError(message.long ? 'long' : 'failed', message.error ?? 'The karaoke failed.'));
		if (pending.size === 0) idleTimer = setTimeout(() => void stopKaraoke(), WORKER_IDLE_MS);
	});
	const lost = (why: Error) => {
		if (worker === created) worker = null;
		for (const waiter of pending.values()) waiter.fail(why);
		pending.clear();
	};
	created.on('error', (err) => lost(new KaraokeError('failed', `The karaoke worker failed: ${err.message}`)));
	created.on('exit', (code) => lost(new KaraokeError('failed', `The karaoke worker stopped (code ${code}).`)));
	worker = created;
	return created;
}

/** The music server's stream goes to the worker, which reads it to the end or cancels it. */
function separateInWorker(audio: ReadableStream<Uint8Array>, ffmpeg: string): Promise<Uint8Array> {
	const id = ++next;
	return new Promise((done, fail) => {
		pending.set(id, { done, fail });
		started().postMessage({ id, audio, ffmpeg, level: LEVEL, model: MODEL }, [audio as unknown as Transferable]);
	});
}

/** Ends the worker, if one is running. */
export async function stopKaraoke(): Promise<void> {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = null;
	const running = worker;
	worker = null;
	await running?.terminate();
}
