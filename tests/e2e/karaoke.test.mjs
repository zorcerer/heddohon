/**
 * Karaoke's transform (`src/lib/server/karaoke/separate.ts`), with stand-ins
 * for the model whose answers are known: a model that finds no vocals gives
 * the song back, and one that finds nothing but vocals, taken out whole,
 * gives silence. Both hold only if the blocks, the two channels sharing one
 * transform and the overlap-add put every sample back where it was. Then the
 * real model once, through ONNX Runtime as the worker runs it.
 *
 * It imports TypeScript, which Node strips from 22.18 on. On an older Node
 * the tests skip, saying so.
 *
 *   node --test tests/e2e/karaoke.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';

const typescript = Boolean(process.features.typescript);
const skip = typescript ? false : `Node ${process.version} does not strip TypeScript types (22.18 and later do)`;
const { karaokeOf, BINS, BLOCK, KARAOKE_RATE } = typescript ? await import('../../src/lib/server/karaoke/separate.ts') : {};

const ROOT = resolve(import.meta.dirname, '../..');

/** `seconds` of stereo: a chord on the left, noise from a fixed seed on the right. */
function song(seconds) {
	const frames = Math.round(seconds * KARAOKE_RATE);
	const pcm = new Int16Array(frames * 2);
	let seed = 7;
	for (let i = 0; i < frames; i++) {
		const t = i / KARAOKE_RATE;
		pcm[i * 2] = Math.round(8000 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 277 * t)));
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		pcm[i * 2 + 1] = Math.round(6000 * ((seed / 0x7fffffff) * 2 - 1));
	}
	return pcm;
}

const samplesOf = (wav) => new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.byteLength - 44) / 2);

function largestDifference(a, b) {
	let most = 0;
	for (let i = 0; i < a.length; i++) most = Math.max(most, Math.abs(a[i] - b[i]));
	return most;
}

describe('karaoke', { skip }, () => {
	// 30 seconds: three blocks, the last one short.
	const pcm = typescript ? song(30) : null;

	test('gives the song back where the model finds no vocals', async () => {
		const wav = await karaokeOf(pcm, 0, async () => new Float32Array(2 * BINS * BLOCK));
		assert.equal(wav.byteLength, 44 + pcm.length * 2);
		assert.equal(largestDifference(samplesOf(wav), pcm), 0);
	});

	test('takes the song out whole where the model finds only vocals', async () => {
		// The mix's own magnitudes, answered as the vocals'.
		const wav = await karaokeOf(pcm, 0, async (magnitudes) => magnitudes.slice());
		const out = samplesOf(wav);
		// Within a few steps of 16 bits, at either end as in the middle.
		assert.ok(largestDifference(out, new Int16Array(out.length)) <= 4, `largest sample left ${largestDifference(out, new Int16Array(out.length))}`);
	});

	test('leaves `level` of the vocals in', async () => {
		const wav = await karaokeOf(pcm, 0.25, async (magnitudes) => magnitudes.slice());
		const out = samplesOf(wav);
		const middle = 10 * KARAOKE_RATE * 2;
		for (const i of [middle, middle + 1, middle + 1000, middle + 1001]) {
			assert.ok(Math.abs(out[i] - pcm[i] * 0.25) <= 4, `sample ${i}: ${out[i]} against ${pcm[i] * 0.25}`);
		}
	});

	test('writes a 16-bit stereo WAV at 44.1kHz', async () => {
		const wav = await karaokeOf(pcm, 0, async () => new Float32Array(2 * BINS * BLOCK));
		const view = new DataView(wav.buffer, wav.byteOffset);
		assert.equal(Buffer.from(wav.subarray(0, 4)).toString(), 'RIFF');
		assert.equal(Buffer.from(wav.subarray(8, 12)).toString(), 'WAVE');
		assert.equal(view.getUint16(22, true), 2);
		assert.equal(view.getUint32(24, true), 44100);
		assert.equal(view.getUint16(34, true), 16);
		assert.equal(view.getUint32(40, true), pcm.length * 2);
	});

	test('refuses a song shorter than one frame', async () => {
		await assert.rejects(karaokeOf(new Int16Array(100), 0, async () => new Float32Array(2 * BINS * BLOCK)), /too short/);
	});

	test('runs the shipped model on a block', async () => {
		const ort = await import('onnxruntime-web');
		ort.env.wasm.numThreads = 1;
		ort.env.logLevel = 'error';
		const session = await ort.InferenceSession.create(readFileSync(resolve(ROOT, 'models/umxhq-vocals.onnx')));
		const short = song(5);
		const wav = await karaokeOf(short, 0.1, async (magnitudes) => {
			const out = await session.run({ mix: new ort.Tensor('float32', magnitudes, [1, 2, BINS, BLOCK]) });
			assert.deepEqual(out.vocals.dims, [1, 2, BINS, BLOCK]);
			return out.vocals.data;
		});
		const out = samplesOf(wav);
		assert.equal(out.length, short.length);
		assert.ok(out.some((x) => x !== 0));
	});
});
