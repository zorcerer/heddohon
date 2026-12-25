/**
 * Choices shared by Settings, Terminal's command line and the scheme engine.
 * This module is pure data: the browser and the server can both import it.
 */

export type SchemePolarity = 'dark' | 'light';

export interface TerminalSchemeRegistration {
	id: string;
	name: string;
	ground: string;
	polarity: SchemePolarity;
	/** The hand-written colours the engine derives the rest of a scheme from. */
	input?: Record<string, unknown>;
}

/** Terminal's built-in schemes, in the order Settings and the command line offer them. */
export const TERMINAL_SCHEMES = [
	{ id: 'heddohon', name: 'Heddohon', ground: '#08090a', polarity: 'dark' },
	{
		id: 'heddohon-light',
		name: 'Heddohon Light',
		ground: '#f4f5f6',
		polarity: 'light',
		input: {
			raised: '#e9ebee',
			foreground: '#111315',
			surface: '#fbfbfc',
			sunken: '#eceef0',
			hover: '#e1e4e8',
			active: '#d6dade',
			text: '#33373c',
			muted: '#585b60',
			faint: '#6d6f73',
			hairline: '#dfe2e6',
			border: '#c9ced4',
			positive: '#17794a',
			danger: '#c22a2f',
			accents: {
				green: '#167333',
				amber: '#955600',
				cyan: '#0b6b88',
				violet: '#6741c2',
				rose: '#b3245a',
				white: '#111315'
			}
		}
	},
	{ id: 'nord', name: 'Nord', ground: '#2e3440', polarity: 'dark' },
	{ id: 'dracula', name: 'Dracula', ground: '#282a36', polarity: 'dark' },
	{ id: 'gruvbox', name: 'Gruvbox', ground: '#282828', polarity: 'dark' },
	{ id: 'catppuccin', name: 'Catppuccin', ground: '#1e1e2e', polarity: 'dark' },
	{ id: 'tokyo-night', name: 'Tokyo Night', ground: '#1a1b26', polarity: 'dark' },
	{ id: 'solarized', name: 'Solarized', ground: '#002b36', polarity: 'dark' },
	{ id: 'one-dark', name: 'One Dark', ground: '#282c34', polarity: 'dark' },
	{ id: 'monokai', name: 'Monokai', ground: '#272822', polarity: 'dark' },
	{ id: 'everforest', name: 'Everforest', ground: '#2d353b', polarity: 'dark' }
] as const satisfies readonly TerminalSchemeRegistration[];

/** The public setting values, kept as names rather than a new account setting. */
export const SCHEMES: readonly string[] = TERMINAL_SCHEMES.map((scheme) => scheme.id);

/** A built-in scheme's ground, for the page's `theme-color`. */
export function schemeGround(id: string): string | undefined {
	return TERMINAL_SCHEMES.find((scheme) => scheme.id === id)?.ground;
}
