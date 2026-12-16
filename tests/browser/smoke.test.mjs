/**
 * The cross-browser smoke subset: signing in, the signed-in pages, the player
 * controls, the theme surfaces and the two page transitions. Chromium runs it
 * with the full suite; `npm run test:browser:smoke` runs it in WebKit and
 * Firefox (issue #405).
 *
 *   npm run build
 *   HH_BROWSER=webkit node --test tests/browser/smoke.test.mjs
 *
 * Runs the built app against the mock servers of `tests/e2e`; see `suite.mjs`.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { silentWav } from '../e2e/mocks.mjs';
import { subsonic, app, browser, context, watchedPage, playable, setUpSuite } from './suite.mjs';

setUpSuite();

/** Settings shared by every account on the mock server. */
const settings = (patch) =>
	context.request.patch(`${app.url}/api/settings`, { data: patch, headers: { origin: app.url } });
const liquid = () => settings({ theme: 'dark', scheme: 'heddohon', accent: 'artwork', dots: 'faint', playerArt: 'dither' });

/**
 * Stubs the media element's play and pause so the transport controls change
 * state on a machine with no audio output server. Firefox reports
 * `OnMediaSinkAudioError` on Linux runners and passes the track over, which
 * would make the controls untestable there; playback itself is covered in
 * Chromium by the full suite.
 */
async function stubPlayback(page) {
	await page.addInitScript(() => {
		const paused = new WeakMap();
		Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
			configurable: true,
			get() {
				return paused.get(this) ?? true;
			}
		});
		HTMLMediaElement.prototype.play = function () {
			paused.set(this, false);
			this.dispatchEvent(new Event('play'));
			this.dispatchEvent(new Event('playing'));
			return Promise.resolve();
		};
		HTMLMediaElement.prototype.pause = function () {
			paused.set(this, true);
			this.dispatchEvent(new Event('pause'));
		};
	});
}

describe('signed-in pages', () => {
	test('signs in from the gate and every page loads with an empty console', async () => {
		const fresh = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		const page = await fresh.newPage();
		const problems = [];
		page.on('console', (message) => {
			if (message.type() === 'error') problems.push(`${page.url()}: ${message.text()}`);
		});
		page.on('pageerror', (err) => problems.push(`${page.url()}: ${err.message}`));
		try {
			await page.goto(`${app.url}/`, { waitUntil: 'networkidle' });
			assert.match(page.url(), /\/login\?next=%2F$/);
			await page.getByLabel('Username').fill('testuser');
			await page.getByLabel('Password').fill('testpass');
			await page.getByRole('button', { name: 'Sign in', exact: true }).click();
			await page.waitForURL((url) => url.pathname === '/', { timeout: 15_000 });
			await page.waitForLoadState('networkidle');
			// Firefox logs a font download aborted by the next navigation as a
			// console error; let the page's fonts settle before leaving it.
			await page.evaluate(() => document.fonts.ready);

			const paths = [
				'/',
				'/albums',
				'/albums/al1',
				'/artists',
				'/artists/ar1',
				'/favourites',
				'/genres',
				'/radio',
				'/library',
				'/playlists',
				'/playlists/import',
				'/folders',
				'/folders/d-al1',
				'/history',
				'/screen',
				'/stats',
				'/stats/recap',
				'/stats/recap/story',
				'/search?q=song',
				'/people',
				'/settings'
			];
			for (const path of paths) {
				const response = await page.goto(app.url + path, { waitUntil: 'networkidle' });
				assert.equal(response?.status(), 200, path);
			}
		} finally {
			await fresh.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the player controls', () => {
	test('play, pause, skip, shuffle and repeat work from the panel', async (t) => {
		playable(t);
		const { page, problems } = await watchedPage();
		const panel = page.locator('aside.panel');
		await stubPlayback(page);
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: 'Play Song 1a', exact: true }).click();
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1a');
			await panel.getByRole('button', { name: 'Pause', exact: true }).waitFor();

			await panel.getByRole('button', { name: 'Pause', exact: true }).click();
			await panel.getByRole('button', { name: 'Play', exact: true }).waitFor();
			await panel.getByRole('button', { name: 'Play', exact: true }).click();
			await panel.getByRole('button', { name: 'Pause', exact: true }).waitFor();

			await panel.getByRole('button', { name: 'Next track' }).click();
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1b');
			await panel.getByRole('button', { name: 'Previous track' }).click();
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1a');

			const shuffle = panel.getByRole('button', { name: 'Shuffle' });
			await shuffle.click();
			assert.equal(await shuffle.getAttribute('aria-pressed'), 'true');
			await shuffle.click();
			assert.equal(await shuffle.getAttribute('aria-pressed'), 'false');

			const repeat = panel.getByRole('button', { name: /^Repeat:/ });
			const before = await repeat.getAttribute('aria-label');
			await repeat.click();
			await page.waitForFunction(
				(previous) => document.querySelector('aside.panel button[aria-label^="Repeat:"]')?.getAttribute('aria-label') !== previous,
				before
			);
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('theme surfaces', () => {
	/*
	 * The smoke check of what the themes look like: Liquid's frosted glass and
	 * lit rim, Terminal and Phosphor as opaque panes over the ground alone, and
	 * Paper's parchment ground. The full suite measures every colour and scheme
	 * in Chromium; this catches a surface that stops rendering in another
	 * engine.
	 */
	test('Liquid glass, Terminal and Phosphor panes, and Paper ground render as drawn', async () => {
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		subsonic.state.coverColors.set('al-37', [220, 60, 30]);
		const { page, problems } = await watchedPage();
		await stubPlayback(page);
		try {
			await liquid();
			await page.goto(app.url + '/albums/al37', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: 'Play Song 37a', exact: true }).click();
			await page.locator('aside.panel').getByRole('button', { name: 'Pause', exact: true }).waitFor();
			await page.goto(app.url + '/library', { waitUntil: 'networkidle' });
			// As long as the room takes to reach the cover's colour.
			await page.waitForTimeout(2200);
			const liquidSeen = await page.evaluate(() => {
				const rail = document.querySelector('nav.rail');
				const tile = document.querySelector('main .way');
				const wash = getComputedStyle(rail, '::after');
				const canvas = document.createElement('canvas').getContext('2d');
				canvas.fillStyle = getComputedStyle(tile).backgroundColor;
				canvas.fillRect(0, 0, 1, 1);
				const [r, , b] = canvas.getImageData(0, 0, 1, 1).data;
				const blur = (el) => {
					const style = getComputedStyle(el);
					return style.backdropFilter || style.webkitBackdropFilter || 'none';
				};
				return {
					images: [getComputedStyle(rail).backgroundImage, getComputedStyle(tile).backgroundImage],
					mask: wash.maskImage || wash.webkitMaskImage,
					warm: r - b,
					rim: getComputedStyle(rail).boxShadow,
					blur: [blur(rail), blur(document.querySelector('aside.panel'))]
				};
			});
			assert.deepEqual(liquidSeen.images, ['none', 'none'], 'no grain and no fade on the glass');
			assert.equal(liquidSeen.mask, 'none', "the rail's wash is even, not faded down");
			assert.ok(liquidSeen.warm >= 4, `a tile's ground takes the red cover: ${liquidSeen.warm}`);
			assert.match(liquidSeen.rim, /rgba\(255, 255, 255, 0\.3\) 0px 1px 0px 0px inset/, `the rail's rim: ${liquidSeen.rim}`);
			assert.ok(liquidSeen.blur.every((value) => value !== 'none'), `the glass is not blurred: ${liquidSeen.blur}`);

			for (const [theme, ground, face] of [
				['terminal', 'rgb(8, 9, 10)', 'Heddohon Terminal'],
				['phosphor', 'rgb(10, 11, 12)', 'Barlow']
			]) {
				await settings({ theme });
				await page.goto(app.url + '/albums/al37', { waitUntil: 'networkidle' });
				const seen = await page.evaluate(() => {
					const rail = document.querySelector('nav.rail');
					const panel = document.querySelector('aside.panel');
					return {
						theme: document.documentElement.dataset.theme,
						blur: [getComputedStyle(rail).backdropFilter, getComputedStyle(panel).backdropFilter],
						tint: [getComputedStyle(rail, '::before').display, getComputedStyle(rail, '::after').display],
						radius: getComputedStyle(rail).borderTopLeftRadius,
						canvas: getComputedStyle(document.documentElement).backgroundColor,
						face: getComputedStyle(document.body).fontFamily.split(',')[0].replaceAll('"', '').trim()
					};
				});
				assert.equal(seen.theme, theme);
				assert.deepEqual(seen.blur, ['none', 'none'], `${theme}: panes are see-through`);
				assert.deepEqual(seen.tint, ['none', 'none'], `${theme}: a tint layer is painted`);
				assert.equal(seen.radius, '6px', `${theme}: the rail corner`);
				assert.equal(seen.canvas, ground, `${theme}: the canvas took the cover's colour`);
				assert.equal(seen.face, face, `${theme}: the face`);
			}

			await settings({ theme: 'light' });
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			const paper = await page.evaluate(() => ({
				theme: document.documentElement.dataset.theme,
				ground: getComputedStyle(document.documentElement).getPropertyValue('--bg-base').trim(),
				painted: getComputedStyle(document.body).backgroundColor
			}));
			assert.equal(paper.theme, 'light');
			assert.equal(paper.ground, '#f0e7d5');
			assert.equal(paper.painted, 'rgb(240, 231, 213)');
		} finally {
			await liquid();
			subsonic.state.audio = null;
			subsonic.state.coverColors.delete('al-37');
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('page transitions', () => {
	test('a card click morphs the sleeve and captures nothing else', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			await page.evaluate(() => {
				window.__captured = null;
				const look = () => {
					const running = document
						.getAnimations()
						.map((a) => a.effect?.pseudoElement ?? '')
						.filter((name) => name.startsWith('::view-transition'));
					if (running.length === 0) return requestAnimationFrame(look);
					window.__captured = [...new Set(running)];
				};
				requestAnimationFrame(look);
			});
			await page.locator('a.card').nth(1).click({ position: { x: 20, y: 20 } });
			await page.waitForFunction(() => window.__captured !== null, null, { timeout: 5000 });
			const captured = await page.evaluate(() => window.__captured);

			assert.ok(captured.some((name) => name.includes('sleeve-art')), `no sleeve in ${captured}`);
			assert.deepEqual(
				captured.filter((name) => !name.includes('sleeve-art')),
				[],
				'something besides the sleeve was captured'
			);
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('a page opened from the rail rises in under the room veil', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			await page.evaluate(() => {
				window.__veil = 0;
				const look = () => {
					if (document.querySelector('.page-veil')) window.__veil += 1;
					requestAnimationFrame(look);
				};
				requestAnimationFrame(look);
			});
			await page.locator('nav.rail a[href="/artists"]').click();
			await page.waitForURL((url) => url.pathname === '/artists');
			await page.waitForFunction(() => window.__veil > 0, null, { timeout: 5000 });
			await page.locator('main.content a[href^="/artists/"]').first().waitFor();
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});
