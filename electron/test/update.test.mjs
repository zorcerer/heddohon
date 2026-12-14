/** The parts of installing an update that run under Node (`update.js`). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { metadataName, installable, versionOf, parseMetadata, fileFor, assetFor, matches } = require('../update.js');

const sha512 = (bytes) => createHash('sha512').update(bytes).digest('base64');
const binary = Buffer.from('the newer app');
const digest = sha512(binary);
const metadata = {
	version: '0.12.0',
	files: [{ url: 'heddohon-0.12.0-x86_64.AppImage', sha512: digest, size: binary.length }]
};

describe('the update metadata', () => {
	test('names the file each system and architecture takes', () => {
		assert.equal(metadataName('linux', 'x64'), 'latest-linux.yml');
		assert.equal(metadataName('linux', 'arm64'), 'latest-linux-arm64.yml');
		assert.equal(metadataName('win32', 'x64'), 'latest.yml');
		assert.equal(metadataName('linux', 'riscv64'), null);
		assert.equal(metadataName('darwin', 'arm64'), null);
	});

	test('reads a version from its tag, and nothing from a word', () => {
		assert.equal(versionOf('v0.12.0'), '0.12.0');
		assert.equal(versionOf('0.12.0-hotfix1'), '0.12.0-hotfix1');
		assert.equal(versionOf('latest'), null);
		assert.equal(versionOf(''), null);
	});

	test('is parsed into the version and the files with a SHA-512', () => {
		const text = [
			'version: 0.12.0',
			'files:',
			'  - url: heddohon-0.12.0-x86_64.AppImage',
			`    sha512: ${digest}`,
			`    size: ${binary.length}`,
			'path: heddohon-0.12.0-x86_64.AppImage',
			`sha512: ${digest}`
		].join('\n');
		assert.deepEqual(parseMetadata(text), metadata);
	});

	test('refuses what it cannot install: no version, no file, no checksum, a path', () => {
		assert.equal(parseMetadata('not yaml: ['), null);
		assert.equal(parseMetadata('version: 0.12.0\nfiles: []'), null);
		assert.equal(parseMetadata('files:\n  - url: heddohon.AppImage\n    sha512: not-a-checksum'), null);
		for (const url of ['../heddohon.AppImage', '/etc/passwd', '.hidden.AppImage']) {
			const text = ['version: 0.12.0', 'files:', `  - url: ${url}`, `    sha512: ${digest}`].join('\n');
			assert.equal(parseMetadata(text), null, url);
		}
	});

	test('picks the AppImage on Linux, and the installer rather than the portable .exe on Windows', () => {
		const linux = {
			version: '0.12.0',
			files: [
				{ url: 'latest-linux.yml', sha512: digest, size: null },
				{ url: 'heddohon-0.12.0-arm64.AppImage', sha512: digest, size: null }
			]
		};
		assert.equal(fileFor(linux, 'linux', 'arm64')?.url, 'heddohon-0.12.0-arm64.AppImage');
		const windows = {
			version: '0.12.0',
			files: [
				{ url: 'heddohon-0.12.0-portable.exe', sha512: digest, size: null },
				{ url: 'heddohon-0.12.0-setup.exe', sha512: digest, size: null }
			]
		};
		assert.equal(fileFor(windows, 'win32', 'x64')?.url, 'heddohon-0.12.0-setup.exe');
		assert.equal(fileFor(linux, 'win32', 'x64'), null);
	});

	test('finds the release asset a file names, and refuses another address', () => {
		const assets = [
			{ name: 'latest-linux.yml', browser_download_url: 'https://github.com/example/latest-linux.yml' },
			{ name: 'heddohon.AppImage', browser_download_url: 'file:///etc/passwd' }
		];
		assert.deepEqual(assetFor(assets, 'latest-linux.yml'), { name: 'latest-linux.yml', url: 'https://github.com/example/latest-linux.yml' });
		assert.equal(assetFor(assets, 'heddohon.AppImage'), null);
		assert.equal(assetFor(assets, 'not-there'), null);
		assert.deepEqual(assetFor([{ name: 'x', browser_download_url: 'http://127.0.0.1:9/x' }], 'x'), { name: 'x', url: 'http://127.0.0.1:9/x' });
		assert.equal(assetFor([{ name: 'x', browser_download_url: 'http://example.com/x' }], 'x'), null);
	});

	test('only replaces a copy that lives as one file: not a portable .exe, not an unpacked folder', () => {
		assert.equal(installable('linux', 'x64', { APPIMAGE: '/opt/Heddohon.AppImage' }), true);
		assert.equal(installable('linux', 'x64', {}), false);
		assert.equal(installable('win32', 'x64', {}), true);
		assert.equal(installable('win32', 'x64', { PORTABLE_EXECUTABLE_DIR: 'C:\\Games' }), false);
	});
});

describe('the checksum', () => {
	const directory = mkdtempSync(join(tmpdir(), 'heddohon-update-'));
	after(() => rmSync(directory, { recursive: true, force: true }));

	test('matches the file the metadata names, and not another', async () => {
		const file = join(directory, 'heddohon.AppImage');
		writeFileSync(file, binary);
		assert.equal(await matches(file, digest), true);
		writeFileSync(file, Buffer.from('something else'));
		assert.equal(await matches(file, digest), false);
		assert.equal(await matches(file, 'not-a-checksum'), false);
	});
});
