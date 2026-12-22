/**
 * The scheme reader and registry, without starting an app or building it.
 * Node's loader hooks stub configuration and logging and read the two own-theme
 * JSON files; the parser and registry under test are the real TypeScript.
 *
 *   node --test tests/e2e/schemes.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '../..');
const typescript = Boolean(process.features.typescript);
const skip = typescript ? false : `Node ${process.version} does not strip TypeScript types (22.18 and later do)`;
const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const stubs = new Map([
	[
		'config',
		moduleUrl(
			'export function config() { if (globalThis.__schemeDataDir) return { dataDir: globalThis.__schemeDataDir }; throw new Error("not configured"); }'
		)
	],
	['log', moduleUrl('export const log = { warn() {}, info() {} }; export const reason = String;')],
	['db', moduleUrl('export const now = () => 0; export async function store() { throw new Error("no database"); }')],
	['features', moduleUrl('export const FEATURE_IDS = [];')]
]);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env') return { url: moduleUrl('export const building = false;'), shortCircuit: true };
		if (context.parentURL?.includes('/src/lib/server/') && specifier.startsWith('./')) {
			const name = specifier.slice(2);
			if (stubs.has(name)) return { url: stubs.get(name), shortCircuit: true };
		}
		if (specifier.startsWith('.') && specifier.endsWith('.json')) {
			return { url: new URL(specifier, context.parentURL).href, format: 'module', shortCircuit: true };
		}
		if (specifier.startsWith('.') && !extname(specifier)) {
			const url = new URL(`${specifier}.ts`, context.parentURL);
			if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.json')) {
			return { format: 'module', source: `export default ${readFileSync(fileURLToPath(url), 'utf8')};`, shortCircuit: true };
		}
		return nextLoad(url, context);
	}
});

const engine = typescript ? await import('../../src/lib/server/schemes.ts') : {};
const settings = typescript ? await import('../../src/lib/server/settings.ts') : {};
const registry = typescript ? await import('../../src/lib/commands.ts') : {};
const {
	BUILT_IN_SCHEME_CSS,
	MAX_SCHEME_BYTES,
	MAX_SCHEME_FILES,
	MAX_SCHEME_STORE_BYTES,
	OWN_GROUND,
	colourStyle,
	contrast,
	customSchemes,
	deleteCustomScheme,
	parseCustomScheme,
	readCustomScheme,
	readScheme,
	reloadCustomSchemes,
	saveCustomScheme,
	validateCustomScheme
} = engine;
const { groundOf, THEME_GROUND } = settings;
const { SCHEMES, TERMINAL_SCHEMES } = registry;

const rgb = (hex) => {
	const n = Number.parseInt(hex.slice(1), 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const hex = (parts) => `#${parts.map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')}`;
const mix = (a, b, amount) => {
	const [x, y] = [rgb(a), rgb(b)];
	return hex([0, 1, 2].map((at) => x[at] + (y[at] - x[at]) * amount));
};
const hsl = (h, s, l) => {
	h = (((h % 360) + 360) % 360) / 60;
	s /= 100;
	l = Math.max(0, Math.min(100, l)) / 100;
	const chroma = (1 - Math.abs(2 * l - 1)) * s;
	const x = chroma * (1 - Math.abs((h % 2) - 1));
	const [r, g, b] =
		h < 1 ? [chroma, x, 0] : h < 2 ? [x, chroma, 0] : h < 3 ? [0, chroma, x] : h < 4 ? [0, x, chroma] : h < 5 ? [x, 0, chroma] : [chroma, 0, x];
	const m = l - chroma / 2;
	return hex([(r + m) * 255, (g + m) * 255, (b + m) * 255]);
};
const declarations = (body) =>
	Object.fromEntries([...body.matchAll(/(--[\w-]+|color-scheme)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]));

/** Read the real Terminal selectors, including the default's missing scheme name. */
function parseSchemes(sources) {
	const schemes = new Map();
	const entry = (id) => {
		if (!schemes.has(id)) schemes.set(id, { root: {}, accents: {} });
		return schemes.get(id);
	};
	for (const source of sources) {
		for (const match of source.matchAll(/:root\[data-theme='terminal'\](?:\[data-scheme='([^']+)'\])?\s*\{([^}]+)\}/g)) {
			Object.assign(entry(match[1] ?? 'heddohon').root, declarations(match[2]));
		}
		for (const match of source.matchAll(/:root\[data-theme='terminal'\](?:\[data-scheme='([^']+)'\])?\[data-accent='([^']+)'\]\s*\{([^}]+)\}/g)) {
			entry(match[1] ?? 'heddohon').accents[match[2]] = declarations(match[3]);
		}
	}
	return schemes;
}

const ORDINARY = ['--bg-surface'];
const RAISED = ['--bg-sunken', '--bg-raised', '--bg-hover', '--bg-active'];
const TONES = ['strong', 'default', 'muted', 'faint'];
const ROOT_RAISED = [...TONES.map((role) => `--text-${role}-raised`), '--positive-raised', '--danger-raised'];

/** Fill labels and semantic text tokens are different contracts. */
function assertSchemeContrast(schemes, id) {
	const scheme = schemes.get(id);
	assert.ok(scheme, `${id} has no root rule`);
	const { root, accents } = scheme;
	const grounds = (tokens) =>
		tokens.map((token) => {
			assert.match(root[token] ?? '', /^#[0-9a-f]{6}$/, `${id} ${token}`);
			return [token, root[token]];
		});
	const ordinary = grounds(ORDINARY);
	const raised = grounds(RAISED);
	// The selected derivations keep a rounding margin above the browser's 4.5 floor.
	const selected = (fill) => ['selected surface', mix(root['--bg-raised'], fill, 0.14), 4.6];
	assert.ok(root['--status-scrim'], `${id} has no status scrim`);
	assert.doesNotMatch(root['--status-scrim'], /transparent|\//, `${id} has a translucent status scrim`);
	const check = (colour, surfaces, label) => {
		for (const [surface, ground, ratio = 4.5] of surfaces) {
			const found = contrast(colour, ground);
			assert.ok(found >= ratio, `${id}: ${label} on ${surface} is ${found.toFixed(2)}:1, under ${ratio}:1`);
		}
	};
	for (const role of TONES) {
		check(root[`--text-${role}`], ordinary, `--text-${role}`);
		check(root[`--text-${role}-raised`], raised, `--text-${role}-raised`);
	}
	for (const signal of ['positive', 'danger']) {
		check(root[`--${signal}`], ordinary, `--${signal}`);
		check(root[`--${signal}-raised`], raised, `--${signal}-raised`);
	}
	assert.deepEqual(Object.keys(accents).sort(), ['amber', 'cyan', 'green', 'rose', 'violet', 'white']);
	for (const [accent, values] of Object.entries(accents)) {
		for (const token of ['--accent', '--accent-strong']) {
			const found = contrast(root['--accent-contrast'], values[token]);
			assert.ok(found >= 4.5, `${id}: the label on ${accent} ${token} is ${found.toFixed(2)}:1`);
		}
		check(values['--accent-text'], ordinary, `${accent} --accent-text`);
		const selectedAccent = selected(values['--accent']);
		check(values['--accent-text-raised'], [...raised, selectedAccent], `${accent} --accent-text-raised`);
		for (const token of ROOT_RAISED) check(root[token], [selectedAccent], `${accent} ${token}`);
	}

	const lightness = (token) => {
		const value = root[token] ?? '70%';
		const calculated = /calc\(([\d.]+)% \+ ([\d.]+)%/.exec(value);
		if (calculated) return { base: Number(calculated[1]), amplitude: Number(calculated[2]) };
		const plain = /^([\d.]+)%$/.exec(value);
		assert.ok(plain, `${id} has no readable ${token} rule: ${value}`);
		return { base: Number(plain[1]), amplitude: 0 };
	};
	const fill = lightness('--accent-l');
	const ordinaryArtwork = lightness('--accent-text-l');
	const raisedArtwork = lightness('--accent-text-raised-l');
	const light = (root['color-scheme'] ?? (id === 'heddohon-light' ? 'light' : 'dark')) === 'light';
	for (let h = 0; h < 360; h += 5) {
		const wave = Math.max(0, Math.cos((h - 255) * (Math.PI / 180)));
		for (const saturation of [18, 22, 38, 52, 70]) {
			const fillLight = fill.base + fill.amplitude * wave;
			const fillColour = hsl(h, Math.min(saturation + 14, 52), fillLight);
			const strong = hsl(h, Math.min(saturation + 18, 56), fillLight + (light ? -8 : 10));
			for (const [token, colour] of [['--accent', fillColour], ['--accent-strong', strong]]) {
				const found = contrast(root['--accent-contrast'], colour);
				assert.ok(found >= 4.5, `${id}: the artwork label on ${token} at hue ${h} is ${found.toFixed(2)}:1`);
			}
			const ordinaryColour = hsl(h, Math.min(saturation + 14, 52), ordinaryArtwork.base + ordinaryArtwork.amplitude * wave);
			check(ordinaryColour, ordinary, `artwork text hue ${h}`);
			const raisedColour = hsl(h, Math.min(saturation + 14, 52), raisedArtwork.base + raisedArtwork.amplitude * wave);
			const selectedArtwork = selected(fillColour);
			check(raisedColour, [...raised, selectedArtwork], `raised artwork text hue ${h}`);
			for (const token of ROOT_RAISED) check(root[token], [selectedArtwork], `artwork ${token} hue ${h}`);
		}
	}
}

const dark = (body = {}) => ({
	heddohon: 1,
	name: 'Rosé Pine',
	ground: '#191724',
	raised: '#26233a',
	foreground: '#e0def4',
	accents: { green: '#9ccfd8', amber: '#f6c177', cyan: '#9ccfd8', violet: '#c4a7e7', rose: '#ebbcba', white: '#e0def4' },
	...body
});
const light = (body = {}) => ({
	heddohon: 2,
	name: 'Rosé Pine Dawn',
	base: 'terminal',
	polarity: 'light',
	ground: '#f4f5f6',
	raised: '#e9ebee',
	foreground: '#111315',
	surface: '#fbfbfc',
	sunken: '#eceef0',
	hover: '#e1e4e8',
	active: '#d6dade',
	...body
});
const terminalDark = (body = {}) => dark({ heddohon: 2, base: 'terminal', polarity: 'dark', ...body });
const general = (base, body = {}) => ({
	heddohon: 2,
	name: 'General scheme',
	base,
	ground: base === 'paper' ? '#f0e7d5' : '#0c0a06',
	raised: base === 'paper' ? '#faf5eb' : '#1a160d',
	foreground: base === 'paper' ? '#2e241a' : '#ffd28a',
	...body
});

function schemeDataDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'heddohon-schemes-'));
	globalThis.__schemeDataDir = dir;
	reloadCustomSchemes();
	t.after(() => {
		delete globalThis.__schemeDataDir;
		reloadCustomSchemes();
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

describe('the scheme engine', { skip }, () => {
	test('keeps version 1 dark files and the other theme readers compatible', () => {
		const scheme = readScheme('rose-pine', dark());
		assert.equal(scheme.base, 'terminal');
		assert.equal(scheme.polarity, 'dark');
		assert.equal(scheme.ground, '#191724');
		assert.match(scheme.css, /--bg-base: #191724;/);
		assert.match(scheme.css, /--bg-raised: #26233a;/);
		assert.match(scheme.css, /color-scheme: dark;/);
		assert.match(scheme.css, /\[data-scheme='rose-pine'\]\[data-accent='amber'\]/);
		assertSchemeContrast(parseSchemes([scheme.css]), 'rose-pine');
		assert.throws(() => readScheme('too-light', dark({ ground: '#f4f4f4' })), /too light/);
		assert.equal(readScheme('still-dark', dark({ polarity: 'light' })).polarity, 'dark', 'version 1 keeps its meaning');

		// Black passes the lightest surface here, but fails the nearly black
		// sunken one. A worst-luminance-only derivation would keep it.
		const split = readScheme(
			'split-surfaces',
			dark({
				ground: '#000000',
				raised: '#020202',
				foreground: '#ffffff',
				surface: '#000000',
				sunken: '#010101',
				hover: '#030303',
				active: '#767676',
				text: '#ffffff',
				muted: '#ffffff',
				faint: '#ffffff',
				positive: '#000000',
				danger: '#ffffff',
				accents: { green: '#ffffff', amber: '#ffffff', cyan: '#ffffff', violet: '#ffffff', rose: '#ffffff', white: '#ffffff' }
			})
		);
		const splitSchemes = parseSchemes([split.css]);
		const splitRoot = splitSchemes.get('split-surfaces').root;
		assert.ok(contrast('#000000', splitRoot['--bg-active']) >= 4.5);
		assert.ok(contrast('#000000', splitRoot['--bg-sunken']) < 4.5);
		assert.notEqual(splitRoot['--positive-raised'], '#000000');
		assertSchemeContrast(splitSchemes, 'split-surfaces');

		const liquid = JSON.parse(readFileSync(resolve(ROOT, 'src/lib/server/themes/liquid.json'), 'utf8'));
		const paper = JSON.parse(readFileSync(resolve(ROOT, 'src/lib/server/themes/paper.json'), 'utf8'));
		const ownLiquid = readScheme('liquid', liquid, true);
		const ownPaper = readScheme('paper', paper, true);
		assert.equal(ownLiquid.polarity, 'dark');
		assert.equal(ownPaper.polarity, 'light');
		assert.match(ownLiquid.css, /--text-faint: #808086;/);
		assert.match(ownPaper.css, /--text-faint: #6c6256;/);
		assert.match(ownLiquid.css, /^\/\* liquid.json \*\/\n:root,\n\[data-theme='dark'\]/);
		const phosphor = readScheme('amber-crt', { heddohon: 2, name: 'Amber CRT', base: 'phosphor', ground: '#0c0a06', raised: '#1a160d', foreground: '#ffd28a' });
		assert.equal(phosphor.base, 'phosphor');
		assert.equal(phosphor.polarity, 'dark');
	});

	test('reads a light version 2 Terminal scheme and every surface override', () => {
		const scheme = readScheme(
			'rose-dawn',
			light({
				text: '#33373c',
				muted: '#585b60',
				faint: '#6d6f73',
				hairline: '#dfe2e6',
				border: '#c9ced4',
				positive: '#17794a',
				danger: '#c22a2f',
				accents: { green: '#167333', amber: '#955600', cyan: '#0b6b88', violet: '#6741c2', rose: '#b3245a', white: '#111315' }
			})
		);
		assert.equal(scheme.polarity, 'light');
		for (const declaration of [
			'--bg-surface: #fbfbfc;',
			'--bg-sunken: #eceef0;',
			'--bg-hover: #e1e4e8;',
			'--bg-active: #d6dade;',
			'--text-default: #33373c;',
			'--text-muted: #585b60;',
			'--text-faint: #6d6f73;',
			'--text-faint-raised: #545559;',
			'--border-hairline: #dfe2e6;',
			'--border-strong: #c9ced4;',
			'--status-scrim: rgb(17 19 21);',
			'color-scheme: light;'
		]) {
			assert.ok(scheme.css.includes(declaration), declaration);
		}
		assert.match(scheme.css, /--shadow-mid: 0 4px 12px -8px rgb\(17 19 21 \/ 0.16\);/);
		assert.match(scheme.css, /--accent-l: calc\(29% \+ 9% \* max\(0, cos/);
		assert.match(scheme.css, /--accent-text-l: calc\(29% \+ 9% \* max\(0, cos/);
		assert.match(scheme.css, /--accent-quiet: hsl\([^;]+90%\);/);
		assert.match(scheme.css, /--accent-contrast: #fbfbfc;/);
		assert.match(
			scheme.css,
			/\[data-accent='green'\] \{\n\t--accent: #167333;\n\t--accent-strong: #0f5124;\n\t--accent-quiet: #d0e0d7;\n\t--accent-text: #167333;/
		);
		assertSchemeContrast(parseSchemes([scheme.css]), 'rose-dawn');
	});

	test('refuses wrong polarity, unreadable stated tones and stylesheet input', () => {
		assert.throws(() => readScheme('dark-dawn', light({ ground: '#191724' })), /too dark/);
		assert.throws(() => readScheme('light-dark', dark({ heddohon: 2, base: 'terminal', ground: '#f4f4f4' })), /too light/);
		assert.throws(() => readScheme('odd', light({ polarity: 'sepia' })), /polarity/);
		assert.throws(() => readScheme('dim', light({ faint: '#aaaaaa' })), /faint.*surface.*under 4.5:1/);
		assert.throws(() => readScheme('sneaky', light({ surface: 'url(//example.invalid)' })), /#rrggbb/);
		const scheme = readScheme('data-only', light({ css: 'body { display: none }', motion: 'spin 1s', layout: 'fixed' }));
		assert.doesNotMatch(scheme.css, /display: none|spin 1s|position: fixed|url\(/);
	});

	test('the registry is the single source for Settings, commands and grounds', () => {
		assert.deepEqual(SCHEMES, TERMINAL_SCHEMES.map((scheme) => scheme.id));
		assert.equal(SCHEMES.length, 11);
		assert.equal(new Set(SCHEMES).size, SCHEMES.length);
		for (const scheme of TERMINAL_SCHEMES) {
			assert.equal(groundOf({ theme: 'terminal', scheme: scheme.id }), scheme.ground);
		}
		assert.equal(groundOf({ theme: 'terminal', scheme: 'removed-file' }), TERMINAL_SCHEMES[0].ground);
		assert.equal(groundOf({ theme: 'dark', scheme: 'heddohon-light' }), THEME_GROUND.dark);
		assert.equal(groundOf({ theme: 'light', scheme: 'heddohon-light' }), OWN_GROUND.light);
		assert.equal(BUILT_IN_SCHEME_CSS.length, 1);
		assert.match(BUILT_IN_SCHEME_CSS[0], /built-in heddohon-light/);
		assert.match(BUILT_IN_SCHEME_CSS[0], /color-scheme: light;/);
		assert.throws(() => readScheme('nord', dark()), /built-in/);
	});

	test('every built-in keeps its fills and panel tones, with readable tokens on intended surfaces', () => {
		const schemes = parseSchemes([
			readFileSync(resolve(ROOT, 'src/lib/styles/terminal.css'), 'utf8'),
			readFileSync(resolve(ROOT, 'src/lib/styles/terminal-schemes.css'), 'utf8'),
			...BUILT_IN_SCHEME_CSS
		]);
		assert.deepEqual([...schemes.keys()].sort(), [...SCHEMES].sort());
		for (const id of SCHEMES) assertSchemeContrast(schemes, id);

		const own = schemes.get('heddohon');
		assert.equal(own.root['--text-muted'], '#949ba8');
		assert.equal(own.root['--text-faint'], '#858c99');
		assert.equal(own.root['--accent'], 'hsl(var(--art-h) min(calc(var(--art-s) + 14%), 52%) 70%)');
		assert.equal(own.root['--accent-strong'], 'hsl(var(--art-h) min(calc(var(--art-s) + 18%), 56%) 80%)');
		assert.equal(own.accents.green['--accent'], '#8ff0a4');
		assert.equal(own.accents.green['--accent-strong'], '#b9f7c6');
		const nord = schemes.get('nord');
		assert.equal(nord.root['--text-muted'], '#aab0bc');
		assert.equal(nord.root['--text-faint'], '#9da4af');
		assert.equal(nord.root['--accent-contrast'], '#272c36');
		assert.equal(nord.accents.violet['--accent'], '#b58fae');
		assert.equal(nord.accents.violet['--accent-strong'], '#cfb6ca');
		const light = schemes.get('heddohon-light');
		assert.equal(light.root['--text-muted'], '#585b60');
		assert.equal(light.root['--text-faint'], '#6d6f73');
		assert.equal(light.root['--accent-contrast'], '#fbfbfc');
		assert.match(light.root['--accent-l'], /^calc\(29% \+ 9%/);
		assert.equal(light.accents.green['--accent'], '#167333');
		assert.equal(light.accents.green['--accent-strong'], '#0f5124');
	});
});

describe('the administrator scheme store', { skip }, () => {
	function refused(run, code) {
		assert.throws(run, (err) => {
			assert.equal(err.code, code);
			return true;
		});
	}

	test('validates Terminal data keys, ids, colours, contrast and the byte cap', () => {
		const scheme = validateCustomScheme('rose-pine', terminalDark());
		assert.equal(scheme.id, 'rose-pine');
		assert.equal(scheme.base, 'terminal');
		assert.equal(scheme.polarity, 'dark');
		assert.equal(scheme.document.id, 'rose-pine');
		assert.match(scheme.css, /--accent-text-raised:/);
		for (const id of ['../outside', '/tmp/outside', 'nord', 'Bad', '']) {
			refused(() => validateCustomScheme(id, terminalDark()), 'invalid_scheme');
		}
		for (const key of ['css', 'layout', 'motion', 'path']) {
			refused(() => validateCustomScheme('data-only', terminalDark({ [key]: 'body { display: none }' })), 'invalid_scheme');
		}
		refused(() => validateCustomScheme('other-base', terminalDark({ base: 'dark' })), 'invalid_scheme');
		refused(() => validateCustomScheme('other-accent', terminalDark({ accents: { orange: '#ffffff' } })), 'invalid_scheme');
		refused(() => validateCustomScheme('wrong-id', terminalDark({ id: 'another-id' })), 'invalid_scheme');
		assert.throws(() => validateCustomScheme('bad-colour', terminalDark({ ground: 'url(//example.invalid)' })), /#rrggbb/);
		assert.throws(() => validateCustomScheme('low-contrast', light({ faint: '#aaaaaa' })), /faint.*surface.*under 4.5:1/);
		refused(() => parseCustomScheme('oversized', ' '.repeat(MAX_SCHEME_BYTES + 1)), 'scheme_too_large');
		refused(() => parseCustomScheme('bad-json', '{'), 'invalid_json');
	});

	test('treats version 1 base and polarity as meaningless at the editor boundary', () => {
		const input = dark({ base: 'liquid', polarity: 'light' });
		for (const scheme of [
			validateCustomScheme('legacy-base', input),
			parseCustomScheme('legacy-base', JSON.stringify(input))
		]) {
			assert.equal(scheme.base, 'terminal');
			assert.equal(scheme.polarity, 'dark');
			assert.equal(scheme.ground, '#191724');
		}
		refused(() => validateCustomScheme('legacy-base', dark({ base: 'liquid', css: 'body {}' })), 'invalid_scheme');
		refused(
			() => validateCustomScheme('legacy-base', dark({ base: 'liquid', accents: { orange: '#ffffff' } })),
			'invalid_scheme'
		);
		refused(() => validateCustomScheme('version-2-base', terminalDark({ base: 'liquid' })), 'invalid_scheme');
	});

	test('stores and round-trips a trimmed name within the canonical byte bound', () => {
		const name = 'N'.repeat(40);
		const scheme = validateCustomScheme(
			'trimmed-name',
			terminalDark({ name: ` \n${name}\t${' '.repeat(MAX_SCHEME_BYTES * 2)}` })
		);
		assert.equal(scheme.name, name);
		assert.equal(scheme.document.name, name);
		assert.ok(Buffer.byteLength(scheme.json, 'utf8') <= MAX_SCHEME_BYTES);
		const roundTrip = parseCustomScheme('trimmed-name', scheme.json);
		assert.equal(roundTrip.json, scheme.json);
		assert.deepEqual(roundTrip.document, scheme.document);
		refused(() => validateCustomScheme('long-name', terminalDark({ name: `${name}x` })), 'invalid_scheme');
	});

	test('writes mode 0600 through a same-directory rename and reloads save and delete', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		const target = join(themes, 'rose-pine.json');
		assert.deepEqual(customSchemes(), []);
		assert.doesNotMatch(colourStyle(), /data-scheme='rose-pine'/, 'the empty scheme list left a held stylesheet');
		const saved = saveCustomScheme('rose-pine', terminalDark());
		assert.equal(saved.ground, '#191724');
		assert.equal(statSync(target).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(themes), ['rose-pine.json']);
		assert.equal(customSchemes()[0].name, 'Rosé Pine');
		assert.match(colourStyle(), /data-scheme='rose-pine'/, 'a saved scheme did not reach the held stylesheet');

		saveCustomScheme('rose-pine', terminalDark({ name: 'Updated scheme' }));
		assert.equal(customSchemes()[0].name, 'Updated scheme');
		assert.equal(readCustomScheme('rose-pine').name, 'Updated scheme');
		assert.deepEqual(readdirSync(themes), ['rose-pine.json']);
		const before = readFileSync(target, 'utf8');
		assert.throws(() => saveCustomScheme('rose-pine', terminalDark({ ground: 'not-a-colour' })), /#rrggbb/);
		assert.equal(readFileSync(target, 'utf8'), before, 'a refused replacement leaves the old file in place');

		const removed = deleteCustomScheme('rose-pine');
		assert.equal(removed.id, 'rose-pine');
		assert.equal(removed.base, 'terminal');
		assert.equal(removed.polarity, 'dark');
		assert.equal(existsSync(target), false);
		assert.deepEqual(customSchemes(), []);
		assert.doesNotMatch(colourStyle(), /data-scheme='rose-pine'/, 'a deleted scheme stayed in the held stylesheet');
		assert.deepEqual(readdirSync(themes), []);
	});

	test('refuses traversal, symbolic links and non-regular targets', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes, { recursive: true });
		const outside = join(dir, 'outside.json');
		const original = JSON.stringify(terminalDark());
		writeFileSync(outside, original);
		symlinkSync(outside, join(themes, 'linked.json'));
		refused(() => saveCustomScheme('linked', terminalDark()), 'unsafe_scheme_target');
		refused(() => readCustomScheme('linked'), 'unsafe_scheme_target');
		refused(() => deleteCustomScheme('linked'), 'unsafe_scheme_target');
		assert.equal(readFileSync(outside, 'utf8'), original);
		assert.equal(lstatSync(join(themes, 'linked.json')).isSymbolicLink(), true);

		mkdirSync(join(themes, 'directory.json'));
		refused(() => saveCustomScheme('directory', terminalDark()), 'unsafe_scheme_target');
		refused(() => deleteCustomScheme('directory'), 'unsafe_scheme_target');
		refused(() => saveCustomScheme('../outside', terminalDark()), 'invalid_scheme');
		assert.equal(readFileSync(outside, 'utf8'), original);
	});

	test('keeps general file schemes readable but not editable as Terminal', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes, { recursive: true });
		const target = join(themes, 'amber-crt.json');
		const phosphor = {
			heddohon: 2,
			name: 'Amber CRT',
			base: 'phosphor',
			ground: '#0c0a06',
			raised: '#1a160d',
			foreground: '#ffd28a'
		};
		const original = JSON.stringify(phosphor);
		writeFileSync(target, original);
		reloadCustomSchemes();
		assert.equal(customSchemes()[0].base, 'phosphor');
		assert.equal(customSchemes()[0].document.id, 'amber-crt');
		refused(() => readCustomScheme('amber-crt'), 'terminal_scheme_required');
		refused(() => saveCustomScheme('amber-crt', terminalDark()), 'terminal_scheme_required');
		refused(() => deleteCustomScheme('amber-crt'), 'terminal_scheme_required');
		assert.equal(readFileSync(target, 'utf8'), original);
	});

	test('retries configuration and directory reads after an empty answer', (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'heddohon-schemes-'));
		delete globalThis.__schemeDataDir;
		reloadCustomSchemes();
		t.after(() => {
			delete globalThis.__schemeDataDir;
			reloadCustomSchemes();
			rmSync(dir, { recursive: true, force: true });
		});
		assert.deepEqual(customSchemes(), [], 'an unconfigured answer is not held');

		globalThis.__schemeDataDir = dir;
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		writeFileSync(join(themes, 'after-config.json'), JSON.stringify(terminalDark()));
		assert.equal(customSchemes()[0]?.id, 'after-config', 'configuration is read again');

		rmSync(themes, { recursive: true });
		writeFileSync(themes, 'not a directory');
		reloadCustomSchemes();
		assert.deepEqual(customSchemes(), [], 'a read failure is not held');
		unlinkSync(themes);
		mkdirSync(themes);
		writeFileSync(join(themes, 'after-read.json'), JSON.stringify(terminalDark()));
		assert.equal(customSchemes()[0]?.id, 'after-read', 'the directory is read again');
	});

	test('refuses a non-directory themes path and hides local paths in store failures', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		writeFileSync(themes, 'not a directory');
		refused(() => saveCustomScheme('blocked', terminalDark()), 'unsafe_scheme_target');
		refused(() => readCustomScheme('blocked'), 'unsafe_scheme_target');
		refused(() => deleteCustomScheme('blocked'), 'unsafe_scheme_target');
		unlinkSync(themes);

		const parent = join(dir, 'parent-file');
		writeFileSync(parent, 'not a directory');
		globalThis.__schemeDataDir = parent;
		try {
			assert.throws(() => saveCustomScheme('write-failure', terminalDark()), (err) => {
				assert.equal(err.code, 'scheme_store_failed');
				assert.equal(err.status, 500);
				assert.equal(err.message, 'the scheme store could not be read or written');
				assert.equal(err.message.includes(parent), false);
				return true;
			});
		} finally {
			globalThis.__schemeDataDir = dir;
			reloadCustomSchemes();
		}
	});

	test('refuses a FIFO before opening it', (t) => {
		if (process.platform === 'win32') {
			t.skip('mkfifo is not available on Windows');
			return;
		}
		if (process.env.HEDDOHON_SCHEME_FIFO_CHILD === '1') {
			globalThis.__schemeDataDir = process.env.HEDDOHON_SCHEME_FIFO_DIR;
			refused(() => readCustomScheme('fifo'), 'unsafe_scheme_target');
			return;
		}
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		const fifo = join(themes, 'fifo.json');
		try {
			execFileSync('mkfifo', [fifo], { stdio: 'ignore' });
		} catch {
			t.skip('mkfifo is not available');
			return;
		}
		assert.equal(lstatSync(fifo).isFIFO(), true);
		// A regression to a blocking open must fail this test rather than hang
		// the whole suite. The child runs only this test against the same FIFO.
		const child = spawnSync(
			process.execPath,
			['--test', '--test-name-pattern', 'refuses a FIFO before opening it', fileURLToPath(import.meta.url)],
			{
				env: { ...process.env, HEDDOHON_SCHEME_FIFO_CHILD: '1', HEDDOHON_SCHEME_FIFO_DIR: dir },
				encoding: 'utf8',
				timeout: 10_000
			}
		);
		assert.ifError(child.error);
		assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
	});

	test('loads general Liquid, Paper and Phosphor files larger than the editor cap', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		const bases = [
			['liquid', 'dark'],
			['paper', 'light'],
			['phosphor', 'phosphor']
		];
		for (const [base] of bases) {
			const id = `large-${base}`;
			const input = general(base, { name: `  ${id}  `, padding: 'x'.repeat(MAX_SCHEME_BYTES + 512) });
			writeFileSync(join(themes, `${id}.json`), JSON.stringify(input));
		}
		reloadCustomSchemes();
		const schemes = customSchemes();
		assert.equal(schemes.length, bases.length);
		for (const [base, expected] of bases) {
			const id = `large-${base}`;
			const scheme = schemes.find((entry) => entry.id === id);
			assert.ok(scheme, id);
			assert.equal(scheme.base, expected);
			assert.equal(scheme.name, id);
			assert.ok(Buffer.byteLength(scheme.json, 'utf8') > MAX_SCHEME_BYTES);
			refused(() => readCustomScheme(id), 'terminal_scheme_required');
		}
		const target = join(themes, 'large-liquid.json');
		const before = readFileSync(target, 'utf8');
		refused(() => saveCustomScheme('large-liquid', terminalDark()), 'terminal_scheme_required');
		refused(() => deleteCustomScheme('large-liquid'), 'terminal_scheme_required');
		assert.equal(readFileSync(target, 'utf8'), before);
	});

	test('keeps the Terminal editor read cap after general file parsing', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		writeFileSync(
			join(themes, 'large-terminal.json'),
			JSON.stringify(terminalDark({ padding: 'x'.repeat(MAX_SCHEME_BYTES) }))
		);
		reloadCustomSchemes();
		assert.equal(customSchemes()[0].base, 'terminal');
		refused(() => readCustomScheme('large-terminal'), 'scheme_too_large');
	});

	test('bounds the scheme file count on loading and saving', (t) => {
		assert.equal(MAX_SCHEME_FILES, 64);
		assert.equal(MAX_SCHEME_STORE_BYTES, 1_048_576);
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		for (let i = 0; i <= MAX_SCHEME_FILES; i++) {
			const id = `scheme-${String(i).padStart(2, '0')}`;
			writeFileSync(join(themes, `${id}.json`), JSON.stringify(general('phosphor', { name: id })));
		}
		reloadCustomSchemes();
		assert.equal(customSchemes().length, MAX_SCHEME_FILES);
		refused(() => saveCustomScheme('one-too-many', terminalDark()), 'scheme_store_full');
		assert.equal(existsSync(join(themes, 'one-too-many.json')), false);
	});

	test('bounds aggregate canonical JSON on loading and saving', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		for (const id of ['bytes-a', 'bytes-b']) {
			writeFileSync(join(themes, `${id}.json`), JSON.stringify(general('phosphor', { padding: 'x'.repeat(600_000) })));
		}
		reloadCustomSchemes();
		const schemes = customSchemes();
		assert.equal(schemes.length, 1);
		assert.ok(Buffer.byteLength(schemes[0].json, 'utf8') > MAX_SCHEME_BYTES);
		assert.ok(schemes.reduce((total, scheme) => total + Buffer.byteLength(scheme.json, 'utf8'), 0) <= MAX_SCHEME_STORE_BYTES);
		refused(() => saveCustomScheme('over-bytes', terminalDark()), 'scheme_store_full');
		assert.equal(existsSync(join(themes, 'over-bytes.json')), false);
	});

	test('refuses a write that would cross the aggregate byte bound', (t) => {
		const dir = schemeDataDir(t);
		const themes = join(dir, 'themes');
		mkdirSync(themes);
		const target = join(themes, 'nearly-full.json');
		const padding = MAX_SCHEME_STORE_BYTES - 4096;
		writeFileSync(target, JSON.stringify(general('phosphor', { padding: 'x'.repeat(padding) })));
		reloadCustomSchemes();
		const initialBytes = Buffer.byteLength(customSchemes()[0].json, 'utf8');
		const adjustment = MAX_SCHEME_STORE_BYTES - 128 - initialBytes;
		writeFileSync(target, JSON.stringify(general('phosphor', { padding: 'x'.repeat(padding + adjustment) })));
		reloadCustomSchemes();
		assert.equal(Buffer.byteLength(customSchemes()[0].json, 'utf8'), MAX_SCHEME_STORE_BYTES - 128);
		refused(() => saveCustomScheme('crosses-bytes', terminalDark()), 'scheme_store_full');
		assert.equal(existsSync(join(themes, 'crosses-bytes.json')), false);
	});
});
