/**
 * The parts of installing an update that need nothing of Electron, so the
 * suite can run them under Node: the release's own update metadata (the
 * `latest.yml` and `latest-linux*.yml` electron-builder writes beside a
 * package), the file this computer takes from it, and the SHA-512 that has to
 * match before that file is run.
 *
 * The metadata is an asset of the release, so the app asks for it with the
 * release's assets and never makes one up. A file whose hash is not the one
 * the metadata carries is deleted and not offered again.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const yaml = require('js-yaml');

/** The metadata file electron-builder writes for each system and architecture. */
const METADATA = {
	linux: { x64: 'latest-linux.yml', arm64: 'latest-linux-arm64.yml' },
	win32: { x64: 'latest.yml' }
};

function metadataName(platform, arch) {
	return METADATA[platform]?.[arch] ?? null;
}

/**
 * Whether the app may replace itself in place. A Linux copy only when it is
 * the AppImage itself, since one run from an unpacked folder is replaced by
 * hand. A Windows copy only when it was installed: the portable .exe runs
 * from where it is and is replaced by hand too.
 */
function installable(platform, arch, env = process.env) {
	if (!metadataName(platform, arch)) return false;
	return platform === 'win32' ? !env.PORTABLE_EXECUTABLE_DIR && !env.PORTABLE_EXECUTABLE_FILE : Boolean(env.APPIMAGE);
}

/** The version a tag names, without the v, or null when it names none. */
function versionOf(tag) {
	const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(String(tag ?? '').trim());
	return match ? match[1] : null;
}

/** A SHA-512 in the base64 electron-builder writes, as the 64 bytes it is, or null. */
function digestOf(value) {
	if (typeof value !== 'string') return null;
	const text = value.trim();
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
	const bytes = Buffer.from(text, 'base64');
	return bytes.length === 64 ? bytes : null;
}

/** A file name from a release: no directory, and no `..` either. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

/**
 * The metadata as `{ version, files }`, each file `{ url, sha512, size }`, or
 * null when it says nothing this app can use. `size` is null where the
 * metadata carries none.
 */
function parseMetadata(text) {
	let data;
	try {
		data = yaml.load(String(text ?? ''));
	} catch {
		return null;
	}
	if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
	const version = versionOf(data.version);
	if (!version) return null;
	const files = [];
	for (const entry of Array.isArray(data.files) ? data.files : []) {
		if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string' || !NAME.test(entry.url)) continue;
		const digest = digestOf(entry.sha512);
		if (!digest) continue;
		const size = Number.isSafeInteger(entry.size) && entry.size > 0 ? entry.size : null;
		files.push({ url: entry.url, sha512: digest.toString('base64'), size });
	}
	return files.length > 0 ? { version, files } : null;
}

/** The file this system and architecture runs: the AppImage, or the installer rather than the portable .exe. */
function fileFor(metadata, platform, arch) {
	if (!metadata || !metadataName(platform, arch)) return null;
	const pick =
		platform === 'linux'
			? (url) => /\.AppImage$/i.test(url)
			: platform === 'win32'
				? (url) => /\.exe$/i.test(url) && !/portable/i.test(url)
				: () => false;
	return metadata.files.find((file) => pick(file.url)) ?? null;
}

/**
 * Where the release asset `name` may be downloaded from, or null. Over https,
 * or over http only on this computer: the suite's release is the one that
 * speaks http, and a release file comes over the connection that named it.
 */
function assetFor(assets, name) {
	for (const entry of Array.isArray(assets) ? assets : []) {
		if (!entry || entry.name !== name || typeof entry.browser_download_url !== 'string') continue;
		try {
			const url = new URL(entry.browser_download_url);
			const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
			if (url.protocol === 'https:' || (url.protocol === 'http:' && local)) return { name, url: url.href };
		} catch {
			// Not an address.
		}
	}
	return null;
}

/** Whether `file` hashes to the metadata's SHA-512. The file is read in chunks, never held whole. */
function matches(file, sha512) {
	const want = digestOf(sha512);
	if (!want) return Promise.resolve(false);
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash('sha512');
		const stream = fs.createReadStream(file);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('error', reject);
		stream.on('end', () => {
			const got = hash.digest();
			resolve(got.length === want.length && crypto.timingSafeEqual(got, want));
		});
	});
}

module.exports = { metadataName, installable, versionOf, parseMetadata, fileFor, assetFor, matches };
