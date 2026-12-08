/**
 * Karaoke: a song with its vocals turned down, made on this server when a
 * listener asks for it and held in memory while it is played. How the vocals
 * are found is in `separate.ts`.
 *
 * The song is read with the listener's own login, as playback reads it, and
 * never transcoded. ffmpeg decodes the whole file to stereo at 44.1kHz, the
 * rate the model was trained at (a file at another rate is resampled here,
 * on the server), and the worker (`worker.ts`) answers a 16-bit WAV.
 * Nothing is written to disk.
 *
 * One song is made at a time, for the whole server: a song takes about one
 * core for a sixteenth of its length (`separate.ts`). At most `MAX_WAITING`
 * wait behind it, 2 of them an account's (the track playing and the next);
 * past that the request is refused, and the player tries again.
 *
 * Held per account and song, for 30 minutes after it was last read, and
 * dropped with the account's sessions. A WAV is 10.6MB a minute: a song is
 * refused past `MAX_SECONDS`, and `MAX_TOTAL_BYTES` is held in all, the
 * least recently used dropped first. The worker ends after 5 minutes with
 * nothing to do, which gives back the model's memory (about 230MB in use).
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import workerUrl from 'virtual:karaoke-worker';
import { log, reason } from '../log';
import { KARAOKE_RATE } from './separate';

/** How much of the vocals is left in: a tenth, so a singer has a guide. */
const LEVEL = 0.1;
/** The longest song made into karaoke: 106MB as WAV. */
export const MAX_SECONDS = 10 * 60;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const IDLE_MS = 30 * 60_000;
const WORKER_IDLE_MS = 5 * 60_000;
const MAX_WAITING = 4;
const MAX_WAITING_PER_ACCOUNT = 2;
/** How long ffmpeg may take over one song. */
const DECODE_TIMEOUT_MS = 120_000;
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
	let total = 0;
	for (const entry of held.values()) total += entry.wav?.byteLength ?? 0;
	const made = [...held.entries()].filter(([, entry]) => entry.wav).sort((a, b) => a[1].usedAt - b[1].usedAt);
	for (const [key, entry] of made) {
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
	const run = chain.then(async () => {
		const pcm = await decodeWhole(await open(), ffmpeg);
		return separateInWorker(pcm);
	});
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

/** The whole song as interleaved 16-bit stereo at `KARAOKE_RATE`. */
function decodeWhole(audio: ReadableStream<Uint8Array>, ffmpeg: string): Promise<Int16Array> {
	// Floats, as the image's ffmpeg writes no other raw format (`Dockerfile`),
	// kept as 16-bit as they arrive: half the memory, and what the WAV holds.
	const args = ['-nostdin', '-v', 'error', '-i', 'pipe:0', '-vn', '-ac', '2', '-ar', String(KARAOKE_RATE), '-f', 'f32le', 'pipe:1'];
	const limit = MAX_SECONDS * KARAOKE_RATE * 2;
	return new Promise((done, fail) => {
		const child = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] });
		const input = Readable.fromWeb(audio as import('node:stream/web').ReadableStream<Uint8Array>);
		const parts: Int16Array[] = [];
		let count = 0;
		let carry = Buffer.alloc(0);
		let stderr = '';
		let ended: KaraokeError | null = null;
		const stop = (why: KaraokeError) => {
			ended ??= why;
			child.kill('SIGKILL');
		};
		const timer = setTimeout(() => stop(new KaraokeError('failed', 'ffmpeg took too long over the song.')), DECODE_TIMEOUT_MS);

		child.on('error', (err: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			input.destroy();
			fail(new KaraokeError('failed', err.code === 'ENOENT' ? `No ffmpeg to decode with: "${ffmpeg}" was not found.` : `ffmpeg did not start: ${err.message}`));
		});
		child.stdin.on('error', () => undefined);
		input.on('error', (err) => stop(new KaraokeError('failed', `The audio stopped arriving: ${err.message}`)));
		input.pipe(child.stdin);
		child.stdout.on('data', (chunk: Buffer) => {
			const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
			const whole = bytes.length - (bytes.length % 4);
			const part = new Int16Array(whole / 4);
			for (let i = 0; i < part.length; i++) {
				const x = Math.round(bytes.readFloatLE(i * 4) * 32768);
				part[i] = x > 32767 ? 32767 : x < -32768 ? -32768 : x;
			}
			carry = Buffer.from(bytes.subarray(whole));
			count += part.length;
			if (count > limit) return stop(new KaraokeError('long', `Karaoke is made for songs up to ${MAX_SECONDS / 60} minutes.`));
			parts.push(part);
		});
		child.stderr.on('data', (chunk: Buffer) => {
			if (stderr.length < 300) stderr += chunk.toString('utf8');
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			input.destroy();
			if (ended) return fail(ended);
			if (code !== 0 || count === 0) return fail(new KaraokeError('failed', stderr.trim().split('\n')[0]?.slice(0, 300) || `ffmpeg ended with code ${code}.`));
			const pcm = new Int16Array(count - (count % 2));
			let at = 0;
			for (const part of parts) {
				pcm.set(part.subarray(0, Math.min(part.length, pcm.length - at)), at);
				at += part.length;
				if (at >= pcm.length) break;
			}
			done(pcm);
		});
	});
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
	created.on('message', (message: { id: number; wav?: Uint8Array; error?: string }) => {
		const waiter = pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id);
		if (message.wav) waiter.done(message.wav);
		else waiter.fail(new KaraokeError('failed', message.error ?? 'The karaoke failed.'));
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

function separateInWorker(pcm: Int16Array): Promise<Uint8Array> {
	const id = ++next;
	return new Promise((done, fail) => {
		pending.set(id, { done, fail });
		started().postMessage({ id, pcm, level: LEVEL, model: MODEL }, [pcm.buffer as ArrayBuffer]);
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
