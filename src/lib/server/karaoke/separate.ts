/**
 * Karaoke: a song with its vocals turned down, made from the song itself.
 *
 * The vocals are found by Open-Unmix (`umxhq`, MIT licence, Zenodo record
 * 3370489, trained on MUSDB18-HQ), whose vocal model takes the magnitude
 * spectrogram of a stereo mix at 44.1kHz and answers the vocals' magnitude.
 * The model is `models/umxhq-vocals.onnx`, exported for a fixed block of
 * `BLOCK` frames and quantised to 8 bits (9MB, against 36MB at 32 bits; the
 * vocals it gives are at cosine 0.9998 to the 32-bit model's). The vocals
 * take the mix's phase, as Open-Unmix does without its optional refinement
 * (`niter=0`), and the karaoke is the mix less `1 - level` of them.
 *
 * Measured on 2026-12-08 on four 60-second excerpts of the project's test
 * library, on one core: Open-Unmix took 1.6 to 8.9 seconds an excerpt in
 * PyTorch, Demucs (htdemucs, MIT) 44 to 47 seconds, which is 1.3 times as
 * fast as the music plays. Both found 0 to 5 percent of vocals in the two
 * instrumental excerpts and 43 to 55 percent in the two sung ones. Here,
 * with the model in ONNX Runtime's WebAssembly build, a 576-frame block
 * (13.4 seconds) takes about 270ms, and the transforms below take about
 * twice that: about 16 times as fast as the music plays.
 *
 * The song is worked through in blocks, so what is held is the song and the
 * karaoke, not its spectrogram: a 4-minute song's spectrogram is 340MB. Each
 * block gives the model `CONTEXT` frames on either side of the frames it
 * keeps, since the model reads a frame with its neighbours.
 *
 * This module imports nothing, so `tests/e2e/karaoke.test.mjs` runs it
 * directly. The model runs where it is passed in (`worker.ts`).
 */

/** The sample rate the model was trained at. */
export const KARAOKE_RATE = 44100;
/** The transform's length and step, as Open-Unmix's. */
const N = 4096;
const HOP = 1024;
const HALF = N / 2;
/** Frequency bins of one frame. */
export const BINS = N / 2 + 1;
/** Frames the model takes at once; it was exported for this many. */
export const BLOCK = 576;
/** Frames of each block given only as context, on either side. */
const CONTEXT = 32;
/** Frames of each block kept. */
const CORE = BLOCK - 2 * CONTEXT;

/** Runs the model on `[1, 2, BINS, BLOCK]` magnitudes, laid out channel, bin, frame. */
export type VocalModel = (magnitudes: Float32Array) => Promise<Float32Array>;

const LOG = Math.log2(N);
const reversed = new Uint32Array(N);
for (let i = 0; i < N; i++) {
	let r = 0;
	for (let b = 0; b < LOG; b++) r |= ((i >> b) & 1) << (LOG - 1 - b);
	reversed[i] = r;
}
const cosines = new Float64Array(N / 2);
const sines = new Float64Array(N / 2);
for (let i = 0; i < N / 2; i++) {
	cosines[i] = Math.cos((2 * Math.PI * i) / N);
	sines[i] = Math.sin((2 * Math.PI * i) / N);
}
/** The periodic Hann window, as `torch.hann_window`. */
const window = Float64Array.from({ length: N }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N));

/** In place, unscaled either way. */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
	for (let i = 0; i < N; i++) {
		const j = reversed[i];
		if (j > i) {
			let t = re[i];
			re[i] = re[j];
			re[j] = t;
			t = im[i];
			im[i] = im[j];
			im[j] = t;
		}
	}
	for (let size = 2; size <= N; size <<= 1) {
		const half = size >> 1;
		const step = N / size;
		for (let start = 0; start < N; start += size) {
			for (let k = 0; k < half; k++) {
				const c = cosines[k * step];
				const s = inverse ? sines[k * step] : -sines[k * step];
				const a = start + k;
				const b = a + half;
				const tr = re[b] * c - im[b] * s;
				const ti = re[b] * s + im[b] * c;
				re[b] = re[a] - tr;
				im[b] = im[a] - ti;
				re[a] += tr;
				im[a] += ti;
			}
		}
	}
}

/**
 * The karaoke of `pcm`, interleaved 16-bit stereo at `KARAOKE_RATE`, as a
 * WAV file: the mix less `1 - level` of its vocals. `level` 0 takes the
 * vocals out as far as the model finds them, 1 leaves the song as it was.
 */
export async function karaokeOf(pcm: Int16Array, level: number, model: VocalModel): Promise<Uint8Array> {
	const length = Math.floor(pcm.length / 2);
	if (length < N) throw new Error('The song is too short for karaoke.');
	const out = new Uint8Array(44 + length * 4);
	writeHeader(out, length);
	const samples = new Int16Array(out.buffer, 44, length * 2);
	const take = 1 - Math.min(1, Math.max(0, level));

	// Frame f covers samples f * HOP - HALF to f * HOP + HALF, the song
	// reflected at either end, as `torch.stft(center=True)` does.
	const frames = 1 + Math.floor(length / HOP);
	const sample = (channel: number, i: number): number => {
		const at = i < 0 ? -i : i >= length ? 2 * (length - 1) - i : i;
		return pcm[at * 2 + channel] / 32768;
	};

	const re = new Float64Array(N);
	const im = new Float64Array(N);
	const magnitudes = new Float32Array(2 * BINS * BLOCK);
	// The kept frames' spectra, both channels, for the vocals' phase.
	const spectra = new Float32Array(CORE * BINS * 4);
	// The vocals summed over overlapping frames, from sample `base - HALF` on.
	const span = CORE * HOP + N;
	const sumL = new Float64Array(span);
	const sumR = new Float64Array(span);

	for (let first = 0; first < frames; first += CORE) {
		const last = Math.min(first + CORE, frames);
		magnitudes.fill(0);
		for (let j = 0; j < BLOCK; j++) {
			const f = first - CONTEXT + j;
			if (f < 0 || f >= frames) continue;
			// Both channels in one transform: left as the real part, right as
			// the imaginary, taken apart by the symmetry of a real signal's.
			const from = f * HOP - HALF;
			for (let n = 0; n < N; n++) {
				re[n] = sample(0, from + n) * window[n];
				im[n] = sample(1, from + n) * window[n];
			}
			fft(re, im, false);
			const kept = f >= first && f < last;
			const at = (f - first) * BINS * 4;
			for (let k = 0; k < BINS; k++) {
				const m = (N - k) % N;
				const lr = (re[k] + re[m]) / 2;
				const li = (im[k] - im[m]) / 2;
				const rr = (im[k] + im[m]) / 2;
				const ri = (re[m] - re[k]) / 2;
				magnitudes[k * BLOCK + j] = Math.hypot(lr, li);
				magnitudes[(BINS + k) * BLOCK + j] = Math.hypot(rr, ri);
				if (kept) {
					const p = at + k * 4;
					spectra[p] = lr;
					spectra[p + 1] = li;
					spectra[p + 2] = rr;
					spectra[p + 3] = ri;
				}
			}
		}

		const vocals = await model(magnitudes);

		for (let f = first; f < last; f++) {
			const j = f - first + CONTEXT;
			const at = (f - first) * BINS * 4;
			re.fill(0);
			im.fill(0);
			for (let k = 0; k < BINS; k++) {
				const p = at + k * 4;
				const lr = spectra[p];
				const li = spectra[p + 1];
				const rr = spectra[p + 2];
				const ri = spectra[p + 3];
				// The vocals' magnitude with the mix's phase.
				const ml = Math.hypot(lr, li);
				const mr = Math.hypot(rr, ri);
				const gl = ml > 1e-12 ? vocals[k * BLOCK + j] / ml : 0;
				const gr = mr > 1e-12 ? vocals[(BINS + k) * BLOCK + j] / mr : 0;
				const al = lr * gl;
				const bl = li * gl;
				const ar = rr * gr;
				const br = ri * gr;
				// Left plus i times right, each extended to its mirror image.
				if (k === 0 || k === HALF) {
					re[k] = al;
					im[k] = ar;
				} else {
					re[k] = al - br;
					im[k] = bl + ar;
					re[N - k] = al + br;
					im[N - k] = ar - bl;
				}
			}
			fft(re, im, true);
			const offset = (f - first) * HOP;
			for (let n = 0; n < N; n++) {
				const w = window[n] / N;
				sumL[offset + n] += re[n] * w;
				sumR[offset + n] += im[n] * w;
			}
		}

		// Samples no later frame reaches are done: up to frame `last`'s start,
		// or to the end of the song after the last block.
		const base = first * HOP - HALF;
		const until = last === frames ? length : last * HOP - HALF;
		for (let i = Math.max(0, base); i < until; i++) {
			const q = i + HALF;
			// The frames over sample i, and the sum of their squared windows.
			let weight = 0;
			for (let f = Math.max(0, Math.ceil((q - N + 1) / HOP)); f <= Math.min(frames - 1, Math.floor(q / HOP)); f++) {
				const w = window[q - f * HOP];
				weight += w * w;
			}
			const v = i - base;
			const vl = weight > 1e-11 ? sumL[v] / weight : 0;
			const vr = weight > 1e-11 ? sumR[v] / weight : 0;
			samples[i * 2] = clip(pcm[i * 2] - take * vl * 32768);
			samples[i * 2 + 1] = clip(pcm[i * 2 + 1] - take * vr * 32768);
		}
		// What the next block adds to.
		const done = last * HOP - first * HOP;
		sumL.copyWithin(0, done);
		sumR.copyWithin(0, done);
		sumL.fill(0, span - done);
		sumR.fill(0, span - done);
	}
	return out;
}

function clip(x: number): number {
	const r = Math.round(x);
	return r > 32767 ? 32767 : r < -32768 ? -32768 : r;
}

/** A WAV header for `length` frames of 16-bit stereo at `KARAOKE_RATE`. */
function writeHeader(out: Uint8Array, length: number): void {
	const view = new DataView(out.buffer, out.byteOffset, 44);
	const bytes = length * 4;
	const text = (at: number, s: string) => {
		for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
	};
	text(0, 'RIFF');
	view.setUint32(4, 36 + bytes, true);
	text(8, 'WAVE');
	text(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 2, true);
	view.setUint32(24, KARAOKE_RATE, true);
	view.setUint32(28, KARAOKE_RATE * 4, true);
	view.setUint16(32, 4, true);
	view.setUint16(34, 16, true);
	text(36, 'data');
	view.setUint32(40, bytes, true);
}
