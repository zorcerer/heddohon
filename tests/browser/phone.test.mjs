/**
 * On a phone: the dock, the sheet and the pages, and the scroll position between pages.
 *
 *   npm run build
 *   node --test tests/browser/phone.test.mjs
 *
 * Runs the built app against the mock servers of `tests/e2e`; see `suite.mjs`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { silentWav } from '../e2e/mocks.mjs';
import { subsonic, app, browser, context, shown, watchedPage, setUpSuite } from './suite.mjs';

setUpSuite();

describe('on a phone', () => {
	/*
	 * Safari on iOS 26 draws the page behind its toolbar only from the
	 * document's own scroll, and fills the strip under the status bar and the
	 * band behind the toolbar with the page's background colour. With the
	 * content column scrolling inside a box one screen tall, an iPhone showed
	 * the page ending at the top of the toolbar with a dark band below.
	 */
	let phone;

	before(async () => {
		phone = await browser.newContext({ viewport: { width: 393, height: 641 }, isMobile: true, hasTouch: true });
		const signIn = await phone.request.post(`${app.url}/login`, {
			form: { username: 'testuser', password: 'testpass', backend: 'subsonic', next: '/' },
			headers: { origin: app.url, accept: 'text/html' },
			maxRedirects: 0
		});
		assert.equal(signIn.status(), 303);
	});

	after(async () => {
		await phone?.close();
	});

	async function phonePage(path) {
		const page = await phone.newPage();
		const problems = [];
		page.on('console', (message) => {
			if (message.type() === 'error') problems.push(`${page.url()}: ${message.text()}`);
		});
		page.on('pageerror', (err) => problems.push(`${page.url()}: ${err.message}`));
		await page.goto(app.url + path, { waitUntil: 'networkidle' });
		return { page, problems };
	}

	/*
	 * A tap, not `click()`: Playwright scrolls a target into view before
	 * clicking, and with the dock pinned that moved a scrolled page, which a
	 * finger on the dock does not.
	 *
	 * Tapped once the target has held still for a frame. After a scroll the
	 * dock folds its tabs and `#dock-open` slides 56px down over about 200ms
	 * (at 393x641). Measured at the start of that and tapped at the end, the
	 * tap landed above the button and the sheet did not open, which failed CI
	 * twice on 2026-09-28.
	 */
	async function tap(page, locator) {
		let box = await locator.boundingBox();
		for (let frame = 0; frame < 60; frame++) {
			await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done())));
			const next = await locator.boundingBox();
			const still = box && next && box.x === next.x && box.y === next.y && box.width === next.width && box.height === next.height;
			box = next;
			if (still) break;
		}
		await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
	}

	/*
	 * A drag from the middle of `locator`, by the mouse. Playwright's
	 * touchscreen only taps, and the mouse sends the pointer events a finger
	 * does, which is all the dock and the sheet listen to.
	 *
	 * One step a frame, 16ms apart, as a finger's events arrive. Sent as fast
	 * as Playwright can, a 60px pull measured as a flick in WebKit and closed
	 * the sheet.
	 */
	async function drag(page, locator, dx, dy) {
		const box = await locator.boundingBox();
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		await page.mouse.move(x, y);
		await page.mouse.down();
		for (let step = 1; step <= 10; step++) {
			await page.mouse.move(x + (dx * step) / 10, y + (dy * step) / 10);
			await page.waitForTimeout(16);
		}
		await page.mouse.up();
	}

	/* A mouse drag exercises pointer handlers, but only a touch sequence makes
	   Chromium run its native panning and scrolling. Hold still before the end
	   so the assertion does not race a fling. */
	async function touchPan(page, locator, dy) {
		const box = await locator.boundingBox();
		assert.ok(box, 'the touch pan starts outside the sheet');
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		const session = await page.context().newCDPSession(page);
		const point = (y) => [{ x, y }];
		try {
			await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(y) });
			for (let step = 1; step <= 10; step++) {
				await session.send('Input.dispatchTouchEvent', {
					type: 'touchMove',
					touchPoints: point(y + (dy * step) / 10)
				});
				await page.waitForTimeout(16);
			}
			await page.waitForTimeout(100);
			await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		} finally {
			await session.detach();
		}
	}

	const dockTitle = (page) => page.locator('.phone-dock .now .title').textContent();
	const sheetOpen = (page) => page.evaluate(() => document.querySelector('.app').classList.contains('player-open'));

	/** Plays album `al{n}` from its first track, and waits for the dock to show it. */
	async function playAlbum(page, n) {
		await page.goto(`${app.url}/albums/al${n}`, { waitUntil: 'networkidle' });
		const row = page.getByRole('button', { name: `Play Song ${n}a`, exact: true });
		// Under the sleeve, below the fold of a 641px screen: brought to the
		// middle, clear of the dock, as a thumb would scroll it.
		await row.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
		// The queue is saved 1.2 seconds after it changes. A test that loads
		// another page straight after this one counts on the saved queue being
		// this one: in CI the load has twice come first, and the dock came back
		// empty.
		const saved = page.waitForResponse((response) => response.url().endsWith('/api/play-state') && response.request().method() === 'PUT');
		await tap(page, row);
		await page.waitForFunction(
			(title) => document.querySelector('.phone-dock .now .title')?.textContent === title,
			`Song ${n}a`
		);
		await saved;
	}

	async function openSheet(page) {
		await tap(page, page.locator('#dock-open'));
		await page.waitForFunction(
			() =>
				document.querySelector('.app').classList.contains('player-open') &&
				Math.round(document.querySelector('aside.panel').getBoundingClientRect().top) === 12,
			null,
			{ timeout: 5000 }
		);
	}

	async function revealAndTap(page, locator) {
		await locator.evaluate((el) => el.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
		await tap(page, locator);
	}

	async function foldsSettled(page) {
		await page.locator('aside.panel .fold').evaluateAll((folds) =>
			Promise.all(folds.flatMap((fold) => fold.getAnimations({ subtree: true })).map((animation) => animation.finished))
		);
	}

	test('the dock is the navigation, with the tab for the page lit', async () => {
		const { page, problems } = await phonePage('/albums');
		try {
			assert.equal(await page.locator('nav.rail').isVisible(), false, 'the rail is still shown');
			const nav = page.getByRole('navigation', { name: 'Primary' });
			const labels = (await nav.getByRole('link').allTextContents()).map((text) => text.trim());
			assert.deepEqual(labels, ['Home', 'Library', 'Favourites', 'Search']);
			const lit = () => nav.locator('[aria-current="page"]').textContent().then((text) => text?.trim());
			assert.equal(await lit(), 'Library', 'the albums page is in the library');

			await tap(page, nav.getByRole('link', { name: 'Search' }));
			await page.waitForURL(/\/search$/);
			assert.equal(await lit(), 'Search');

			await tap(page, nav.getByRole('link', { name: 'Library' }));
			await page.waitForURL(/\/library$/);
			const ways = page.getByRole('navigation', { name: 'Library' });
			for (const name of ['Albums', 'Artists', 'Playlists', 'Genres']) {
				await ways.getByRole('link', { name }).waitFor({ state: 'visible', timeout: 5000 });
			}
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the document scrolls to the bottom edge, and the last row clears the dock', async () => {
		// The artists page: 40 of them run to 7800px on a phone.
		const { page, problems } = await phonePage('/artists');
		try {
			await page.evaluate(() => scrollTo(0, 1500));
			await page.waitForTimeout(100);
			const middle = await page.evaluate(() => ({
				scrollY,
				contentOverflow: getComputedStyle(document.querySelector('main.content')).overflowY,
				dockBottom: document.querySelector('.phone-dock').getBoundingClientRect().bottom,
				height: innerHeight
			}));
			assert.equal(middle.scrollY, 1500, 'the document did not scroll');
			assert.equal(middle.contentOverflow, 'visible', 'the content column is still a scroller');
			assert.equal(middle.dockBottom, middle.height - 12, 'the dock is not pinned 12px above the foot');

			await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
			await page.waitForTimeout(500);
			const foot = await page.evaluate(() => ({
				lastRow: document.querySelector('main.content').lastElementChild.getBoundingClientRect().bottom,
				dockTop: document.querySelector('.phone-dock').getBoundingClientRect().top
			}));
			assert.ok(foot.lastRow <= foot.dockTop, `the page ends at ${foot.lastRow}, under the dock at ${foot.dockTop}`);
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * Scrolled, the content cell runs behind the dock, and the veil in it
	 * faded behind the glass. See 'moving between pages' above.
	 */
	test('the veil stays out from behind the dock on a scrolled page', async () => {
		const { page, problems } = await phonePage('/');
		try {
			await page.evaluate(() => {
				scrollTo(0, 1500);
				const seen = (window.__veil = []);
				const box = (el) => {
					const r = el.getBoundingClientRect();
					return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
				};
				const watch = () => {
					const veil = document.querySelector('.page-veil');
					if (veil) seen.push({ veil: box(veil), dock: box(document.querySelector('.phone-dock')) });
					if (seen.length < 5) requestAnimationFrame(watch);
				};
				requestAnimationFrame(watch);
			});
			await tap(page, page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Library' }));
			await page.waitForFunction(() => window.__veil.length >= 5, null, { timeout: 5000 });
			const samples = await page.evaluate(() => window.__veil);

			const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
			for (const { veil, dock } of samples) {
				assert.ok(!overlaps(veil, dock), `the veil ${JSON.stringify(veil)} is behind the dock ${JSON.stringify(dock)}`);
			}
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * A back on a phone usually follows a swipe that has already shown the
	 * move. It held the page being left for 172ms under the veil and animated
	 * the one returned to until 663ms (a Pixel 7's viewport, 2026-10-06).
	 */
	test('back puts the page in at once, where it was left, without the veil or the rise', async () => {
		const { page, problems } = await phonePage('/artists');
		try {
			await page.evaluate(() => scrollTo(0, 900));
			await page.waitForTimeout(300);
			// A forward navigation keeps the veil.
			await page.evaluate(() => {
				window.__veiled = 0;
				const watch = () => {
					if (document.querySelector('.page-veil')) window.__veiled += 1;
					requestAnimationFrame(watch);
				};
				requestAnimationFrame(watch);
			});
			const link = page.locator('main a[href^="/artists/"]').nth(12);
			const href = await link.getAttribute('href');
			await tap(page, link);
			await page.waitForURL((url) => url.pathname === href);
			// Past the veil (gone by 663ms) and the 900ms the rise is held for.
			await page.waitForTimeout(1200);
			assert.ok((await page.evaluate(() => window.__veiled)) > 0, 'the page opened without the veil');

			await page.evaluate(() => {
				const seen = (window.__back = { veil: 0, rising: 0, transitions: 0, frames: 0 });
				const until = performance.now() + 1200;
				const watch = () => {
					seen.frames += 1;
					if (document.querySelector('.page-veil')) seen.veil += 1;
					if (document.querySelector('main.content.rising')) seen.rising += 1;
					if (document.getAnimations().some((a) => (a.effect?.pseudoElement ?? '').startsWith('::view-transition'))) seen.transitions += 1;
					if (performance.now() < until) requestAnimationFrame(watch);
				};
				requestAnimationFrame(watch);
			});
			await page.goBack();
			await page.waitForURL(/\/artists$/);
			await page.waitForTimeout(1300);
			const seen = await page.evaluate(() => window.__back);
			assert.ok(seen.frames > 10, 'the page was not watched');
			assert.deepEqual({ veil: seen.veil, rising: seen.rising, transitions: seen.transitions }, { veil: 0, rising: 0, transitions: 0 });
			assert.equal(await page.evaluate(() => scrollY), 900, 'back did not return to where the list was left');
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	describe('with a track playing', () => {
		before(() => {
			subsonic.state.audio = { type: 'audio/wav', body: silentWav(60) };
		});

		after(() => {
			subsonic.state.audio = null;
		});

		// The heart's button holds 44px on a touch screen; in Terminal the key beside it was 40.
		test('in Terminal the sheet\'s heart and add keys are the same size', async () => {
			const theme = (value) => phone.request.patch(`${app.url}/api/settings`, { data: { theme: value }, headers: { origin: app.url } });
			await theme('terminal');
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 13);
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'), null, { timeout: 5000 });
				// Their laid-out size, which the sheet's rise (a transform) does not change as it runs.
				const size = (locator) => locator.evaluate((node) => [node.offsetWidth, node.offsetHeight]);
				const heart = await size(page.locator('.rounds .round button').first());
				const add = await size(page.locator('.rounds button.round[aria-label="Add to playlist"]'));
				assert.deepEqual(heart, add);
				assert.deepEqual(add, [44, 44]);
			} finally {
				const restore = { terminal: 'terminal', glitch: 'glitch', paper: 'light' }[process.env.HH_SUITE_THEME ?? ''] ?? 'dark';
				await theme(restore);
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		test('a long title keeps compact type and reachable controls in Terminal and Glitch at 393x641', async () => {
			const original = await (await phone.request.get(`${app.url}/api/settings`)).json();
			const longTitle =
				'A considerably long track title with a featured artist, a remastered edition and enough words to wrap across the sheet';
			try {
				for (const [theme, album] of [
					['terminal', 19],
					['glitch', 24]
				]) {
					await phone.request.patch(`${app.url}/api/settings`, {
						data: { theme, uiScale: '100' },
						headers: { origin: app.url }
					});
					const { page, problems } = await phonePage('/');
					const id = `s${album}a`;
					try {
						await playAlbum(page, album);
						subsonic.state.songTitles.set(id, longTitle);
						await page.reload({ waitUntil: 'networkidle' });
						await page.waitForFunction(
							(title) => document.querySelector('.phone-dock .now .title')?.textContent === title,
							longTitle
						);
						await openSheet(page);

						await revealAndTap(page, page.locator('aside.panel .tools button[aria-label="More"]'));
						await page.locator('aside.panel .more').waitFor({ state: 'visible' });
						await foldsSettled(page);
						await revealAndTap(page, page.getByRole('button', { name: 'Track details', exact: true }));
						await page.locator('aside.panel .fold.open .facts').waitFor({ state: 'visible' });
						await foldsSettled(page);
						// Details stays open when More is opened again; together they are the
						// short-sheet case that used to push the footer out of the panel.
						await revealAndTap(page, page.locator('aside.panel .tools button[aria-label="More"]'));
						await page.locator('aside.panel .more').waitFor({ state: 'visible' });
						await foldsSettled(page);

						const laidOut = await page.evaluate(() => {
							const panel = document.querySelector('aside.panel');
							const stage = panel.querySelector('.stage');
							const chrome = panel.querySelector('.chrome');
							const title = panel.querySelector('h2.title');
							const titleStyle = getComputedStyle(title);
							const artist = panel.querySelector('.artist a') ?? panel.querySelector('.artist');
							const albumLink = panel.querySelector('.album a') ?? panel.querySelector('.album');
							return {
								viewport: [innerWidth, innerHeight],
								stageHeight: stage.getBoundingClientRect().height,
								titleLines: title.getBoundingClientRect().height / parseFloat(titleStyle.lineHeight),
								sizes: [titleStyle.fontSize, getComputedStyle(artist).fontSize, getComputedStyle(albumLink).fontSize],
								chromeOverflow: getComputedStyle(chrome).overflowY,
								chromeScrolls: chrome.scrollHeight > chrome.clientHeight
							};
						});
						assert.deepEqual(laidOut.viewport, [393, 641]);
						assert.ok(laidOut.stageHeight >= 80, `${theme}: the artwork collapsed to ${laidOut.stageHeight}px`);
						assert.ok(laidOut.titleLines <= 2.1, `${theme}: the title took ${laidOut.titleLines} lines`);
						assert.deepEqual(laidOut.sizes, ['18px', '13px', '13px'], `${theme}: the theme overrode the compact type`);
						assert.equal(laidOut.chromeOverflow, 'auto', `${theme}: the short sheet has no chrome scroller`);
						assert.equal(laidOut.chromeScrolls, true, `${theme}: the expanded details do not exercise the scroller`);

						const chrome = page.locator('aside.panel .chrome');
						await chrome.evaluate((el) => (el.scrollTop = 0));
						await touchPan(page, page.locator('aside.panel .chrome .title'), -64);
						await page.waitForFunction(
							() => document.querySelector('aside.panel .chrome').scrollTop > 0,
							null,
							{ timeout: 2000 }
						);

						await page.locator('#player-hide').focus();
						let focused = 0;
						const reached = new Set();
						for (let at = 0; at < 36; at++) {
							await page.keyboard.press('Tab');
							const state = await page.evaluate(() => {
								const active = document.activeElement;
								const chrome = document.querySelector('aside.panel .chrome');
								if (!(active instanceof HTMLElement) || !chrome.contains(active)) return { inside: false };
								const rect = active.getBoundingClientRect();
								const scroller = chrome.getBoundingClientRect();
								return {
									inside: true,
									visible: rect.height > 0 && rect.top >= scroller.top - 2 && rect.bottom <= scroller.bottom + 2,
									section: active.closest('.transport') ? 'transport' : active.closest('.tools') ? 'tools' : null,
									label: active.getAttribute('aria-label') ?? active.textContent?.trim(),
									rect: { top: rect.top, bottom: rect.bottom },
									scroller: { top: scroller.top, bottom: scroller.bottom }
								};
							});
							if (!state.inside) continue;
							focused += 1;
							if (state.section) reached.add(state.section);
							assert.equal(state.visible, true, `${theme}: ${state.label} is clipped: ${JSON.stringify(state)}`);
						}
						assert.ok(focused >= 12, `${theme}: Tab reached only ${focused} chrome controls`);
						assert.equal(reached.has('transport'), true, `${theme}: Tab did not reach the transport`);
						assert.equal(reached.has('tools'), true, `${theme}: Tab did not reach the tools`);
					} finally {
						subsonic.state.songTitles.delete(id);
						await page.close();
					}
					assert.deepEqual(problems, [], theme);
				}
			} finally {
				subsonic.state.songTitles.delete('s19a');
				subsonic.state.songTitles.delete('s24a');
				await phone.request.patch(`${app.url}/api/settings`, {
					data: { theme: original.theme, scheme: original.scheme, uiScale: original.uiScale },
					headers: { origin: app.url }
				});
			}
		});

		test('the queue keeps a complete 60px row with More and details open in every theme', async () => {
			const original = await (await phone.request.get(`${app.url}/api/settings`)).json();
			const cases = [
				['terminal', 'Terminal', 23],
				['dark', 'Liquid', 25],
				['light', 'Paper', 26],
				['glitch', 'Glitch', 27]
			];
			try {
				for (const [theme, label, album] of cases) {
					await phone.request.patch(`${app.url}/api/settings`, {
						data: { theme, uiScale: '100' },
						headers: { origin: app.url }
					});
					const { page, problems } = await phonePage('/');
					try {
						await playAlbum(page, album);
						await openSheet(page);
						await revealAndTap(page, page.locator('aside.panel .tools button[aria-label="More"]'));
						await page.locator('aside.panel .more').waitFor({ state: 'visible' });
						await foldsSettled(page);
						await revealAndTap(page, page.getByRole('button', { name: 'Track details', exact: true }));
						await page.locator('aside.panel .fold.open .facts').waitFor({ state: 'visible' });
						await foldsSettled(page);
						await revealAndTap(page, page.locator('aside.panel .tools button[aria-label="More"]'));
						await page.locator('aside.panel .more').waitFor({ state: 'visible' });
						await foldsSettled(page);
						assert.equal(
							await page.locator('aside.panel .tools button[aria-label="More"]').getAttribute('aria-expanded'),
							'true',
							`${label}: More did not stay open`
						);
						const queueButton = page.locator('aside.panel .tools button[aria-label^="Queue"]');
						await queueButton.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
						const queueHit = await queueButton.evaluate((el) => {
							const rect = el.getBoundingClientRect();
							const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
							return hit?.closest('button')?.getAttribute('aria-label') ?? hit?.outerHTML.slice(0, 120);
						});
						assert.equal(queueHit, await queueButton.getAttribute('aria-label'), `${label}: another control covers the queue key`);
						await tap(page, queueButton);
						await page.waitForFunction(
							() => document.querySelector('aside.panel .tools button[aria-label^="Queue"]')?.getAttribute('aria-pressed') === 'true',
							null,
							{ timeout: 2000 }
						);
						await page.locator('aside.panel .queue').waitFor({ state: 'visible' });
						await page.waitForFunction(() => !document.querySelector('.stage .art'));
						await page.locator('aside.panel .queue').evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));

						const laidOut = await page.evaluate(() => {
							const panel = document.querySelector('aside.panel');
							const stage = panel.querySelector('.stage');
							const chrome = panel.querySelector('.chrome');
							const list = panel.querySelector('.queue-list');
							const row = list.querySelector('li');
							const clear = panel.querySelector('.queue-clear');
							const stageRect = stage.getBoundingClientRect();
							const listRect = list.getBoundingClientRect();
							const rowRect = row.getBoundingClientRect();
							const clearRect = clear.getBoundingClientRect();
							return {
								stageHeight: stageRect.height,
								listHeight: listRect.height,
								rowHeight: rowRect.height,
								rowComplete: rowRect.top >= listRect.top - 1 && rowRect.bottom <= listRect.bottom + 1,
								clearComplete: clearRect.top >= stageRect.top - 1 && clearRect.bottom <= stageRect.bottom + 1,
								clearFollowsList: clearRect.top >= listRect.bottom - 1,
								chromeScrolls: chrome.scrollHeight > chrome.clientHeight
							};
						});
						assert.ok(laidOut.stageHeight >= 192, `${label}: the queue stage is ${laidOut.stageHeight}px`);
						assert.ok(laidOut.listHeight >= 52, `${label}: the queue list is ${laidOut.listHeight}px tall`);
						assert.ok(laidOut.rowHeight >= 60, `${label}: the queue row is ${laidOut.rowHeight}px tall`);
						assert.equal(laidOut.rowComplete, true, `${label}: the first queue row is clipped`);
						assert.equal(laidOut.clearComplete, true, `${label}: Clear queue is clipped`);
						assert.equal(laidOut.clearFollowsList, true, `${label}: Clear queue overlaps the list`);
						assert.equal(laidOut.chromeScrolls, true, `${label}: the expanded chrome does not exercise its scroller`);
					} finally {
						await page.close();
					}
					assert.deepEqual(problems, [], label);
				}
			} finally {
				await phone.request.patch(`${app.url}/api/settings`, {
					data: { theme: original.theme, scheme: original.scheme, uiScale: original.uiScale },
					headers: { origin: app.url }
				});
			}
		});

		test('the sheet\'s handle is a pill over the artwork, with no bar behind it', async () => {
			const original = await (await phone.request.get(`${app.url}/api/settings`)).json();
			const themes = ['dark', 'light', 'terminal'];
			try {
				for (const theme of themes) {
					await phone.request.patch(`${app.url}/api/settings`, {
						data: { theme, scheme: 'heddohon' },
						headers: { origin: app.url }
					});
					const { page, problems } = await phonePage('/');
					try {
						await playAlbum(page, 12);
						await openSheet(page);
						const seen = await page.locator('aside.panel .grabber').evaluate((el) => {
							const strip = getComputedStyle(el);
							const before = getComputedStyle(el, '::before');
							const pill = el.querySelector('span');
							const pillStyle = getComputedStyle(pill);
							const stripBox = el.getBoundingClientRect();
							const pillBox = pill.getBoundingClientRect();
							return {
								stripBackground: strip.backgroundColor,
								stripImage: strip.backgroundImage,
								beforeContent: before.content,
								beforeBackground: before.backgroundColor,
								pillBackground: pillStyle.backgroundColor,
								stripWidth: stripBox.width,
								pillWidth: pillBox.width,
								stripHeight: stripBox.height,
								pillHeight: pillBox.height
							};
						});
						assert.equal(seen.beforeContent, 'none', `${theme}: the handle draws a full-width bar`);
						assert.equal(seen.beforeBackground, 'rgba(0, 0, 0, 0)', `${theme}: the handle's bar still has a ground`);
						assert.equal(seen.stripBackground, 'rgba(0, 0, 0, 0)', `${theme}: the handle strip is painted`);
						assert.equal(seen.stripImage, 'none', `${theme}: the handle strip has a background`);
						assert.notEqual(seen.pillBackground, 'rgba(0, 0, 0, 0)', `${theme}: the handle pill is not painted`);
						assert.ok(seen.pillWidth <= 48, `${theme}: the pill is ${seen.pillWidth}px wide`);
						assert.ok(seen.pillHeight <= 8, `${theme}: the pill is ${seen.pillHeight}px tall`);
						assert.ok(seen.stripWidth > seen.pillWidth * 2, `${theme}: the handle is only the pill`);
						assert.ok(seen.stripHeight >= 24, `${theme}: the handle is too small to grab`);
					} finally {
						await page.close();
					}
					assert.deepEqual(problems, []);
				}
			} finally {
				await phone.request.patch(`${app.url}/api/settings`, {
					data: { theme: original.theme, scheme: original.scheme },
					headers: { origin: app.url }
				});
			}
		});

		test('Liquid\'s dock shows it, and opens the sheet, which holds the page still', async () => {
			const original = await (await phone.request.get(`${app.url}/api/settings`)).json();
			await phone.request.patch(`${app.url}/api/settings`, { data: { theme: 'dark' }, headers: { origin: app.url } });
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 12);
				// A page that scrolls, with the queue restored into the dock.
				await page.goto(app.url + '/artists', { waitUntil: 'networkidle' });
				await page.waitForFunction(() => document.querySelector('.phone-dock .now .title')?.textContent === 'Song 12a');
				assert.equal(await sheetOpen(page), false, 'the sheet is open on arrival');

				await page.evaluate(() => scrollTo(0, 600));
				await tap(page, page.locator('#dock-open'));
				// Waited for rather than timed: a slow runner took longer than 600ms.
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'), null, {
					timeout: 5000
				});
				// Liquid's blur and dim come in with the sheet: under 6px and over 0.72 while it rises.
				// Terminal has a separate no-blur regression below.
				const backdrop = () =>
					page.locator('.sheet-backdrop').evaluate((node) => {
						const style = getComputedStyle(node);
						const filter = style.backdropFilter || style.webkitBackdropFilter;
						return {
							shown: style.visibility,
							blur: Number(/blur\(([\d.]+)px\)/.exec(filter)?.[1] ?? NaN),
							dim: Number(/brightness\(([\d.]+)\)/.exec(filter)?.[1] ?? NaN),
							under: Number(style.zIndex)
						};
					});
				const rising = await backdrop();
				assert.ok(rising.blur < 6, `the blur was whole as the sheet began to rise: ${rising.blur}px`);
				assert.ok(rising.dim > 0.72, `the screen was dimmed at once as the sheet began to rise: ${rising.dim}`);
				await page.waitForFunction(
					() => /blur\(6px\) brightness\(0\.72\)/.test(getComputedStyle(document.querySelector('.sheet-backdrop')).backdropFilter),
					null,
					{ timeout: 5000 }
				);
				await page.mouse.move(200, 400);
				await page.mouse.wheel(0, 800);
				await page.waitForTimeout(300);
				assert.equal(await page.evaluate(() => scrollY), 600, 'the page scrolled under the open sheet');
				// Liquid's page around the open sheet is blurred and dimmed by a layer whose opacity is never animated.
				assert.deepEqual(await backdrop(), { shown: 'visible', blur: 6, dim: 0.72, under: 44 });

				await tap(page, page.locator('#player-hide'));
				await page.waitForFunction(() => !document.querySelector('.app').classList.contains('player-open'), null, {
					timeout: 5000
				});
				// As the sheet falls the blur and the dim go with it, and the layer is hidden once they have.
				await page.waitForFunction(
					() => document.querySelector('.sheet-backdrop').getAnimations().some((animation) => animation.transitionProperty === 'backdrop-filter'),
					null,
					{ timeout: 5000 }
				);
				const falling = await page.evaluate(() => {
					const node = document.querySelector('.sheet-backdrop');
					for (const animation of node.getAnimations()) {
						animation.pause();
						animation.currentTime = 180;
					}
					const style = getComputedStyle(node);
					const filter = style.backdropFilter || style.webkitBackdropFilter;
					return {
						blur: Number(/blur\(([\d.]+)px\)/.exec(filter)?.[1] ?? NaN),
						dim: Number(/brightness\(([\d.]+)\)/.exec(filter)?.[1] ?? NaN)
					};
				});
				assert.ok(falling.blur < 6 && falling.blur > 0, `the blur stayed whole as the sheet began to fall: ${falling.blur}px`);
				assert.ok(falling.dim > 0.72 && falling.dim < 1, `the screen stayed dimmed as the sheet fell, then snapped away: brightness ${falling.dim}`);
				await page.evaluate(() => document.querySelector('.sheet-backdrop').getAnimations().forEach((animation) => animation.play()));
				await page.waitForFunction(() => getComputedStyle(document.querySelector('.sheet-backdrop')).visibility === 'hidden', null, { timeout: 5000 });
				assert.equal(await page.evaluate(() => document.activeElement?.id), 'dock-open', 'focus is not back on the dock');
				assert.equal((await backdrop()).shown, 'hidden', 'the page stayed blurred with the sheet closed');
				await page.mouse.wheel(0, 800);
				await page.waitForTimeout(300);
				assert.ok((await page.evaluate(() => scrollY)) > 600, 'the page does not scroll once the sheet is closed');
			} finally {
				await page.close();
				await phone.request.patch(`${app.url}/api/settings`, {
					data: { theme: original.theme, scheme: original.scheme },
					headers: { origin: app.url }
				});
			}
			assert.deepEqual(problems, []);
		});

		test('Terminal dims the sheet and status strip without blur, and lights its tab semantically', async () => {
			const original = await (await phone.request.get(`${app.url}/api/settings`)).json();
			await phone.request.patch(`${app.url}/api/settings`, {
				data: { theme: 'terminal', scheme: 'heddohon', accent: 'green' },
				headers: { origin: app.url }
			});
			const { page, problems } = await phonePage('/albums');
			try {
				await playAlbum(page, 22);
				await openSheet(page);
				await page.waitForFunction(
					() => getComputedStyle(document.querySelector('.sheet-backdrop')).backdropFilter === 'brightness(0.72)',
					null,
					{ timeout: 5000 }
				);
				const seen = await page.evaluate(() => {
					const probe = document.createElement('div');
					document.body.append(probe);
					const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
					const rgba = (value) => {
						probe.style.color = value;
						canvas.clearRect(0, 0, 1, 1);
						canvas.fillStyle = getComputedStyle(probe).color;
						canvas.fillRect(0, 0, 1, 1);
						return [...canvas.getImageData(0, 0, 1, 1).data];
					};
					const backdrop = getComputedStyle(document.querySelector('.sheet-backdrop'));
					const status = getComputedStyle(document.querySelector('.app'), '::after');
					const tab = getComputedStyle(document.querySelector('.phone-dock .tab.active'));
					const lens = getComputedStyle(document.querySelector('.phone-dock .lens'));
					const content = getComputedStyle(document.querySelector('main.content'));
					const result = {
						backdropFilter: backdrop.backdropFilter || backdrop.webkitBackdropFilter,
						backdropVisibility: backdrop.visibility,
						statusBlur: status.backdropFilter || status.webkitBackdropFilter,
						statusColour: rgba(status.backgroundColor),
						statusToken: rgba('var(--status-scrim)'),
						tabColour: rgba(tab.color),
						accentText: rgba('var(--accent-text-raised)'),
						lensColour: rgba(lens.backgroundColor),
						selected: rgba('var(--accent-selected)'),
						contentColour: rgba(content.backgroundColor),
						contentToken: rgba('var(--bg-surface)'),
						contentImage: content.backgroundImage
					};
					probe.remove();
					return result;
				});
				assert.doesNotMatch(seen.backdropFilter, /blur\(/, 'Terminal blurred the sheet backdrop');
				assert.match(seen.backdropFilter, /brightness\(0\.72\)/, 'the sheet has no neutral dimming');
				assert.equal(seen.backdropVisibility, 'visible');
				assert.equal(seen.statusBlur, 'none');
				assert.deepEqual(seen.statusColour, seen.statusToken);
				assert.deepEqual(seen.tabColour, seen.accentText);
				assert.deepEqual(seen.lensColour, seen.selected);
				assert.deepEqual(seen.contentColour, seen.contentToken);
				assert.equal(seen.contentImage, 'none');

				await tap(page, page.locator('#player-hide'));
				await page.waitForFunction(() => !document.querySelector('.app').classList.contains('player-open'), null, {
					timeout: 5000
				});
				await page.waitForFunction(
					() => document.querySelector('.sheet-backdrop').getAnimations().some((animation) => animation.transitionProperty === 'backdrop-filter'),
					null,
					{ timeout: 5000 }
				);
				const falling = await page.evaluate(() => {
					const node = document.querySelector('.sheet-backdrop');
					for (const animation of node.getAnimations()) {
						animation.pause();
						animation.currentTime = 180;
					}
					const style = getComputedStyle(node);
					const filter = style.backdropFilter || style.webkitBackdropFilter;
					return {
						filter,
						dim: Number(/brightness\(([\d.]+)\)/.exec(filter)?.[1] ?? NaN)
					};
				});
				assert.doesNotMatch(falling.filter, /blur\(/, 'Terminal blurred the sheet backdrop as it fell');
				assert.ok(falling.dim > 0.72 && falling.dim < 1, `Terminal's dim stayed until the sheet was gone, then snapped away: brightness ${falling.dim}`);
				await page.evaluate(() => document.querySelector('.sheet-backdrop').getAnimations().forEach((animation) => animation.play()));
				await page.waitForFunction(() => getComputedStyle(document.querySelector('.sheet-backdrop')).visibility === 'hidden', null, { timeout: 5000 });
			} finally {
				await page.close();
				await phone.request.patch(`${app.url}/api/settings`, {
					data: { theme: original.theme, scheme: original.scheme, accent: original.accent },
					headers: { origin: app.url }
				});
			}
			assert.deepEqual(problems, []);
		});

		test('a swipe on the dock skips, and a short one does not', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 13);
				const now = page.locator('.phone-dock .now');

				await drag(page, now, -30, 0);
				await page.waitForTimeout(300);
				assert.equal(await dockTitle(page), 'Song 13a', 'a 30px swipe changed the track');

				await drag(page, now, -120, 0);
				await page.waitForFunction(() => document.querySelector('.phone-dock .now .title')?.textContent === 'Song 13b');

				await drag(page, now, 120, 0);
				await page.waitForFunction(() => document.querySelector('.phone-dock .now .title')?.textContent === 'Song 13a');
				assert.equal(await sheetOpen(page), false, 'a swipe also opened the sheet');

				await drag(page, now, 0, -90);
				await page.waitForTimeout(600);
				assert.equal(await sheetOpen(page), true, 'a swipe up did not open the sheet');
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		test('the sheet closes when pulled down, and springs back from a short pull [smoke]', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 14);
				const url = page.url();
				await tap(page, page.locator('#dock-open'));
				await page.waitForTimeout(600);

				await drag(page, page.locator('aside.panel .grabber'), 0, 60);
				await page.waitForTimeout(600);
				assert.equal(await sheetOpen(page), true, 'a 60px pull closed the sheet');
				// Settled at the top: with the browser files running side by side the
				// spring was still 2.6px short after 600ms.
				await page
					.waitForFunction(() => document.querySelector('aside.panel')?.getBoundingClientRect().top === 12, null, { timeout: 3000 })
					.catch(() => {});
				const top = await page.locator('aside.panel').evaluate((el) => el.getBoundingClientRect().top);
				assert.equal(top, 12, 'the sheet did not go back up');

				// Pulled down, the dock is in place behind the sheet, not hidden until it leaves,
				// and the sheet stays one piece: no opacity over the stage or chrome, its
				// artwork keeps its fade mask and layout box while the wrapper translates,
				// and the round buttons keep their backdrop blur (#452).
				const still = await page.evaluate(() => {
					const panel = document.querySelector('aside.panel');
					const art = panel.querySelector('.stage .art');
					const style = getComputedStyle(art);
					const box = art.getBoundingClientRect();
					return { mask: style.maskImage || style.webkitMaskImage, width: box.width, height: box.height };
				});
				const grab = page.locator('aside.panel .grabber');
				const box = await grab.boundingBox();
				await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
				await page.mouse.down();
				for (let step = 1; step <= 4; step++) {
					await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 15 * step);
					await page.waitForTimeout(16);
				}
				const during = await page.evaluate(() => {
					const dock = document.querySelector('.phone-dock');
					const style = getComputedStyle(dock);
					const text = dock.querySelector('.text');
					const panel = document.querySelector('aside.panel');
					const art = panel.querySelector('.stage .art');
					const artStyle = getComputedStyle(art);
					const artBox = art.getBoundingClientRect();
					const round = panel.querySelector('.rounds button.round');
					const wrapper = document.querySelector('.app > .player');
					return {
						covered: dock.classList.contains('covered'),
						opacity: style.opacity,
						visibility: style.visibility,
						textWidth: text?.getBoundingClientRect().width ?? 0,
						stage: getComputedStyle(panel.querySelector('.stage')).opacity,
						chrome: getComputedStyle(panel.querySelector('.chrome')).opacity,
						mask: artStyle.maskImage || artStyle.webkitMaskImage,
						artWidth: artBox.width,
						artHeight: artBox.height,
						translate: getComputedStyle(wrapper).translate,
						blur: round ? getComputedStyle(round).backdropFilter || getComputedStyle(round).webkitBackdropFilter : 'none'
					};
				});
				assert.equal(during.covered, false, 'the dock stays covered while the sheet is pulled down');
				assert.equal(during.visibility, 'visible', 'the dock is hidden while the sheet is pulled down');
				assert.equal(during.opacity, '1', 'the dock fades in only after the sheet leaves');
				assert.ok(during.textWidth > 0, 'the dock text has no width while the sheet is pulled down');
				assert.equal(during.stage, '1', 'the stage was faded during the pull');
				assert.equal(during.chrome, '1', 'the chrome was faded during the pull');
				assert.match(during.blur, /blur\(/, 'the round buttons lost their backdrop blur during the pull');
				assert.equal(during.mask, still.mask, 'the artwork lost its fade mask during the pull');
				assert.match(during.mask, /linear-gradient/, 'the artwork has no fade mask');
				assert.deepEqual(
					[during.artWidth, during.artHeight],
					[still.width, still.height],
					'the artwork box was resized during the pull'
				);
				assert.notEqual(during.translate, 'none', 'the sheet was not carried by translate');
				await page.mouse.up();
				await page.waitForTimeout(600);

				// A short pull by the artwork, which is a link: it springs back and
				// the link is not followed or left pulsing.
				await drag(page, page.locator('aside.panel a.art'), 0, 40);
				await page.waitForTimeout(600);
				assert.equal(page.url(), url, 'the short pull followed the artwork link');
				assert.equal(
					await page.locator('aside.panel a.art').evaluate((el) => el.classList.contains('hh-pending')),
					false,
					'the artwork stayed marked pending'
				);

				// By the artwork, which is a link: the pull must not follow it.
				await drag(page, page.locator('aside.panel a.art'), 0, 260);
				await page.waitForTimeout(600);
				assert.equal(await sheetOpen(page), false, 'a 260px pull did not close the sheet');
				assert.equal(page.url(), url, 'the pull followed the artwork link');
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		test('the sheet slides up with its artwork fade already on', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 17);
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'));
				const seen = await page.evaluate(() => {
					const wrapper = document.querySelector('.app > .player');
					const panel = document.querySelector('aside.panel');
					const art = panel.querySelector('.stage .art');
					const round = panel.querySelector('.rounds button.round');
					const style = getComputedStyle(wrapper);
					return {
						ghost: document.querySelector('.hh-cover-ghost'),
						classes: wrapper.className,
						transition: style.transitionProperty,
						art: getComputedStyle(art).visibility,
						mask: getComputedStyle(art).maskImage || getComputedStyle(art).webkitMaskImage,
						stage: getComputedStyle(panel.querySelector('.stage')).opacity,
						chrome: getComputedStyle(panel.querySelector('.chrome')).opacity,
						blur: round ? getComputedStyle(round).backdropFilter || getComputedStyle(round).webkitBackdropFilter : 'none'
					};
				});
				assert.equal(seen.ghost, null, 'a ghost copy of the cover was made');
				assert.doesNotMatch(seen.classes, /morphing|parking/);
				assert.match(seen.transition, /translate/, 'the sheet does not slide by translate');
				assert.equal(seen.art, 'visible', 'the sheet artwork is hidden while opening');
				assert.match(seen.mask, /linear-gradient/, 'the sheet artwork has no bottom fade');
				assert.equal(seen.stage, '1', 'the stage was faded');
				assert.equal(seen.chrome, '1', 'the chrome was faded');
				assert.match(seen.blur, /blur\(/, 'the round buttons lost their backdrop blur');
				await page.waitForFunction(
					() => Math.round(document.querySelector('aside.panel').getBoundingClientRect().top) === 12,
					null,
					{ timeout: 3000 }
				);
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		test('the sheet closes by sliding off the foot, leaving the dock', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 17);
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(
					() => Math.round(document.querySelector('aside.panel').getBoundingClientRect().top) === 12,
					null,
					{ timeout: 3000 }
				);
				await page.waitForTimeout(100);

				await tap(page, page.locator('#player-hide'));
				const sliding = await page
					.waitForFunction(
						() => {
							const wrapper = document.querySelector('.app > .player');
							const sheet = wrapper.getBoundingClientRect();
							if (getComputedStyle(wrapper).visibility === 'hidden' || sheet.top <= 12) return false;
							const dock = document.querySelector('.phone-dock');
							const text = dock.querySelector('.text');
							const dockStyle = getComputedStyle(dock);
							return {
								translate: getComputedStyle(wrapper).translate,
								top: sheet.top,
								dock: {
									covered: dock.classList.contains('covered'),
									opacity: dockStyle.opacity,
									visibility: dockStyle.visibility,
									textWidth: text?.getBoundingClientRect().width ?? 0,
									title: text?.textContent
								}
							};
						},
						null,
						{ timeout: 2000 }
					)
					.then((handle) => handle.jsonValue());
				assert.notEqual(sliding.translate, 'none', 'the sheet is not sliding out');
				assert.ok(sliding.top > 12, 'the sheet did not move down');
				assert.equal(sliding.dock.covered, false, 'the dock is covered as the sheet leaves');
				assert.equal(sliding.dock.visibility, 'visible', 'the dock is hidden as the sheet leaves');
				assert.equal(sliding.dock.opacity, '1', 'the dock fades in while the sheet is still leaving');
				assert.ok(sliding.dock.textWidth > 0, 'the dock text has no width as the sheet leaves');
				assert.match(sliding.dock.title, /Song 17a/);

				await page.waitForFunction(
					() => getComputedStyle(document.querySelector('.app > .player')).visibility === 'hidden',
					null,
					{ timeout: 2000 }
				);
				const after = await page.evaluate(() => {
					const wrapper = document.querySelector('.app > .player');
					const dock = document.querySelector('.phone-dock');
					const text = dock.querySelector('.text');
					return {
						ghost: document.querySelectorAll('.hh-cover-ghost').length,
						visibility: getComputedStyle(wrapper).visibility,
						classes: wrapper.className,
						dock: Number(getComputedStyle(dock).opacity),
						dockVisibility: getComputedStyle(dock).visibility,
						textWidth: text?.getBoundingClientRect().width ?? 0
					};
				});
				assert.equal(after.ghost, 0);
				assert.equal(after.visibility, 'hidden');
				assert.doesNotMatch(after.classes, /morphing|parking/);
				assert.equal(after.dock, 1, 'the dock did not come back at once');
				assert.equal(after.dockVisibility, 'visible');
				assert.ok(after.textWidth > 0, 'the dock text vanished');
				assert.equal(await page.locator('.phone-dock').isVisible(), true);
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		test('a link in the sheet opens its page with the sheet gone', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 15);
				await page.goto(app.url + '/', { waitUntil: 'networkidle' });
				await page.waitForSelector('#dock-open');
				await tap(page, page.locator('#dock-open'));
				await page.waitForTimeout(600);
				await tap(page, page.locator('aside.panel .artist a'));
				await page.waitForURL(/\/artists\/ar15$/);
				await page.waitForTimeout(600);
				assert.equal(await sheetOpen(page), false, 'the sheet is still over the page it opened');
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		/*
		 * A back with the sheet open went back a page under it, which nobody
		 * could see, and the sheet closed over another page than it had opened
		 * on. The open sheet is an entry in the history now.
		 */
		test('back with the sheet open closes the sheet and stays on the page', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 17);
				await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
				await tap(page, page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Favourites' }));
				await page.waitForURL(/\/favourites$/);
				// The address changes before the page is put in, and a sheet opened in
				// between is closed when the page arrives (a navigation closes the
				// sheet). Measured: a tap on the mini player up to 80ms after the tap
				// on the tab opened it and shut it, and from 150ms it stayed. In CI
				// the tap below landed inside that once, and the sheet never opened.
				await page.locator('main').getByRole('heading', { name: 'Favourites' }).waitFor();
				await page.waitForSelector('#dock-open');
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'));
				await page.waitForTimeout(600);

				await page.goBack();
				await page.waitForFunction(() => !document.querySelector('.app').classList.contains('player-open'), null, { timeout: 5000 });
				assert.equal(new URL(page.url()).pathname, '/favourites', 'back left the page under the sheet');

				// Closed from the sheet itself, the entry goes with it: the next back
				// is the page before.
				await page.waitForTimeout(600);
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'));
				await page.waitForTimeout(600);
				await tap(page, page.locator('#player-hide'));
				await page.waitForFunction(() => !document.querySelector('.app').classList.contains('player-open'));
				await page.waitForTimeout(600);
				assert.equal(new URL(page.url()).pathname, '/favourites');
				await page.goBack();
				await page.waitForURL(/\/albums$/);
				assert.equal(await sheetOpen(page), false);

				// A link followed from the sheet takes the sheet's place in the
				// history: back returns to the page the sheet was over.
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'));
				await page.waitForTimeout(600);
				await tap(page, page.locator('aside.panel .artist a'));
				await page.waitForURL(/\/artists\/ar17$/);
				await page.waitForTimeout(600);
				await page.goBack();
				await page.waitForURL(/\/albums$/);
				await page.waitForTimeout(600);
				assert.equal(await sheetOpen(page), false, 'back from a page opened in the sheet brought the sheet up');
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		/*
		 * A sheet opened while the next page is still loading arrived on a page
		 * that shut it. The history entry it had pushed belonged to the page
		 * being left, so the arriving page had none, and afterNavigate closed
		 * the sheet. It stays now, and the arriving page carries its entry.
		 */
		test('a sheet opened during a page load stays open when the page arrives', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 18);
				await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
				subsonic.state.delays.set('getAlbumList2', 1500);
				// The Library page waits on this call. The sheet is opened in the
				// load, as a thumb does after tapping a tab.
				await tap(page, page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Library' }));
				await page.waitForTimeout(100);
				await tap(page, page.locator('#dock-open'));
				await page.waitForFunction(() => document.querySelector('.app').classList.contains('player-open'));
				await page.waitForURL(/\/library$/);
				await page.waitForTimeout(600);
				assert.equal(await sheetOpen(page), true, 'the sheet closed when the page arrived');

				// The page it arrived on carries the sheet's entry: a back closes
				// the sheet and leaves the page under it.
				await page.goBack();
				await page.waitForFunction(() => !document.querySelector('.app').classList.contains('player-open'), null, {
					timeout: 5000
				});
				assert.equal(new URL(page.url()).pathname, '/library', 'back left the page under the sheet');
			} finally {
				subsonic.state.delays.clear();
				await page.close();
			}
			assert.deepEqual(problems, []);
		});

		test('the tabs fold away scrolling down, and come back scrolling up', async () => {
			const { page, problems } = await phonePage('/');
			try {
				await playAlbum(page, 16);
				await page.goto(app.url + '/artists', { waitUntil: 'networkidle' });
				await page.waitForSelector('#dock-open');
				const tabsHeight = () =>
					page.evaluate(() => document.querySelector('.phone-dock nav').getBoundingClientRect().height);
				const full = await tabsHeight();
				assert.ok(full > 40, `the tabs are ${full}px tall`);

				await page.evaluate(() => scrollTo(0, 1200));
				await page.waitForTimeout(600);
				assert.ok((await tabsHeight()) <= 1, 'the tabs did not fold scrolling down');

				await page.evaluate(() => scrollTo(0, 1100));
				await page.waitForTimeout(600);
				assert.equal(await tabsHeight(), full, 'the tabs did not come back scrolling up');
			} finally {
				await page.close();
			}
			assert.deepEqual(problems, []);
		});
	});

	/*
	 * The canvas is what Safari 26 shows under the status bar and behind the
	 * toolbar, so it has to read as the room. Compared with the room's own top
	 * and bottom edges, measured with everything but the room hidden.
	 */
	test('the canvas is the colour of the room at its edges', async () => {
		const { page, problems } = await phonePage('/');
		try {
			await page.addStyleTag({ content: '.app > :not(.hh-ambience) { visibility: hidden !important }' });
			await page.waitForTimeout(1200);
			const shot = (await page.screenshot()).toString('base64');
			// Painted and read back, since a `color-mix()` computes to
			// `color(srgb ...)` with channels from 0 to 1.
			const canvas = await page.evaluate(() => {
				const context = document.createElement('canvas').getContext('2d');
				context.fillStyle = getComputedStyle(document.documentElement).backgroundColor;
				context.fillRect(0, 0, 1, 1);
				return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
			});
			// Decoded on a blank page: the app's own policy refuses a `data:` image.
			const blank = await phone.newPage();
			const edges = await blank.evaluate(async (png) => {
				const image = new Image();
				image.src = `data:image/png;base64,${png}`;
				await image.decode();
				const draw = document.createElement('canvas');
				draw.width = image.width;
				draw.height = image.height;
				const context = draw.getContext('2d');
				context.drawImage(image, 0, 0);
				const mean = (y) => {
					const data = context.getImageData(0, y, image.width, 8).data;
					const sum = [0, 0, 0];
					for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
					return sum.map((value) => value / (data.length / 4));
				};
				const top = mean(0);
				const bottom = mean(image.height - 8);
				return top.map((value, c) => (value + bottom[c]) / 2);
			}, shot);
			await blank.close();
			for (let c = 0; c < 3; c++) {
				assert.ok(Math.abs(canvas[c] - edges[c]) <= 6, `the canvas is ${canvas}, the room's edges ${edges.map(Math.round)}`);
			}
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the sleeve', () => {
	/*
	 * In a view transition the root is painted as an image of itself, and
	 * Firefox draws the glass in that image without the room behind it: the
	 * rail and the player went from 40 to 31 for the transition and back with a
	 * bright frame (recorded, not in this suite). Only the sleeve may be
	 * captured.
	 */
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
});

describe('opening an album', () => {
	/*
	 * The hero asks for a larger copy of the cover than the card holds, and a
	 * music server can take seconds to resize one. The card's copy is already
	 * in the browser, so it stands in until the larger one arrives.
	 */
	test('the hero shows the card\'s copy while its own is still coming', async () => {
		// A context of its own and an empty cover cache. A card hovered in an
		// earlier test warms the hero's copy, which a slow runner once had in hand
		// within 900ms of opening the album, so the test checked nothing.
		const fresh = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		await fresh.request.post(`${app.url}/login`, {
			form: { username: 'testuser', password: 'testpass', backend: 'subsonic', next: '/' },
			headers: { origin: app.url, accept: 'text/html' },
			maxRedirects: 0
		});
		const cleared = await fresh.request.post(`${app.url}/settings?/clearCovers`, {
			headers: { origin: app.url, 'x-sveltekit-action': 'true', accept: 'application/json' },
			form: {}
		});
		assert.equal(cleared.status(), 200);
		const page = await fresh.newPage();
		const problems = [];
		page.on('console', (message) => {
			if (message.type() === 'error') problems.push(`${page.url()}: ${message.text()}`);
		});
		page.on('pageerror', (err) => problems.push(`${page.url()}: ${err.message}`));
		try {
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			const card = page.locator('a.card[href="/albums/al9"]');
			await card.waitFor();
			// Nothing else in this file opens album 9, so its hero copy is not cached.
			subsonic.state.delays.set('getCoverArt', 2500);
			await card.click({ position: { x: 20, y: 20 } });
			await page.waitForURL(/\/albums\/al9$/);
			await page.waitForTimeout(900);
			const hero = await page.evaluate(() =>
				[...document.querySelectorAll('.hero .art img')].map((img) => ({
					src: img.getAttribute('src'),
					visible: img.complete && img.naturalWidth > 0 && !img.classList.contains('pending')
				}))
			);
			assert.ok(
				hero.some((img) => img.visible),
				`nothing shown in the hero while its copy loads: ${JSON.stringify(hero)}`
			);
			assert.ok(
				hero.some((img) => img.src?.includes('size=640') && !img.visible),
				`the hero's own copy was not still loading, so this checked nothing: ${JSON.stringify(hero)}`
			);
		} finally {
			subsonic.state.delays.clear();
			await fresh.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('the scroll position between pages', () => {
	/*
	 * Above 60rem the content column scrolls, and SvelteKit resets and restores
	 * only the document. The column kept one position for every page, so an
	 * album opened from down the library opened as far down its own page.
	 */
	test('an album opens at its top, and Back returns to the place in the library', async () => {
		// Long enough that the album page could hold the library's position.
		subsonic.state.albumSongs = 24;
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			const column = () => page.evaluate(() => Math.round(document.querySelector('main.content').scrollTop));
			await page.evaluate(() => document.querySelector('main.content').scrollTo({ top: 400, behavior: 'instant' }));
			assert.equal(await column(), 400, 'the home page is too short to test this');

			// The mouse rather than `click()`, which would scroll the card into view first.
			const box = await page.locator('a.card[href^="/albums/"]').nth(1).boundingBox();
			assert.ok(box.y > 0 && box.y + 20 < 900, `the card is not on screen: ${JSON.stringify(box)}`);
			await page.mouse.click(box.x + 20, box.y + 20);
			await page.waitForURL(/\/albums\/al/);
			await page.waitForTimeout(800);
			const room = await page.evaluate(() => {
				const c = document.querySelector('main.content');
				return c.scrollHeight - c.clientHeight;
			});
			assert.ok(room >= 400, `the album page scrolls ${room}px, too little to test this`);
			assert.equal(await column(), 0, 'the album did not open at its top');

			await page.goBack();
			await page.waitForURL(app.url + '/');
			await page.waitForTimeout(800);
			assert.equal(await column(), 400, 'Back did not return to the place in the library');
		} finally {
			subsonic.state.albumSongs = 2;
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});
