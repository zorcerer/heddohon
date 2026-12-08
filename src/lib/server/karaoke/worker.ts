/**
 * Karaoke (`separate.ts`) in a worker thread (`karaoke.ts`), so the seconds of
 * arithmetic a song takes never hold up a request.
 *
 * The model runs in ONNX Runtime's WebAssembly build, on this thread alone.
 * Its native build for Node was measured too (2026-12-08): 60ms a block
 * against 270ms, but 305MB of libraries on x64, most of it for GPUs, and it
 * opens a connection to Microsoft for telemetry unless `ORT_DISABLE_TELEMETRY`
 * is set (seen with strace, a TLS connection to port 443 within 20 seconds of
 * loading a model). The WebAssembly build is one 12MB file and opens none.
 *
 * The build makes this a file of its own, `build/server/karaoke-worker.js`
 * (`serverWorker` in `vite.config.ts`); in development Node runs this file
 * with its types stripped. So it imports only by relative path, with the
 * extension, and nothing that needs the app's configuration.
 */
import { readFile } from 'node:fs/promises';
import { parentPort } from 'node:worker_threads';
import * as ort from 'onnxruntime-web';
import { decodeWhole, DecodeError } from './decode.ts';
import { BINS, BLOCK, karaokeOf } from './separate.ts';

export interface WorkerRequest {
	id: number;
	/** The song as the music server sends it, decoded here (`decode.ts`). */
	audio: ReadableStream<Uint8Array>;
	ffmpeg: string;
	level: number;
	/** The model file. */
	model: string;
}

// One thread: a second would start a worker of ONNX Runtime's own.
ort.env.wasm.numThreads = 1;
// It warns of a processor it cannot name on every start.
ort.env.logLevel = 'error';

let session: Promise<ort.InferenceSession> | null = null;

function sessionFor(path: string): Promise<ort.InferenceSession> {
	session ??= readFile(path).then((bytes) => ort.InferenceSession.create(bytes));
	session.catch(() => (session = null));
	return session;
}

parentPort?.on('message', async ({ id, audio, ffmpeg, level, model }: WorkerRequest) => {
	try {
		const pcm = await decodeWhole(audio, ffmpeg);
		const loaded = await sessionFor(model);
		const wav = await karaokeOf(pcm, level, async (magnitudes) => {
			const out = await loaded.run({ mix: new ort.Tensor('float32', magnitudes, [1, 2, BINS, BLOCK]) });
			return out.vocals.data as Float32Array;
		});
		parentPort?.postMessage({ id, wav }, [wav.buffer as ArrayBuffer]);
	} catch (err) {
		parentPort?.postMessage({ id, error: err instanceof Error ? err.message : String(err), long: err instanceof DecodeError && err.kind === 'long' });
	}
});
