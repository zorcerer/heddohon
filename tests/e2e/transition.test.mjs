/**
 * The length of each crossfade from the two songs' tempo and key (issue #324,
 * `lib/client/transition.ts`).
 *
 *   node --test tests/e2e/transition.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const typescript = Boolean(process.features.typescript);
const skip = typescript ? false : `Node ${process.version} does not strip TypeScript types (22.18 and later do)`;
const { fadeSeconds, TEMPO_CONFIDENCE } = typescript ? await import('../../src/lib/client/transition.ts') : {};

const C_MAJOR = { tonic: 0, minor: false };
const song = (tempo, key = C_MAJOR, tempoConfidence = 10) => ({ sound: { tempo, tempoConfidence, key } });

describe('a crossfade', { skip }, () => {
	test('is the whole setting between two songs close in tempo and in the same key or a fifth apart', () => {
		assert.equal(fadeSeconds(8, song(120), song(123)), 8);
		assert.equal(fadeSeconds(8, song(120), song(121, { tonic: 7, minor: false })), 8, 'C major into G major');
		assert.equal(fadeSeconds(8, song(120), song(118, { tonic: 5, minor: false })), 8, 'C major into F major');
		assert.equal(fadeSeconds(8, song(120), song(61)), 8, 'half time shares the beat');
	});

	test('is half the setting where the two clash, and never under a second', () => {
		assert.equal(fadeSeconds(8, song(120), song(132)), 4, 'ten percent apart in tempo');
		assert.equal(fadeSeconds(8, song(120), song(120, { tonic: 6, minor: false })), 4, 'a tritone apart');
		assert.equal(fadeSeconds(8, song(120), song(120, { tonic: 0, minor: true })), 4, 'C major into C minor');
		assert.equal(fadeSeconds(1, song(90), song(140)), 1);
	});

	test('is the setting as it is where either song is unmeasured or its beat is not clear', () => {
		assert.equal(fadeSeconds(8, {}, song(140)), 8);
		assert.equal(fadeSeconds(8, null, song(140)), 8);
		assert.equal(fadeSeconds(8, song(90, C_MAJOR, TEMPO_CONFIDENCE - 0.1), song(140)), 8);
		// Tempos that match and a key that could not be read: judged by the tempo.
		assert.equal(fadeSeconds(8, song(120, null), song(120, { tonic: 6, minor: false })), 8);
	});
});
