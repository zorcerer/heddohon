/**
 * A song's audio, as the music server sends it, to the samples karaoke works
 * on: the whole song, interleaved 16-bit stereo at `KARAOKE_RATE`.
 *
 * It runs in the karaoke worker (`worker.ts`), which is handed the music
 * server's stream, so every copy of the song made on the way (the chunks as
 * they arrive, the song put together) is the worker's and goes when the
 * worker ends. Decoded in the server's main thread, that was about 94MB of
 * garbage for a 4m41s song, which V8 collected well after the song was made:
 * a container that had made three songs held 560MB (measured 2026-12-08).
 *
 * ffmpeg runs as a child process fed through a pipe, as for sound analysis
 * (`analysis/decode.ts`). This module imports nothing of the app's
 * configuration.
 */
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { KARAOKE_RATE } from './separate.ts';

/** The longest song made into karaoke: 106MB as WAV. */
export const MAX_SECONDS = 10 * 60;
/** How long ffmpeg may take over one song. */
const DECODE_TIMEOUT_MS = 120_000;

/** Why a song gave no samples: `long`, past `MAX_SECONDS`; `failed`, anything else. */
export class DecodeError extends Error {
	readonly kind: 'long' | 'failed';
	constructor(kind: DecodeError['kind'], message: string) {
		super(message);
		this.name = 'DecodeError';
		this.kind = kind;
	}
}

/** The whole song as interleaved 16-bit stereo at `KARAOKE_RATE`. */
export function decodeWhole(audio: ReadableStream<Uint8Array>, ffmpeg: string): Promise<Int16Array> {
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
		let ended: DecodeError | null = null;
		const stop = (why: DecodeError) => {
			ended ??= why;
			child.kill('SIGKILL');
		};
		const timer = setTimeout(() => stop(new DecodeError('failed', 'ffmpeg took too long over the song.')), DECODE_TIMEOUT_MS);

		child.on('error', (err: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			input.destroy();
			fail(new DecodeError('failed', err.code === 'ENOENT' ? `No ffmpeg to decode with: "${ffmpeg}" was not found.` : `ffmpeg did not start: ${err.message}`));
		});
		child.stdin.on('error', () => undefined);
		input.on('error', (err) => stop(new DecodeError('failed', `The audio stopped arriving: ${err.message}`)));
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
			if (count > limit) return stop(new DecodeError('long', `Karaoke is made for songs up to ${MAX_SECONDS / 60} minutes.`));
			parts.push(part);
		});
		child.stderr.on('data', (chunk: Buffer) => {
			if (stderr.length < 300) stderr += chunk.toString('utf8');
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			input.destroy();
			if (ended) return fail(ended);
			if (code !== 0 || count === 0) return fail(new DecodeError('failed', stderr.trim().split('\n')[0]?.slice(0, 300) || `ffmpeg ended with code ${code}.`));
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
