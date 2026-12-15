/** The file naming parts of the desktop's downloads, under Node. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { safeFilename, freePath } = require('../lib.js');

describe('download file names', () => {
	test('keeps the server name and drops directory parts and control characters', () => {
		assert.equal(safeFilename('Song 1a.flac'), 'Song 1a.flac');
		assert.equal(safeFilename('  Album.zip  '), 'Album.zip');
		assert.equal(safeFilename('../../etc/passwd'), 'passwd');
		assert.equal(safeFilename('C:\\Users\\ada\\track.mp3'), 'track.mp3');
		assert.equal(safeFilename('bad\u0000name.txt'), 'badname.txt');
		assert.equal(safeFilename(''), 'download');
		assert.equal(safeFilename(null), 'download');
		assert.equal(safeFilename('..'), 'download');
		assert.equal(safeFilename('/'), 'download');
	});

	test('picks the next free name in the folder', () => {
		const folder = join('music', 'downloads');
		const taken = new Set([join(folder, 'Song 1a.flac'), join(folder, 'Song 1a (1).flac')]);
		assert.equal(freePath(folder, 'Song 1a.flac', (path) => taken.has(path)), join(folder, 'Song 1a (2).flac'));
		assert.equal(freePath(folder, 'Other.zip', (path) => taken.has(path)), join(folder, 'Other.zip'));
		assert.equal(freePath(folder, '.env', (path) => taken.has(path)), join(folder, '.env'));
		assert.equal(freePath(folder, '', () => false), join(folder, 'download'));
	});
});
