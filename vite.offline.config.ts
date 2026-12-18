import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Lightning CSS encodes versions as (major << 16) | (minor << 8) | patch. */
const browser = (major: number, minor = 0, patch = 0) => (major << 16) | (minor << 8) | patch;

const targets = {
	chrome: browser(111),
	edge: browser(111),
	firefox: browser(128),
	safari: browser(16, 4)
};

/** The offline Downloads page packaged in the desktop app, built from the shared layout and player. */
export default defineConfig({
	root: here('./src/offline-desktop'),
	publicDir: here('./static'),
	base: '/',
	css: { lightningcss: { targets } },
	build: {
		outDir: here('./electron/offline-ui'),
		emptyOutDir: true,
		cssMinify: 'lightningcss',
		assetsInlineLimit: 0,
		target: ['chrome111', 'firefox128', 'safari16.4']
	},
	plugins: [
		tailwindcss(),
		svelte({
			compilerOptions: {
				runes: ({ filename }) => (filename.split(/[/\\]/).includes('node_modules') ? undefined : true)
			}
		})
	],
	resolve: {
		alias: [
			{ find: /^\$app\/env$/, replacement: here('./src/offline-desktop/shims/env.ts') },
			{ find: /^\$app\/navigation$/, replacement: here('./src/offline-desktop/shims/navigation.ts') },
			{ find: /^\$app\/state$/, replacement: here('./src/offline-desktop/shims/state.ts') },
			{ find: /^#lib\//, replacement: here('./src/lib') + '/' }
		]
	}
});
