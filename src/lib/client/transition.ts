/**
 * How long a crossfade between two songs lasts (issue #324): the listener's
 * setting where the two sit together, in tempo and in key, half of it where
 * they clash, and the setting as it is where either is unmeasured or its beat
 * is not clear enough to trust.
 *
 * Run as it is by `tests/e2e/transition.test.mjs`.
 */
import type { Song } from '#lib/types.ts';

/**
 * The tempo confidence a song needs before its tempo counts. Measured on 30
 * seconds of synthetic sound on 2026-11-30: beats from 72 to 170 BPM, over
 * silence or a held chord, read 8.4 to 17.5 and their tempo within 0.5 BPM; a
 * swung beat read 7.0, as half time; a held chord, white noise, a slow swell
 * and hits at random times read 1.8 to 3.7, each at a tempo it does not have.
 */
export const TEMPO_CONFIDENCE = 6;

/** Two tempos sit together within this share of each other, or of twice or half the other. */
const TEMPO_MATCH = 0.04;

/** A clash fades over this share of the setting, and never under a second. */
const CLASH = 0.5;

type Sound = NonNullable<Song['sound']>;

const trusted = (song: Pick<Song, 'sound'> | null | undefined): Sound | null =>
	song?.sound && song.sound.tempoConfidence >= TEMPO_CONFIDENCE ? song.sound : null;

/** Within 4%, or within 4% of double or half: 60 and 120 BPM share a beat. */
function tempoMatches(a: number, b: number): boolean {
	return [b, b * 2, b / 2].some((other) => Math.abs(a - other) <= TEMPO_MATCH * other);
}

/** The same key, or a fifth apart in the same mode (C major and G major or F major). */
function keyMatches(a: Sound['key'], b: Sound['key']): boolean | null {
	if (!a || !b) return null;
	if (a.minor !== b.minor) return false;
	const step = (((a.tonic - b.tonic) % 12) + 12) % 12;
	return step === 0 || step === 5 || step === 7;
}

/** Whether the two sit together, clash, or cannot be told apart (null). */
export function fit(from: Pick<Song, 'sound'> | null | undefined, to: Pick<Song, 'sound'> | null | undefined): boolean | null {
	const a = trusted(from);
	const b = trusted(to);
	if (!a || !b) return null;
	if (!tempoMatches(a.tempo, b.tempo)) return false;
	// Tempos that match and a key that cannot be read: judged by the tempo.
	return keyMatches(a.key, b.key) ?? true;
}

/** The crossfade's length in seconds, from the listener's `setting`. */
export function fadeSeconds(setting: number, from: Pick<Song, 'sound'> | null | undefined, to: Pick<Song, 'sound'> | null | undefined): number {
	return fit(from, to) === false ? Math.max(1, Math.round(setting * CLASH * 10) / 10) : setting;
}
