/**
 * Accessibility: axe on the signed-in pages and the main keyboard flows.
 *
 *   npm run build
 *   node --test tests/browser/accessibility.test.mjs
 *
 * Runs the built app against the mock servers of `tests/e2e`; see `suite.mjs`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { app, browser, context, playable, setUpSuite, watchedPage } from './suite.mjs';

const axeSource = readFileSync(new URL('../../node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');

setUpSuite();

/** Runs axe over the page and returns a short list of what it refused. */
async function axeViolations(page, ignored = []) {
	await page.evaluate(axeSource);
	return page.evaluate(
		async (ignored) => {
			const report = await axe.run(document, {
				resultTypes: ['violations'],
				rules: Object.fromEntries(ignored.map((id) => [id, { enabled: false }]))
			});
			return report.violations.map((violation) => ({
				id: violation.id,
				impact: violation.impact,
				targets: violation.nodes.map((node) => node.target.join(' '))
			}));
		},
		ignored
	);
}

async function assertNoViolations(page, label, ignored = []) {
	const violations = await axeViolations(page, ignored);
	assert.deepEqual(violations, [], `${label}: ${JSON.stringify(violations)}`);
}

describe('axe on signed-in pages', () => {
	test('no page has an axe violation', async () => {
		const { page, problems } = await watchedPage();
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
			'/playlists/pl1',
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
			'/settings',
			'/downloads'
		];
		try {
			for (const path of paths) {
				const response = await page.goto(app.url + path, { waitUntil: 'networkidle' });
				assert.equal(response?.status(), 200, path);
				await assertNoViolations(page, path);
			}
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the viewport meta leaves zoom on', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			const viewport = await page.locator('meta[name="viewport"]').getAttribute('content');
			assert.doesNotMatch(viewport ?? '', /user-scalable\s*=\s*no/i);
			assert.doesNotMatch(viewport ?? '', /maximum-scale\s*=\s*1(?:\.0+)?\b/i);
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the player from the keyboard', () => {
	test('Space and Enter run the transport, and the panel and queue pass axe', async (t) => {
		playable(t);
		const { page, problems } = await watchedPage();
		const panel = page.locator('aside.panel');
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			const rowPlay = page.getByRole('button', { name: 'Play Song 1a', exact: true });
			await rowPlay.focus();
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1a');
			await panel.getByRole('button', { name: 'Pause', exact: true }).waitFor();

			// Space on a focused button is that button's press: it skips to the next
			// track rather than reaching the player's global Space toggle.
			const next = panel.getByRole('button', { name: 'Next track' });
			await next.focus();
			await page.keyboard.press('Space');
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1b');

			const previous = panel.getByRole('button', { name: 'Previous track' });
			await previous.focus();
			await page.keyboard.press('Space');
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1a');

			const pause = panel.getByRole('button', { name: 'Pause', exact: true });
			await pause.focus();
			await page.keyboard.press('Space');
			await panel.getByRole('button', { name: 'Play', exact: true }).waitFor();
			assert.equal(
				await page.evaluate(() => [...document.querySelectorAll('audio')].every((audio) => audio.paused)),
				true,
				'the track kept playing after Space on Pause'
			);
			await panel.getByRole('button', { name: 'Play', exact: true }).focus();
			await page.keyboard.press('Enter');
			await pause.waitFor();

			// The shuffle button here and the one on the rail are one state for a
			// screen reader too.
			const shuffle = panel.getByRole('button', { name: 'Shuffle' });
			await shuffle.focus();
			await page.keyboard.press('Space');
			assert.equal(await shuffle.getAttribute('aria-pressed'), 'true');
			await page.keyboard.press('Space');
			assert.equal(await shuffle.getAttribute('aria-pressed'), 'false');

			// A slider's arrow keys do not also reach the window's track shortcuts.
			const volume = panel.getByRole('slider', { name: 'Volume' });
			await volume.focus();
			const before = Number(await volume.getAttribute('aria-valuenow'));
			await page.keyboard.press('Shift+ArrowLeft');
			const after = Number(await volume.getAttribute('aria-valuenow'));
			assert.ok(after < before, `Shift+ArrowLeft did not lower the volume: ${before} to ${after}`);
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1a');

			await assertNoViolations(page, 'player');
			const queue = panel.locator('button.tool[aria-label^="Queue"]');
			await queue.focus();
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => document.querySelector('aside.panel .queue-list'));
			// The tooltip follows the focused button out to body; leave it before the
			// page scan so the popup is not read as content outside a landmark.
			await page.evaluate(() => document.activeElement?.blur());
			await page.waitForFunction(() => !document.querySelector('[role="tooltip"]'));
			await assertNoViolations(page, 'queue');
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the phone sheet from the keyboard', () => {
	test('opens, keeps focus inside, and closes from its button', async (t) => {
		playable(t);
		const phone = await browser.newContext({ viewport: { width: 393, height: 641 }, isMobile: true, hasTouch: true });
		const signIn = await phone.request.post(`${app.url}/login`, {
			form: { username: 'testuser', password: 'testpass', backend: 'subsonic', next: '/' },
			headers: { origin: app.url, accept: 'text/html' },
			maxRedirects: 0
		});
		assert.equal(signIn.status(), 303);
		for (const data of [
			{ installCardDismissed: true },
			{ aurora: 'off' },
			{ featuresSeen: ['newReleases', 'lrclib', 'autoeq', 'discord', 'discordCovers', 'listenbrainz', 'mcp', 'profiles', 'togetherGuests'] }
		]) {
			await phone.request.patch(`${app.url}/api/settings`, { data, headers: { origin: app.url } });
		}
		const page = await phone.newPage();
		const problems = [];
		page.on('console', (message) => {
			if (message.type() === 'error') problems.push(`${page.url()}: ${message.text()}`);
		});
		page.on('pageerror', (err) => problems.push(`${page.url()}: ${err.message}`));
		const sheetOpen = () => page.evaluate(() => document.querySelector('.app').classList.contains('player-open'));
		try {
			await page.goto(app.url + '/albums/al2', { waitUntil: 'networkidle' });
			const row = page.getByRole('button', { name: 'Play Song 2a', exact: true });
			await row.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
			await row.click();
			await page.waitForFunction(() => document.querySelector('.phone-dock .now .title')?.textContent === 'Song 2a');

			const opener = page.locator('#dock-open');
			await opener.focus();
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'));
			await page.waitForFunction(() => document.activeElement?.id === 'player-hide');
			assert.equal(await page.evaluate(() => document.querySelector('main.content').inert), true, 'the page under the sheet is not inert');
			await assertNoViolations(page, 'phone sheet', ['landmark-one-main', 'page-has-heading-one']);
			for (let at = 0; at < 20; at++) {
				await page.keyboard.press('Tab');
				const where = await page.evaluate(() => {
					const active = document.activeElement;
					return active === document.body || Boolean(active?.closest('aside.panel'));
				});
				assert.equal(where, true, `Tab ${at + 1} left the sheet`);
			}

			const hide = page.locator('#player-hide');
			await hide.focus();
			await page.keyboard.press('Space');
			await page.waitForFunction(() => !document.querySelector('.app').classList.contains('player-open'));
			await page.waitForFunction(() => document.activeElement?.id === 'dock-open');
			assert.equal(await page.evaluate(() => document.querySelector('main.content').inert), false, 'the page stayed inert');
			assert.equal(await sheetOpen(), false);
		} finally {
			await page.close();
			await phone.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the context menu from the keyboard', () => {
	test('opens on the menu key in a landmark, and Tab closes it back to the row', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			const row = page.locator('main .track').first();
			await row.focus();
			await page.keyboard.press('ContextMenu');
			const menu = page.getByRole('menu');
			await menu.waitFor();
			assert.equal(await page.getByRole('region', { name: 'Context menu' }).count(), 1);
			await assertNoViolations(page, 'context menu');
			await page.keyboard.press('ArrowDown');
			await page.keyboard.press('Tab');
			await menu.waitFor({ state: 'detached' });
			assert.ok(await row.evaluate((el) => el === document.activeElement), 'the focus did not return to the row');
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the settings tabs from the keyboard', () => {
	test('Enter switches the tab, keeps the focus there, and hides the old section', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			const tabs = page.getByRole('navigation', { name: 'Settings' });
			const server = tabs.locator('a.tab[href="?tab=storage"]');
			await server.focus();
			await page.keyboard.press('Enter');
			await page.getByRole('heading', { name: 'Cover cache', exact: true }).waitFor();
			assert.match(page.url(), /\/settings\?tab=storage$/);
			assert.equal(await server.getAttribute('aria-current'), 'page');
			assert.equal(await server.evaluate((el) => el === document.activeElement), true, 'the focus left the tab');
			assert.equal(await page.getByRole('heading', { name: 'Appearance', exact: true }).isVisible(), false);

			const look = tabs.locator('a.tab[href="?tab=appearance"]');
			await look.focus();
			await page.keyboard.press('Enter');
			await page.getByRole('heading', { name: 'Appearance', exact: true }).waitFor();
			assert.match(page.url(), /\/settings\?tab=appearance$/);
			assert.equal(await look.getAttribute('aria-current'), 'page');
			assert.equal(await look.evaluate((el) => el === document.activeElement), true, 'the focus left the tab');
			assert.equal(await page.getByRole('heading', { name: 'Cover cache', exact: true }).isVisible(), false);
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('dialogs from the keyboard', () => {
	test('take focus, keep it inside, and Escape returns it to the opener', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			const row = page.locator('main .track').first();

			const pickerOpener = row.getByRole('button', { name: 'Add Song 1a to a playlist' });
			await pickerOpener.focus();
			await page.keyboard.press('Enter');
			const picker = page.locator('dialog.picker');
			await picker.waitFor({ state: 'visible' });
			assert.equal(await page.getByRole('dialog', { name: /Add .* to a playlist/ }).count(), 1);
			await assertNoViolations(page, 'playlist picker');
			for (let at = 0; at < 12; at++) {
				await page.keyboard.press('Tab');
				const where = await page.evaluate(() => {
					const active = document.activeElement;
					return active === document.body || Boolean(active?.closest('dialog.picker'));
				});
				assert.equal(where, true, `Tab ${at + 1} left the playlist dialog`);
			}
			await page.keyboard.press('Escape');
			await picker.waitFor({ state: 'hidden' });
			assert.ok(await pickerOpener.evaluate((el) => el === document.activeElement), 'the playlist picker did not return the focus');

			const shareOpener = row.getByRole('button', { name: 'Share a link to Song 1a' });
			await shareOpener.focus();
			await page.keyboard.press('Enter');
			const share = page.locator('dialog.share');
			await share.waitFor({ state: 'visible' });
			assert.equal(await page.getByRole('dialog', { name: 'Song 1a' }).count(), 1);
			await assertNoViolations(page, 'share dialog');
			await page.keyboard.press('Escape');
			await share.waitFor({ state: 'hidden' });
			assert.ok(await shareOpener.evaluate((el) => el === document.activeElement), 'the share dialog did not return the focus');
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});
