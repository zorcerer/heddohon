/**
 * Colour schemes from files: the first part of a theme engine (#182). An
 * administrator puts a JSON file of colours in `themes/` in the data directory,
 * and it is offered under Settings beside the built-in schemes, by file name.
 *
 * A file is data, never a stylesheet. Colour values are `#rrggbb`; the only
 * other value the Terminal reader takes is `polarity`, `dark` or `light`. The
 * stylesheet is written here from those checked values and goes into the
 * page's head (`hooks.server.ts`), so the first paint already has it. Unknown
 * keys are not copied into CSS.
 *
 * Version 1 is a dark Terminal scheme. Version 2 names its `base`: `liquid`,
 * `paper`, `terminal` or `phosphor`. A version 2 Terminal file may set
 * `polarity: "light"`; without it, Terminal remains dark. The ground must
 * match that polarity. Liquid, Paper and Phosphor keep their established
 * reader and their layout, glass and glow (`paletteScheme`).
 *
 * Terminal needs only `ground`, `raised` and `foreground`. It also reads
 * `text`, `surface`, `sunken`, `hover`, `active`, `muted`, `faint`, `hairline`,
 * `border`, `positive`, `danger` and the six named `accents`. Ordinary text
 * tokens are made for `--bg-surface`. Separate `--text-*-raised`,
 * `--positive-raised` and `--danger-raised` tokens serve raised controls.
 * `--accent-text` serves the ordinary panel. Every root raised token and
 * `--accent-text-raised` are checked on sunken, raised, hover, active and the
 * actual 14 percent accent-selected surfaces. Selected derivations target 4.6:1
 * to leave room for channel rounding. A colour that already passes is kept. A
 * derived colour is checked on every surface where its token is used, never only
 * on the surface with the highest or lowest luminance.
 *
 * `--accent` and `--accent-strong` remain primary and hover fills, with
 * `--accent-contrast` as their label. Fill colours are adjusted for their
 * label, not forced to work as text on every surface. Artwork has independent
 * fill, ordinary-text and raised-text lightness rules. Shadows and
 * `--status-scrim` follow the same polarity.
 *
 * A complete read is held until an editor save or delete reloads the cache.
 * Unconfigured, failed and aggregate-limited scans are retried on the next call.
 * A file that is refused is named in the log with the reason.
 *
 * ```json
 * {
 *   "heddohon": 2,
 *   "name": "Rosé Pine Dawn",
 *   "base": "terminal",
 *   "polarity": "light",
 *   "ground": "#faf4ed",
 *   "raised": "#eee4da",
 *   "foreground": "#38343b",
 *   "surface": "#fffaf3",
 *   "accents": { "green": "#287a4b", "amber": "#8a5a00", "cyan": "#176b87",
 *                "violet": "#7254a8", "rose": "#a43d62", "white": "#38343b" }
 * }
 * ```
 *
 * The built-in names, grounds and Heddohon Light's hand-written input live in
 * the shared registry in `lib/commands.ts`. Settings, the command line and
 * `groundOf` read that registry; this module turns its light input into CSS.
 */
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { config } from './config';
import { log, reason } from './log';
import { contrast, hex, luminance, mix, rgb } from '../colour.ts';
import { TERMINAL_SCHEMES, type SchemePolarity, type TerminalSchemeRegistration } from '../commands.ts';

export { contrast } from '../colour.ts';
import liquid from './themes/liquid.json';
import paper from './themes/paper.json';

export const SCHEME_VERSION = 1;
/** Version 2 names the theme a file colours (`base`); version 1 is a Terminal scheme. */
export const THEME_VERSION = 2;

/** The themes a file may colour, by the name the root carries in `data-theme`. */
const BASES = { liquid: 'dark', paper: 'light', terminal: 'terminal', phosphor: 'phosphor' } as const;
export type SchemeBase = (typeof BASES)[keyof typeof BASES];

/** The built-in schemes' names, which a file may not take. */
const RESERVED = new Set<string>(TERMINAL_SCHEMES.map((scheme) => scheme.id));

/** The fixed accents a scheme gives its own colour for (`ACCENTS` in `settings.ts`, less `artwork`). */
const ACCENT_NAMES = ['green', 'amber', 'cyan', 'violet', 'rose', 'white'] as const;

/** A scheme document read or written by the administrator's editor. */
export const MAX_SCHEME_BYTES = 16 * 1024;
/** The most scheme files and canonical JSON the file store holds or serves. */
export const MAX_SCHEME_FILES = 64;
export const MAX_SCHEME_STORE_BYTES = 1024 * 1024;

/** The data keys the editor accepts. Stylesheet, path, layout and motion keys are not data. */
const DOCUMENT_KEYS = new Set([
	'id',
	'heddohon',
	'name',
	'base',
	'polarity',
	'ground',
	'raised',
	'foreground',
	'text',
	'surface',
	'sunken',
	'hover',
	'active',
	'muted',
	'faint',
	'hairline',
	'border',
	'positive',
	'danger',
	'accents'
]);

/** A file's name, less `.json`: written into the page's root as `data-scheme`. */
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEX = /^#[0-9a-f]{6}$/i;

export interface CustomScheme {
	id: string;
	name: string;
	/** The theme it colours (`data-theme`): Terminal for a version 1 file. */
	base: SchemeBase;
	/** The direction its ink and surfaces take. */
	polarity: SchemePolarity;
	/** `--bg-base`, for `theme-color`. */
	ground: string;
	/** The custom properties it sets, under Terminal and for each fixed accent. */
	css: string;
}

/** A validated Terminal document and the canonical JSON the file store writes. */
export interface StoredScheme extends CustomScheme {
	document: Record<string, unknown>;
	json: string;
}

export type SchemeSummary = Pick<CustomScheme, 'id' | 'name' | 'base' | 'polarity' | 'ground'>;

export function schemeSummary(scheme: CustomScheme): SchemeSummary {
	const { id, name, base, polarity, ground } = scheme;
	return { id, name, base, polarity, ground };
}

// ── Colour ─────────────────────────────────────────────────────────────────

/** `colour` taken toward `toward` in small steps for as long as it holds `ratio` on `ground`. */
function fadeUntil(colour: string, toward: string, ground: string, ratio: number): string {
	let last = colour;
	for (let step = 1; step <= 100; step++) {
		const next = mix(colour, toward, step / 100);
		if (contrast(next, ground) < ratio) break;
		last = next;
	}
	return last;
}

/** `colour` taken toward `end` until it holds `ratio` against `other`, or as near as `end` gets. */
function shiftUntil(colour: string, end: string, other: string, ratio: number): string {
	for (let step = 0; step <= 100; step++) {
		const next = mix(colour, end, step / 100);
		if (contrast(next, other) >= ratio) return next;
	}
	return end;
}

function hue(colour: string): number {
	const [r, g, b] = rgb(colour).map((part) => part / 255);
	const max = Math.max(r, g, b);
	const d = max - Math.min(r, g, b);
	if (d === 0) return 0;
	const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
	return Math.round((h * 60 + 360) % 360);
}

/** The same HSL colour the stylesheet draws, as a hex value contrast can read. */
function hsl(h: number, s: number, l: number): string {
	const hue = (((h % 360) + 360) % 360) / 60;
	const saturation = s / 100;
	const lightness = Math.max(0, Math.min(100, l)) / 100;
	const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
	const x = chroma * (1 - Math.abs((hue % 2) - 1));
	const [r, g, b] =
		hue < 1
			? [chroma, x, 0]
			: hue < 2
				? [x, chroma, 0]
				: hue < 3
					? [0, chroma, x]
					: hue < 4
						? [0, x, chroma]
						: hue < 5
							? [x, 0, chroma]
							: [chroma, 0, x];
	const m = lightness - chroma / 2;
	return hex([(r + m) * 255, (g + m) * 255, (b + m) * 255]);
}

type Surface = { name: string; colour: string; ratio?: number };
type ArtworkKind = 'fill' | 'ordinary' | 'raised';

/** The accent share in `--accent-selected` in `terminal.css`. */
const SELECTED_ACCENT = 0.14;
/** Leave room for 8-bit channel rounding above the required 4.5:1. */
const SELECTED_CONTRAST = 4.6;
const ARTWORK_SATURATIONS = [18, 22, 38, 52, 70];

function selectedSurface(raised: string, accent: string, name: string): Surface {
	return { name, colour: mix(raised, accent, SELECTED_ACCENT), ratio: SELECTED_CONTRAST };
}

/** Contrast is checked on every intended surface, including colours between their luminances. */
function passes(colour: string, surfaces: Surface[], ratio = 4.5): boolean {
	return surfaces.every((surface) => contrast(colour, surface.colour) >= (surface.ratio ?? ratio));
}

function validateReadable(colour: string, surfaces: Surface[], key: string, ratio = 4.5): string {
	for (const surface of surfaces) {
		const found = contrast(colour, surface.colour);
		const required = surface.ratio ?? ratio;
		if (found < required) {
			throw new Refused(`"${key}" holds ${found.toFixed(1)}:1 on the ${surface.name}, under ${required}:1`);
		}
	}
	return colour;
}

/** A stated tone is checked only where its semantic token is used. */
function statedTone(raw: Record<string, unknown>, key: string, surfaces: Surface[], ratio = 4.5): string | undefined {
	if (raw[key] === undefined) return undefined;
	return validateReadable(colourAt(raw, key), surfaces, key, ratio);
}

/**
 * Keep a colour that already passes. Otherwise take the smallest step toward
 * the ink that passes every intended surface. A single "worst" luminance is
 * not enough: a coloured token can sit between two surface luminances.
 */
function readableOn(colour: string, toward: string, surfaces: Surface[], ratio = 4.5): string {
	if (passes(colour, surfaces, ratio)) return colour;
	for (let step = 1; step <= 100; step++) {
		const next = mix(colour, toward, step / 100);
		if (passes(next, surfaces, ratio)) return next;
	}
	const names = [...new Set(surfaces.map((surface) => surface.name))];
	throw new Refused(`the ${names.join(', ')} leave no readable derived colour`);
}

function artworkLightness(base: number, h: number, polarity: SchemePolarity): number {
	const amplitude = polarity === 'light' ? 9 : 0;
	return base + amplitude * Math.max(0, Math.cos((h - 255) * (Math.PI / 180)));
}

function artworkColour(h: number, saturation: number, base: number, polarity: SchemePolarity): string {
	return hsl(h, Math.min(saturation + 14, 52), artworkLightness(base, h, polarity));
}

/** Every selected surface the root raised tokens meet while the artwork changes. */
function artworkSelectedSurfaces(base: number, raised: string, polarity: SchemePolarity): Surface[] {
	const surfaces: Surface[] = [];
	for (let h = 0; h < 360; h += 5) {
		for (const saturation of ARTWORK_SATURATIONS) {
			surfaces.push(selectedSurface(raised, artworkColour(h, saturation, base, polarity), 'artwork selected surface'));
		}
	}
	return surfaces;
}

/**
 * Search from Terminal's existing artwork lightness, preserving it when it
 * passes. Fill is checked under its label; text is checked on every surface
 * its semantic token serves. Raised text also meets the selected surface made
 * from the fill at the same hue and saturation. Dark rules keep the original
 * constant lightness; light rules keep the original nine-point blue lift.
 */
function artworkBase(
	kind: ArtworkKind,
	surfaces: Surface[],
	label: string,
	polarity: SchemePolarity,
	selected?: { raised: string; fillBase: number }
): number {
	const light = polarity === 'light';
	const strongDelta = light ? -8 : 10;
	const starting = light ? 29 : 70;
	const candidates = light
		? Array.from({ length: starting + 1 }, (_, at) => starting - at)
		: Array.from({ length: 101 - starting }, (_, at) => starting + at);
	const works = (base: number): boolean => {
		for (let h = 0; h < 360; h += 5) {
			const lightness = artworkLightness(base, h, polarity);
			for (const saturation of ARTWORK_SATURATIONS) {
				const accent = artworkColour(h, saturation, base, polarity);
				if (kind === 'fill') {
					const strong = hsl(h, Math.min(saturation + 18, 56), lightness + strongDelta);
					if (contrast(label, accent) < 4.5 || contrast(label, strong) < 4.5) return false;
				} else {
					const intended = selected
						? [
								...surfaces,
								selectedSurface(
									selected.raised,
									artworkColour(h, saturation, selected.fillBase, polarity),
									'selected surface'
								)
							]
						: surfaces;
					if (!passes(accent, intended)) return false;
				}
			}
		}
		return true;
	};
	for (const base of candidates) if (works(base)) return base;
	throw new Refused(`the ${kind} artwork accent has no readable lightness`);
}

function artworkRule(bases: Record<ArtworkKind, number>, polarity: SchemePolarity): string {
	const light = polarity === 'light';
	const strong = light ? '- 8%' : '+ 10%';
	const lightness = (base: number) =>
		light ? `calc(${base}% + 9% * max(0, cos((var(--art-h) - 255) * 1deg)))` : `${base}%`;
	return `--accent-l: ${lightness(bases.fill)};
	--accent: hsl(var(--art-h) min(calc(var(--art-s) + 14%), 52%) var(--accent-l));
	--accent-strong: hsl(var(--art-h) min(calc(var(--art-s) + 18%), 56%) calc(var(--accent-l) ${strong}));
	--accent-quiet: hsl(var(--art-h) min(calc(var(--art-s) + 6%), 44%) ${light ? '90%' : '30%'});
	--accent-text-l: ${lightness(bases.ordinary)};
	--accent-text: hsl(var(--art-h) min(calc(var(--art-s) + 14%), 52%) var(--accent-text-l));
	--accent-text-raised-l: ${lightness(bases.raised)};
	--accent-text-raised: hsl(var(--art-h) min(calc(var(--art-s) + 14%), 52%) var(--accent-text-raised-l));`;
}

function shadowRule(foreground: string, polarity: SchemePolarity): string {
	if (polarity === 'dark') {
		return `--shadow-mid: 0 6px 18px -12px rgb(0 0 0 / 0.7);
	--shadow-high: 0 18px 44px -24px rgb(0 0 0 / 0.85);
	--float-shadow:
		0 14px 36px -24px rgb(0 0 0 / 0.85),
		0 2px 8px -5px rgb(0 0 0 / 0.5);`;
	}
	const ink = rgb(foreground).join(' ');
	return `--shadow-mid: 0 4px 12px -8px rgb(${ink} / 0.16);
	--shadow-high: 0 16px 36px -24px rgb(${ink} / 0.18);
	--float-shadow:
		0 12px 30px -22px rgb(${ink} / 0.18),
		0 2px 6px -4px rgb(${ink} / 0.1);`;
}

// ── Files ──────────────────────────────────────────────────────────────────

export class Refused extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status = 400, code = 'invalid_scheme') {
		super(message);
		this.name = 'Refused';
		this.status = status;
		this.code = code;
	}
}

function colourAt(raw: Record<string, unknown>, key: string, fallback?: string): string {
	const value = raw[key];
	if (value === undefined && fallback !== undefined) return fallback;
	if (typeof value !== 'string' || !HEX.test(value)) throw new Refused(`"${key}" is not a colour written #rrggbb`);
	return value.toLowerCase();
}

/**
 * A tone the file states in place of the one made for it. Held to 4.5:1 on the
 * ground, where the themes' own are measured: Liquid's faint tone holds 4.98:1
 * there and 4.33:1 on its surface.
 */
function toneAt(raw: Record<string, unknown>, key: string, ground: string, made: () => string, label = key): string {
	if (raw[key] === undefined) return made();
	const tone = colourAt(raw, key);
	if (contrast(tone, ground) < 4.5) {
		throw new Refused(`"${label}" holds ${contrast(tone, ground).toFixed(1)}:1 on the ground, under 4.5:1`);
	}
	return tone;
}

/** Version 2 states polarity; version 1 and an omitted value stay dark. */
function polarityAt(raw: Record<string, unknown>): SchemePolarity {
	if (raw.polarity === undefined) return 'dark';
	if (raw.polarity !== 'dark' && raw.polarity !== 'light') {
		throw new Refused('"polarity" is not "dark" or "light"');
	}
	return raw.polarity;
}

/** Terminal's reader, shared by files and the built-in light registration. */
function terminalScheme(id: string, name: string, raw: Record<string, unknown>, polarity: SchemePolarity): CustomScheme {
	const light = polarity === 'light';
	const toward = light ? '#000000' : '#ffffff';
	const ground = colourAt(raw, 'ground');
	if (light && luminance(ground) < 0.6) throw new Refused('"ground" is too dark: a light Terminal scheme is drawn dark on light');
	if (!light && luminance(ground) > 0.06) throw new Refused('"ground" is too light: a dark Terminal scheme is drawn light on dark');

	const raised = colourAt(raw, 'raised');
	const foreground = colourAt(raw, 'foreground');
	const surface = colourAt(raw, 'surface', light ? mix(ground, '#ffffff', 0.35) : mix(ground, raised, 1 / 3));
	const sunken = colourAt(raw, 'sunken', mix(ground, '#000000', light ? 0.04 : 0.16));
	const hover = colourAt(raw, 'hover', mix(raised, foreground, 0.07));
	const active = colourAt(raw, 'active', mix(raised, foreground, 0.12));
	const ordinary: Surface[] = [{ name: 'surface', colour: surface }];
	const raisedSurfaces: Surface[] = [
		{ name: 'sunken surface', colour: sunken },
		{ name: 'raised surface', colour: raised },
		{ name: 'hover surface', colour: hover },
		{ name: 'active surface', colour: active }
	];
	if (contrast(foreground, surface) < 7) {
		throw new Refused(`"foreground" holds ${contrast(foreground, surface).toFixed(1)}:1 on the surface, under 7:1`);
	}

	// The ordinary tokens keep the version 1 panel derivation. Raised variants
	// start again from those published tones rather than stacking corrections.
	const madeText = fadeUntil(foreground, surface, surface, Math.max(7, contrast(foreground, surface) * 0.85));
	const text = statedTone(raw, 'text', ordinary, 4.6) ?? validateReadable(madeText, ordinary, 'text', 4.6);
	const madeMuted = fadeUntil(text, surface, surface, Math.max(5.3, 4.6 + 0.3 * (contrast(text, surface) - 4.6)));
	const muted = statedTone(raw, 'muted', ordinary) ?? validateReadable(madeMuted, ordinary, 'muted');
	const madeFaint = fadeUntil(text, surface, surface, 4.6);
	const faint = statedTone(raw, 'faint', ordinary) ?? validateReadable(madeFaint, ordinary, 'faint');

	const publishedPositive = colourAt(raw, 'positive', light ? '#17794a' : '#7fd48a');
	const publishedDanger = colourAt(raw, 'danger', light ? '#c22a2f' : '#e06c75');
	const positive = readableOn(publishedPositive, toward, ordinary);
	const danger = readableOn(publishedDanger, toward, ordinary);
	const hairline = colourAt(raw, 'hairline', raised);
	const border = colourAt(raw, 'border', active);
	const label = light ? surface : sunken;
	const fillBase = artworkBase('fill', [], label, polarity);
	const bases: Record<ArtworkKind, number> = {
		fill: fillBase,
		ordinary: artworkBase('ordinary', ordinary, label, polarity),
		raised: artworkBase('raised', raisedSurfaces, label, polarity, { raised, fillBase })
	};
	const scrim = light ? `rgb(${rgb(foreground).join(' ')})` : surface;

	const given = (typeof raw.accents === 'object' && raw.accents !== null && !Array.isArray(raw.accents) ? raw.accents : {}) as Record<
		string,
		unknown
	>;
	const fallbackAccent: Record<(typeof ACCENT_NAMES)[number], string> = {
		green: positive,
		amber: light ? '#955600' : '#e5c07b',
		cyan: light ? '#0b6b88' : '#56b6c2',
		violet: light ? '#6741c2' : '#c678dd',
		rose: danger,
		white: foreground
	};
	const selectedSurfaces = artworkSelectedSurfaces(fillBase, raised, polarity);
	const accents = ACCENT_NAMES.map((accent) => {
		const published = colourAt(given, accent, fallbackAccent[accent]);
		// Fills keep their published colour unless their own label needs it.
		const fill = shiftUntil(published, toward, label, 5);
		const strong = mix(fill, toward, light ? 0.3 : 0.35);
		if (contrast(label, fill) < 4.5 || contrast(label, strong) < 4.5) {
			throw new Refused(`"accents.${accent}" leaves no readable label`);
		}
		const selected = selectedSurface(raised, fill, `${accent} selected surface`);
		selectedSurfaces.push(selected);
		const ordinaryText = readableOn(published, toward, ordinary);
		const raisedText = readableOn(published, toward, [...raisedSurfaces, selected]);
		return `:root[data-theme='terminal'][data-scheme='${id}'][data-accent='${accent}'] {
	--accent: ${fill};
	--accent-strong: ${strong};
	--accent-quiet: ${mix(ground, fill, light ? 0.16 : 0.3)};
	--accent-text: ${ordinaryText};
	--accent-text-raised: ${raisedText};
	--art-h: ${hue(published)} !important;
	--art-s: 40% !important;
	--art-l: 52% !important;
}`;
	});
	// Every root raised token serves every fixed accent and artwork hue on
	// selected rows and controls, as well as the neutral raised surfaces.
	const rootRaisedSurfaces = [...raisedSurfaces, ...selectedSurfaces];
	const strongRaised = readableOn(foreground, toward, rootRaisedSurfaces);
	const defaultRaised = readableOn(text, toward, rootRaisedSurfaces);
	const mutedRaised = readableOn(muted, toward, rootRaisedSurfaces);
	const faintRaised = readableOn(faint, toward, rootRaisedSurfaces);
	const positiveRaised = readableOn(publishedPositive, toward, rootRaisedSurfaces);
	const dangerRaised = readableOn(publishedDanger, toward, rootRaisedSurfaces);

	const css = `/* ${id}.json */
:root[data-theme='terminal'][data-scheme='${id}'] {
	--bg-base: ${ground};
	--bg-sunken: ${sunken};
	--bg-surface: ${surface};
	--bg-raised: ${raised};
	--bg-hover: ${hover};
	--bg-active: ${active};
	--text-strong: ${foreground};
	--text-default: ${text};
	--text-muted: ${muted};
	--text-faint: ${faint};
	--text-strong-raised: ${strongRaised};
	--text-default-raised: ${defaultRaised};
	--text-muted-raised: ${mutedRaised};
	--text-faint-raised: ${faintRaised};
	--border-hairline: ${hairline};
	--border-strong: ${border};
	${artworkRule(bases, polarity)}
	--accent-contrast: ${label};
	--positive: ${positive};
	--danger: ${danger};
	--positive-raised: ${positiveRaised};
	--danger-raised: ${dangerRaised};
	${shadowRule(foreground, polarity)}
	--status-scrim: ${scrim};
	color-scheme: ${polarity};
}
${accents.join('\n')}`;
	return { id, name, base: 'terminal', polarity, ground, css };
}

/** The only id a file name or scheme address may carry. */
function checkId(id: string): void {
	if (typeof id !== 'string' || !ID.test(id)) throw new Refused('the file name is not lower-case letters, digits and hyphens, up to 40');
	if (RESERVED.has(id)) throw new Refused('a built-in scheme has that name');
}

/**
 * The scheme a file describes, or the reason it cannot be one. Exported for
 * the tests' sake as much as the loader's. `own` is for a theme's own file
 * (`OWN`): its colours go under the theme's root and not under a scheme's name.
 */
export function readScheme(id: string, input: unknown, own = false): CustomScheme {
	checkId(id);
	if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Refused('it is not a JSON object');
	const raw = input as Record<string, unknown>;
	if (raw.heddohon !== SCHEME_VERSION && raw.heddohon !== THEME_VERSION) {
		throw new Refused(`"heddohon" is not ${SCHEME_VERSION} or ${THEME_VERSION}, the versions this server reads`);
	}
	const name = typeof raw.name === 'string' ? raw.name.trim() : '';
	if (!name || name.length > 40) throw new Refused('"name" is missing or longer than 40 characters');
	if (raw.heddohon === THEME_VERSION) {
		const base = BASES[raw.base as keyof typeof BASES];
		if (typeof raw.base !== 'string' || !Object.prototype.hasOwnProperty.call(BASES, raw.base)) {
			throw new Refused(`"base" is not one of ${Object.keys(BASES).join(', ')}`);
		}
		if (base !== 'terminal') return paletteScheme(id, name, base, raw, own);
		return terminalScheme(id, name, raw, polarityAt(raw));
	}
	return terminalScheme(id, name, raw, 'dark');
}

/**
 * The smaller document the administrator's editor writes: Terminal data keys
 * only. The general reader stays compatible with the other theme files and
 * ignores unknown keys; this boundary refuses them instead.
 */
export function validateCustomScheme(id: string, input: unknown): StoredScheme {
	checkId(id);
	if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Refused('it is not a JSON object');
	const raw = input as Record<string, unknown>;
	if (raw.id !== undefined && raw.id !== id) throw new Refused('"id" does not match the scheme address');
	for (const key of Object.keys(raw)) {
		if (!DOCUMENT_KEYS.has(key)) throw new Refused(`"${key.slice(0, 80)}" is not a Terminal scheme data key`);
	}
	if (raw.heddohon === THEME_VERSION && raw.base !== undefined && raw.base !== 'terminal') {
		throw new Refused('the editor writes Terminal schemes only');
	}
	if (raw.accents !== undefined) {
		if (typeof raw.accents !== 'object' || raw.accents === null || Array.isArray(raw.accents)) {
			throw new Refused('"accents" is not an object');
		}
		for (const key of Object.keys(raw.accents)) {
			if (!(ACCENT_NAMES as readonly string[]).includes(key)) throw new Refused(`"accents.${key.slice(0, 80)}" is not a named accent`);
		}
	}
	const scheme = readScheme(id, raw);
	if (scheme.base !== 'terminal') throw new Refused('the editor writes Terminal schemes only');
	return storedScheme(id, raw, scheme);
}

function storedScheme(
	id: string,
	raw: Record<string, unknown>,
	scheme: CustomScheme,
	maxBytes = MAX_SCHEME_BYTES
): StoredScheme {
	// The reader trims the name for display. Store that same value so outer
	// whitespace cannot consume the canonical bound or reappear on export.
	const document: Record<string, unknown> = { id, ...raw, name: scheme.name };
	document.id = id;
	const json = `${JSON.stringify(document, null, 2)}\n`;
	if (Buffer.byteLength(json, 'utf8') > maxBytes) throw tooLarge(maxBytes);
	return { ...scheme, document, json };
}

function parsedJson(text: string, maxBytes: number): unknown {
	if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge(maxBytes);
	try {
		return JSON.parse(text);
	} catch {
		throw new Refused('it is not valid JSON', 400, 'invalid_json');
	}
}

/** Parse an editor document while it is still bounded, before the engine reads it. */
export function parseCustomScheme(id: string, text: string): StoredScheme {
	return validateCustomScheme(id, parsedJson(text, MAX_SCHEME_BYTES));
}

/** The general file reader has the store bound, not the editor's smaller cap. */
function parseFileScheme(id: string, text: string, maxBytes = MAX_SCHEME_STORE_BYTES): StoredScheme {
	const input = parsedJson(text, maxBytes);
	const scheme = readScheme(id, input);
	return storedScheme(id, input as Record<string, unknown>, scheme, maxBytes);
}

/**
 * A file colouring Liquid, Paper or Phosphor: the 18 colours of the theme's
 * root, derived from a few the way a Terminal scheme's are, and checked on the
 * surface most text sits on. The theme keeps its own layout, shapes, glass,
 * shadows and glow; only colour comes from the file.
 *
 * Paper is drawn dark on light and the other two light on dark, so a ground
 * the wrong way round is refused rather than drawn unreadable. `accent` is
 * `artwork` (or left out), and the theme takes its accent from the cover as it
 * does now, or a colour, taken toward the text until it holds 4.5:1 on the
 * surface, with its label in whichever of the ground and the text reads
 * better on it, at 4.5:1 or more.
 *
 * A theme's own file (`own`) goes under the selector its colours had in
 * `app.css`. Liquid's is the root's in every theme, which Terminal and
 * Phosphor then replace, and neither names a scheme, so a file from the data
 * directory wins over both.
 */
function paletteScheme(
	id: string,
	name: string,
	base: Exclude<SchemeBase, 'terminal'>,
	raw: Record<string, unknown>,
	own: boolean
): CustomScheme {
	const light = base === 'light';
	const ground = colourAt(raw, 'ground');
	if (light && luminance(ground) < 0.6) throw new Refused('"ground" is too dark: Paper is drawn dark on light');
	if (!light && luminance(ground) > 0.06) throw new Refused(`"ground" is too light: ${base === 'dark' ? 'Liquid' : 'Phosphor'} is drawn light on dark`);
	const raised = colourAt(raw, 'raised');
	const foreground = colourAt(raw, 'foreground');
	const surface = colourAt(raw, 'surface', mix(ground, raised, 0.5));
	if (contrast(foreground, surface) < 7) {
		throw new Refused(`"foreground" holds ${contrast(foreground, surface).toFixed(1)}:1 on the surface, under 7:1`);
	}
	const text = colourAt(raw, 'text', fadeUntil(foreground, surface, surface, Math.max(7, contrast(foreground, surface) * 0.85)));
	if (contrast(text, surface) < 4.6) throw new Refused(`"text" holds ${contrast(text, surface).toFixed(1)}:1 on the surface, under 4.6:1`);
	const muted = toneAt(raw, 'muted', ground, () =>
		fadeUntil(text, surface, surface, Math.max(5.3, 4.6 + 0.3 * (contrast(text, surface) - 4.6)))
	);
	const faint = toneAt(raw, 'faint', ground, () => fadeUntil(text, surface, surface, 4.6));
	const through = (typeof raw.through === 'object' && raw.through !== null ? raw.through : {}) as Record<string, unknown>;
	const mutedThrough = toneAt(through, 'muted', ground, () => mix(muted, foreground, 0.35), 'through.muted');
	const faintThrough = toneAt(through, 'faint', ground, () => mix(faint, foreground, 0.35), 'through.faint');
	const toward = light ? '#000000' : '#ffffff';
	const fixed = (colour: string) => shiftUntil(colour, light ? '#000000' : '#ffffff', surface, 4.5);
	const positive = fixed(colourAt(raw, 'positive', light ? '#2f7d4f' : '#7fc8a9'));
	const danger = fixed(colourAt(raw, 'danger', light ? '#b3323d' : '#e0777f'));

	let accent = '';
	if (raw.accent !== undefined && raw.accent !== 'artwork') {
		const shown = fixed(colourAt(raw, 'accent'));
		const label = contrast(ground, shown) >= contrast(foreground, shown) ? ground : foreground;
		if (contrast(label, shown) < 4.5) {
			throw new Refused(`"accent" holds ${contrast(label, shown).toFixed(1)}:1 under its label, under 4.5:1`);
		}
		accent = `
	--accent: ${shown};
	--accent-strong: ${mix(shown, toward, 0.3)};
	--accent-quiet: ${mix(ground, shown, 0.3)};
	--accent-contrast: ${label};
	--art-h: ${hue(shown)} !important;
	--art-s: 40% !important;
	--art-l: 52% !important;`;
	}

	const selector = !own
		? `:root[data-theme='${base}'][data-scheme='${id}']`
		: base === 'dark'
			? `:root,\n[data-theme='dark']`
			: `[data-theme='${base}']`;
	const css = `/* ${id}.json */
${selector} {
	--bg-base: ${ground};
	--bg-sunken: ${colourAt(raw, 'sunken', mix(ground, '#000000', light ? 0.04 : 0.16))};
	--bg-surface: ${surface};
	--bg-raised: ${raised};
	--bg-hover: ${colourAt(raw, 'hover', mix(raised, foreground, 0.07))};
	--bg-active: ${colourAt(raw, 'active', mix(raised, foreground, 0.12))};
	--text-strong: ${foreground};
	--text-default: ${text};
	--text-muted: ${muted};
	--text-faint: ${faint};
	--text-muted-through: ${mutedThrough};
	--text-faint-through: ${faintThrough};
	--border-hairline: ${colourAt(raw, 'hairline', mix(ground, foreground, 0.08))};
	--border-strong: ${colourAt(raw, 'border', mix(ground, foreground, 0.18))};
	--positive: ${positive};
	--danger: ${danger};${accent}
}`;
	return { id, name, base, polarity: light ? 'light' : 'dark', ground, css };
}

/**
 * Liquid's and Paper's own colours (#182): the app draws itself by the path
 * it offers. Read as the module loads, so a file that is refused stops the
 * build and not a page.
 */
const OWN = { dark: readScheme('liquid', liquid, true), light: readScheme('paper', paper, true) };

/** Each one's ground, for `theme-color` (`THEME_GROUND` in `settings.ts`). */
export const OWN_GROUND = { dark: OWN.dark.ground, light: OWN.light.ground };

/** Built-ins with hand-written input are drawn by the same reader as files. */
export const BUILT_IN_SCHEME_CSS = TERMINAL_SCHEMES.flatMap((entry: TerminalSchemeRegistration) => {
	if (!entry.input) return [];
	const scheme = terminalScheme(entry.id, entry.name, { ...entry.input, ground: entry.ground }, entry.polarity);
	return [scheme.css.replace(`/* ${entry.id}.json */`, `/* built-in ${entry.id} */`)];
});

let loaded: StoredScheme[] | null = null;

/** The one directory the editor may write. A link to elsewhere is not that directory. */
function themesDirectory(create = false, dataDir?: string): string {
	const dir = join(dataDir ?? config().dataDir, 'themes');
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
		if (!create) throw new Refused('that scheme does not exist', 404, 'scheme_not_found');
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		stat = lstatSync(dir);
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Refused('the themes location is not a real directory', 409, 'unsafe_scheme_target');
	}
	return dir;
}

function tooLarge(maxBytes = MAX_SCHEME_BYTES): Refused {
	return new Refused(`a scheme document is at most ${maxBytes} bytes`, 413, 'scheme_too_large');
}

function storeFull(): Refused {
	return new Refused(
		`the scheme store holds at most ${MAX_SCHEME_FILES} files and ${MAX_SCHEME_STORE_BYTES} bytes of canonical JSON`,
		413,
		'scheme_store_full'
	);
}

/** Local paths and operating-system errors stay out of the API answer. */
function storeFailed(): Refused {
	return new Refused('the scheme store could not be read or written', 500, 'scheme_store_failed');
}

function asStoreFailure(err: unknown): Refused {
	return err instanceof Refused ? err : storeFailed();
}

/** Read one regular file without following a last-component symbolic link. */
function readFileScheme(id: string, dir = themesDirectory(), editor = false): StoredScheme {
	const maxBytes = MAX_SCHEME_STORE_BYTES;
	checkId(id);
	const path = join(dir, `${id}.json`);
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) {
			throw new Refused('a scheme file may not be a symbolic link', 409, 'unsafe_scheme_target');
		}
		// In particular, refuse a FIFO before open(2) can wait for a writer.
		if (!stat.isFile()) throw new Refused('a scheme target is not a regular file', 409, 'unsafe_scheme_target');
	} catch (err) {
		if (err instanceof Refused) throw err;
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			throw new Refused('that scheme does not exist', 404, 'scheme_not_found');
		}
		throw err;
	}
	let fd: number;
	try {
		// The nonblocking flag closes the race between lstat and open. It has no
		// effect on a regular file, and fstat below still checks what was opened.
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') throw new Refused('that scheme does not exist', 404, 'scheme_not_found');
		if (code === 'ELOOP') throw new Refused('a scheme file may not be a symbolic link', 409, 'unsafe_scheme_target');
		throw err;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Refused('a scheme target is not a regular file', 409, 'unsafe_scheme_target');
		if (stat.size > maxBytes) throw tooLarge(maxBytes);
		const buffer = Buffer.allocUnsafe(maxBytes + 1);
		let total = 0;
		while (total <= maxBytes) {
			const count = readSync(fd, buffer, total, maxBytes + 1 - total, null);
			if (count === 0) break;
			total += count;
		}
		if (total > maxBytes) throw tooLarge(maxBytes);
		const scheme = parseFileScheme(id, buffer.toString('utf8', 0, total), maxBytes);
		if (editor) {
			// General parsing comes first, so a large Liquid, Paper or Phosphor file
			// keeps its own refusal. Only a Terminal file takes the editor cap.
			if (scheme.base !== 'terminal') {
				throw new Refused('the editor reads Terminal schemes only', 409, 'terminal_scheme_required');
			}
			if (total > MAX_SCHEME_BYTES || Buffer.byteLength(scheme.json, 'utf8') > MAX_SCHEME_BYTES) throw tooLarge();
		}
		return scheme;
	} finally {
		closeSync(fd);
	}
}

/** A Terminal file for the editor, validated again on every read. */
export function readCustomScheme(id: string): StoredScheme {
	try {
		return readFileScheme(id, themesDirectory(), true);
	} catch (err) {
		throw asStoreFailure(err);
	}
}

interface SchemeScan {
	schemes: StoredScheme[];
	ids: Set<string>;
	files: number;
	bytes: number;
	limited: boolean;
	failed: boolean;
}

/** Read at most 65 scheme file names and 1 MiB of canonical JSON. */
function scanSchemeDirectory(dir: string): SchemeScan {
	const scan: SchemeScan = { schemes: [], ids: new Set(), files: 0, bytes: 0, limited: false, failed: false };
	const directory = opendirSync(dir);
	try {
		for (;;) {
			const entry = directory.readSync();
			if (entry === null) break;
			const file = entry.name;
			if (!file.endsWith('.json')) continue;
			const id = file.slice(0, -'.json'.length);
			scan.files += 1;
			scan.ids.add(id);
			if (scan.files > MAX_SCHEME_FILES) {
				scan.limited = true;
				break;
			}
			try {
				const scheme = readFileScheme(id, dir);
				const bytes = Buffer.byteLength(scheme.json, 'utf8');
				if (scan.bytes + bytes > MAX_SCHEME_STORE_BYTES) {
					scan.limited = true;
					break;
				}
				scan.schemes.push(scheme);
				scan.bytes += bytes;
			} catch (err) {
				log.warn('scheme-refused', { file, detail: err instanceof Refused ? err.message : reason(err) });
				if (err instanceof Refused) {
					if (err.code === 'scheme_too_large') {
						scan.limited = true;
						break;
					}
				} else {
					scan.failed = true;
				}
			}
		}
	} finally {
		directory.closeSync();
	}
	scan.schemes.sort((a, b) => a.id.localeCompare(b.id));
	return scan;
}

/** The schemes in `themes/` in the data directory, read on the first complete scan. */
export function customSchemes(): StoredScheme[] {
	if (loaded) return loaded;
	let dataDir: string;
	try {
		dataDir = config().dataDir;
	} catch {
		// Not set up yet: the setup page is drawn in the defaults. A later call
		// must read the configuration again rather than hold this empty answer.
		return [];
	}
	let dir: string;
	try {
		dir = themesDirectory(false, dataDir);
	} catch (err) {
		if (!(err instanceof Refused && err.code === 'scheme_not_found') && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
			log.warn('schemes-unreadable', { dir: join(dataDir, 'themes'), detail: reason(err) });
		}
		return [];
	}
	let scan: SchemeScan;
	try {
		scan = scanSchemeDirectory(dir);
	} catch (err) {
		log.warn('schemes-unreadable', { dir, detail: reason(err) });
		return [];
	}
	// A partial answer is served within the bound, but a later call retries the
	// directory after a limit or local read failure has been cleared.
	if (!scan.limited && !scan.failed) loaded = scan.schemes;
	else log.warn('schemes-unreadable', { dir, detail: scan.limited ? 'scheme store limit reached' : 'scheme file read failed' });
	if (scan.schemes.length) log.info('schemes-loaded', { schemes: scan.schemes.map((scheme) => scheme.id).join(', ') });
	return scan.schemes;
}

/** Drop the held files after an editor write, then read them again at once. */
export function reloadCustomSchemes(): StoredScheme[] {
	loaded = null;
	return customSchemes();
}

function checkTarget(path: string): void {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Refused('a scheme target is not a regular file', 409, 'unsafe_scheme_target');
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
	}
}

/** Validate, write beside the target, and atomically rename it into place. */
export function saveCustomScheme(id: string, input: unknown): StoredScheme {
	try {
		const scheme = validateCustomScheme(id, input);
		const dir = themesDirectory(true);
		const target = join(dir, `${id}.json`);
		checkTarget(target);
		const scan = scanSchemeDirectory(dir);
		if (scan.failed) throw storeFailed();
		if (scan.limited) throw storeFull();
		let previous: StoredScheme | null = null;
		try {
			previous = readFileScheme(id, dir);
			if (previous.base !== 'terminal') {
				throw new Refused('the editor replaces Terminal schemes only', 409, 'terminal_scheme_required');
			}
		} catch (err) {
			// An invalid regular file can be replaced with a valid one. A valid file
			// for another theme may not be taken over by the Terminal editor.
			if (!(err instanceof Refused) || err.code === 'terminal_scheme_required' || err.code === 'unsafe_scheme_target') throw err;
		}
		const scannedPrevious = scan.schemes.find((entry) => entry.id === id);
		const previousBytes = scannedPrevious ? Buffer.byteLength(scannedPrevious.json, 'utf8') : 0;
		const files = scan.files + (scan.ids.has(id) ? 0 : 1);
		const bytes = scan.bytes - previousBytes + Buffer.byteLength(scheme.json, 'utf8');
		if (files > MAX_SCHEME_FILES || bytes > MAX_SCHEME_STORE_BYTES) throw storeFull();
		const temporary = join(dir, `.${id}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
		let fd: number | null = null;
		try {
			fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
			writeFileSync(fd, scheme.json, 'utf8');
			fsyncSync(fd);
			closeSync(fd);
			fd = null;
			renameSync(temporary, target);
		} finally {
			if (fd !== null) closeSync(fd);
			try {
				unlinkSync(temporary);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
			}
		}
		reloadCustomSchemes();
		return scheme;
	} catch (err) {
		throw asStoreFailure(err);
	}
}

/** Unlink is the atomic delete; the cached list is reloaded after it succeeds. */
export function deleteCustomScheme(id: string): StoredScheme {
	try {
		const scheme = readCustomScheme(id);
		const dir = themesDirectory();
		const target = join(dir, `${id}.json`);
		checkTarget(target);
		unlinkSync(target);
		reloadCustomSchemes();
		return scheme;
	} catch (err) {
		throw asStoreFailure(err);
	}
}

/** The complete stylesheet, held against the scheme list it was made from. */
let heldStyle: { schemes: StoredScheme[]; css: string } | null = null;

/**
 * What the page's head takes: Liquid's and Paper's own colours, Liquid's
 * first as they stood in `app.css`, then registered and file-based schemes.
 * Held until the scheme list changes: `customSchemes` returns the same array
 * while its cache is fresh, and a save or delete replaces it.
 */
export function colourStyle(): string {
	const schemes = customSchemes();
	if (heldStyle?.schemes === schemes) return heldStyle.css;
	const builtIn = BUILT_IN_SCHEME_CSS.length
		? `<style id="hh-builtin-schemes">\n${BUILT_IN_SCHEME_CSS.join('\n')}\n</style>`
		: '';
	const custom = schemes.length ? `<style id="hh-schemes">\n${schemes.map((scheme) => scheme.css).join('\n')}\n</style>` : '';
	const css = `<style id="hh-themes">\n${OWN.dark.css}\n${OWN.light.css}\n</style>${builtIn}${custom}`;
	heldStyle = { schemes, css };
	return css;
}
