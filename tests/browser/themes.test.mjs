/**
 * Terminal and Glitch, and signing in on a slow device.
 *
 *   npm run build
 *   node --test tests/browser/themes.test.mjs
 *
 * Runs the built app against the mock servers of `tests/e2e`; see `suite.mjs`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { silentWav } from '../e2e/mocks.mjs';
import { subsonic, app, browser, context, select, pick, autosaved, optionsOf, shown, watchedPage, setUpSuite } from './suite.mjs';

setUpSuite();

describe('Terminal, a theme', () => {
	/*
	 * The harness starts accounts in Liquid, which the rest of this file
	 * measures, so each test here sets the theme and puts Liquid back.
	 */
	const settings = (patch) => context.request.patch(`${app.url}/api/settings`, { data: patch, headers: { origin: app.url } });
	const liquid = () => settings({ theme: 'dark', scheme: 'heddohon', accent: 'artwork', dots: 'faint', playerArt: 'dither' });
	/** A CSS colour as the browser computes it on an element, as `[r, g, b, a]`. */
	const computed = (page, colour) =>
		page.evaluate((colour) => {
			const canvas = document.createElement('canvas').getContext('2d');
			const probe = document.createElement('div');
			probe.style.color = colour;
			document.body.append(probe);
			canvas.fillStyle = getComputedStyle(probe).color;
			probe.remove();
			canvas.fillRect(0, 0, 1, 1);
			return [...canvas.getImageData(0, 0, 1, 1).data];
		}, colour);

	test('no page logs an error in it', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		try {
			for (const path of ['/', '/albums', '/albums/al1', '/artists', '/artists/ar1', '/favourites', '/genres', '/radio', '/library', '/playlists', '/playlists/import', '/folders', '/folders/d-al1', '/history', '/screen', '/stats', '/stats/recap', '/stats/recap/story', '/search?q=song', '/people', '/settings', '/downloads']) {
				const response = await page.goto(app.url + path, { waitUntil: 'networkidle' });
				assert.equal(response?.status(), 200, path);
				assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'terminal', path);
			}
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * What makes it Terminal and not Liquid in other colours: a pane is opaque
	 * and blurs nothing, the tint layers Liquid cross-fades are not painted, and
	 * the canvas stays the ground while a red cover plays, where Liquid's takes
	 * the cover's colour (the test of `theme-color` above).
	 */
	test('is opaque matte panels over the ground alone, whatever plays', async () => {
		await settings({ theme: 'terminal' });
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		subsonic.state.coverColors.set('al-37', [220, 60, 30]);
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al37', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: 'Play Song 37a', exact: true }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			// As long as Liquid's canvas takes to reach the cover's colour.
			await page.waitForTimeout(2200);
			const seen = await page.evaluate(() => {
				const rail = document.querySelector('nav.rail');
				const panel = document.querySelector('aside.panel');
				const style = getComputedStyle(rail);
				return {
					blur: [style.backdropFilter, getComputedStyle(panel).backdropFilter],
					ground: style.backgroundColor,
					tint: [getComputedStyle(rail, '::before').display, getComputedStyle(rail, '::after').display],
					radius: style.borderTopLeftRadius,
					shadow: style.boxShadow,
					canvas: getComputedStyle(document.documentElement).backgroundColor,
					bar: document.querySelector('meta[name="theme-color"]').getAttribute('content'),
					face: getComputedStyle(document.body).fontFamily.split(',')[0].replaceAll('"', '').trim()
				};
			});
			assert.deepEqual(seen.blur, ['none', 'none']);
			assert.match(seen.ground, /^rgb\(/, `the rail's ground is see-through: ${seen.ground}`);
			assert.deepEqual(seen.tint, ['none', 'none'], 'a tint layer is painted');
			assert.equal(seen.radius, '14px');
			assert.notEqual(seen.shadow, 'none', 'a floating panel lost its soft shadow');
			assert.equal(seen.canvas, 'rgb(8, 9, 10)', 'the canvas took the cover\'s colour');
			assert.equal(seen.bar, '#08090a');
			assert.equal(seen.face, 'Geist Variable');
		} finally {
			await liquid();
			subsonic.state.audio = null;
			subsonic.state.coverColors.delete('al-37');
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('keeps reading opaque and gives selected controls their semantic surfaces', async () => {
		await settings({ theme: 'terminal', scheme: 'heddohon', accent: 'green' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			await page.waitForFunction(() => document.querySelector('nav.rail')?.classList.contains('measured'));
			// An active tool to read: the queue is one of the row's keys.
			await page.locator('aside.panel .tools button[aria-label^="Queue"]').click();
			await page.waitForFunction(() => document.querySelector('aside.panel .tools .tool.on')?.getAnimations().length === 0);
			const read = () =>
				page.evaluate(() => {
					const root = document.documentElement;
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
					const style = (selector, pseudo) => {
						const element = document.querySelector(selector);
						if (!element) return null;
						const seen = getComputedStyle(element, pseudo);
						return {
							background: rgba(seen.backgroundColor),
							colour: rgba(seen.color),
							image: seen.backgroundImage,
							blur: seen.backdropFilter || seen.webkitBackdropFilter
						};
					};
					const rail = document.querySelector('nav.rail');
					const active = rail.querySelector('.link.active');
					const measured = { link: rgba(getComputedStyle(active).color), marker: style('.rail .marker') };
					const transition = active.style.transition;
					active.style.transition = 'none';
					rail.classList.remove('measured');
					const unmeasured = {
						link: rgba(getComputedStyle(active).color),
						background: rgba(getComputedStyle(active).backgroundColor)
					};
					rail.classList.add('measured');
					active.style.transition = transition;
					const wait = document.querySelector('.wait-veil');
					wait.classList.add('waiting');
					const result = {
						content: style('main.content'),
						ground: rgba('var(--bg-surface)'),
						wash: rgba('var(--accent-wash)'),
						selected: rgba('var(--accent-selected)'),
						accentTextRaised: rgba('var(--accent-text-raised)'),
						hover: rgba('var(--bg-hover)'),
						chip: style('.sorts .chip.active'),
						tool: style('.tools .tool.on'),
						measured,
						unmeasured,
						wait: style('.wait-veil'),
						ambience: getComputedStyle(document.querySelector('.app > .hh-ambience')).backgroundImage,
						favourite: rgba('var(--favourite)'),
						danger: rgba('var(--danger)'),
						live: rgba('var(--live)'),
						positive: rgba('var(--positive)')
					};
					wait.classList.remove('waiting');
					probe.remove();
					return result;
				});
			const seen = await read();
			assert.deepEqual(seen.content.background, seen.ground, 'the reading pane is transparent');
			assert.equal(seen.content.image, 'none');
			assert.match(seen.ambience, /radial-gradient/, 'the outer gutter lost its dot grid');
			assert.equal(seen.wait.blur, 'none');
			assert.equal(seen.wait.image, 'none');
			assert.deepEqual(seen.chip.background, seen.selected);
			assert.deepEqual(seen.chip.colour, seen.accentTextRaised);
			assert.deepEqual(seen.tool.background, seen.selected);
			assert.deepEqual(seen.tool.colour, seen.accentTextRaised);
			assert.deepEqual(seen.measured.link, seen.unmeasured.link, 'the measured and server-rendered destinations differ');
			assert.deepEqual(seen.measured.link, seen.accentTextRaised);
			assert.deepEqual(seen.measured.marker.background, seen.selected);
			assert.deepEqual(seen.unmeasured.background, seen.selected);
			assert.notDeepEqual(seen.favourite, seen.danger, 'favourite is still a destructive signal');
			assert.deepEqual(seen.live, seen.positive);
			assert.notDeepEqual(seen.wash, seen.selected, 'the wash and selected surface are the same');

			const other = page.locator('.tools .tool:not(.on):not(:disabled)').first();
			await other.evaluate((element) => (element.style.transition = 'none'));
			await other.hover();
			const hover = await other.evaluate((element) => getComputedStyle(element).backgroundColor);
			await other.evaluate((element) => (element.style.transition = ''));
			const hoverRGBA = await page.evaluate((value) => {
				const probe = document.createElement('div');
				probe.style.color = value;
				document.body.append(probe);
				const canvas = document.createElement('canvas').getContext('2d');
				canvas.fillStyle = getComputedStyle(probe).color;
				canvas.fillRect(0, 0, 1, 1);
				const result = [...canvas.getImageData(0, 0, 1, 1).data];
				probe.remove();
				return result;
			}, hover);
			assert.deepEqual(hoverRGBA, seen.hover, 'hover is not the neutral surface');
			assert.notDeepEqual(hoverRGBA, seen.selected, 'hover and persistent selection are indistinguishable');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('keeps button feedback matte, without Liquid\'s ripple or ring', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			const seen = await page.locator('.actions .hh-button').first().evaluate((button) => {
				button.classList.add('pressed');
				return {
					animation: getComputedStyle(button).animationName,
					ripple: getComputedStyle(button, '::after').content,
					childScale: getComputedStyle(button.firstElementChild).scale
				};
			});
			assert.equal(seen.animation, 'none');
			assert.equal(seen.ripple, 'none');
			assert.equal(seen.childScale, 'none');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the accent is the colour chosen, and the dot grid is as strong as chosen or not drawn', async () => {
		await settings({ theme: 'terminal', accent: 'green', dots: 'faint' });
		const { page, problems } = await watchedPage();
		const dots = () =>
			page.evaluate(() => {
				const image = getComputedStyle(document.querySelector('.app > .hh-ambience')).backgroundImage;
				// The dot's colour is the text colour at the share chosen: its alpha, or null with no grid.
				return image.includes('radial-gradient') ? Number(/srgb [\d.]+ [\d.]+ [\d.]+ \/ ([\d.]+)\)|rgba\([^)]*, ([\d.]+)\)/.exec(image)?.slice(1).find(Boolean)) : null;
			});
		try {
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			assert.deepEqual(await computed(page, 'var(--accent)'), [143, 240, 164, 255]);
			const faint = await dots();
			assert.ok(faint > 0.05 && faint < 0.09, `faint is 7 percent: ${faint}`);

			// Changed in Settings, it is on the page at once, without a load.
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			await autosaved(page, async () => {
				await pick(select(page, 'dots'), 'strong');
				await pick(select(page, 'accent'), 'amber');
			});
			await page.waitForFunction(() => document.documentElement.dataset.accent === 'amber');
			await page.waitForFunction(() => document.documentElement.dataset.dots === 'strong');
			const strong = await dots();
			assert.ok(strong > 0.18 && strong < 0.22, `strong is 20 percent: ${strong}`);
			assert.deepEqual(await computed(page, 'var(--accent)'), [255, 180, 84, 255]);

			await settings({ dots: 'off' });
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			assert.equal(await dots(), null, 'the grid is drawn with the dots off');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the line along the top of the page says where it is, in every theme and not on a phone', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		const strip = page.locator('main.content > nav.strip');
		try {
			// The desktop app's window, which alone has `heddohonPresence`.
			await page.addInitScript(() => {
				window.heddohonPresence = () => {};
			});
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			const name = await page.locator('main.content h1').first().textContent();
			const slug = name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
			assert.ok(await strip.isVisible());
			assert.equal((await strip.locator('.path').textContent()).replace(/\s+/g, ''), `~/albums/${slug}`);
			const edge = await strip.evaluate((el) => ({
				border: getComputedStyle(el).borderBottomWidth,
				fade: getComputedStyle(el, '::after').backgroundImage,
				height: getComputedStyle(el, '::after').height
			}));
			assert.equal(edge.border, '0px', 'the path strip ends in a hard rule');
			assert.match(edge.fade, /linear-gradient/);
			assert.equal(edge.height, '12px');
			assert.match(await strip.locator('.whose').textContent(), /^testuser@/);
			// The way back is in the line, in a slot of its own before the path.
			const back = strip.getByRole('link', { name: 'Back', exact: true });
			await back.waitFor();
			const [backBox, pathBox] = [await back.boundingBox(), await strip.locator('.path').boundingBox()];
			assert.ok(backBox.x + backBox.width <= pathBox.x, 'Back is not before the path');
			assert.equal(await page.locator('main.content > a.back').isVisible(), false, 'the link below the line is still shown');
			// It stays at the top of the pane while the page scrolls under it.
			const top = async () => (await strip.boundingBox()).y;
			const before = await top();
			await page.locator('main.content').evaluate((el) => el.scrollTo({ top: 400, behavior: 'instant' }));
			assert.equal(await top(), before);
			// The section is a link to it.
			await strip.getByRole('link', { name: 'albums' }).click();
			await page.waitForURL(app.url + '/albums');
			// The page is put in after the address changes.
			await page.waitForFunction(() => document.querySelector('main.content > nav.strip .path').textContent.replace(/\s+/g, '') === '~/albums');
			// The page it is on is text: a link to it would load nothing.
			assert.equal(await strip.getByRole('link', { name: 'albums' }).count(), 0);
			assert.equal(await back.count(), 1);
			// The line's way back is the same way back, in place.
			await back.click();
			await page.waitForURL(app.url + '/albums/al1');

			await page.setViewportSize({ width: 393, height: 852 });
			assert.equal(await strip.isVisible(), false, 'the line is shown on a phone');
			await page.setViewportSize({ width: 1440, height: 900 });
			await settings({ theme: 'dark' });
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			assert.ok(await strip.isVisible(), 'the line is not shown in Liquid');
			assert.equal((await strip.locator('.path').textContent()).replace(/\s+/g, ''), `~/albums/${slug}`);
			assert.ok(await strip.getByRole('button', { name: 'Command line' }).isVisible(), 'Liquid has no command button');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/** WCAG contrast of two `[r, g, b]` colours. */
	const contrast = (one, two) => {
		const luminance = ([r, g, b]) =>
			[r, g, b].reduce((sum, c, at) => {
				const v = c / 255;
				return sum + (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][at];
			}, 0);
		const [hi, lo] = [luminance(one), luminance(two)].sort((a, b) => b - a);
		return (hi + 0.05) / (lo + 0.05);
	};

	test('the playing track has a selected surface and raised semantic ink, and the player\'s title ends as the title after a skip', async () => {
		await settings({ theme: 'terminal' });
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: /^(Play|Pause) Song 1a$/ }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			await page.waitForTimeout(400);
			const row = await page.evaluate(() => {
				const rgb = (colour) => {
					const canvas = document.createElement('canvas').getContext('2d');
					canvas.fillStyle = colour;
					canvas.fillRect(0, 0, 1, 1);
					return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
				};
				const current = document.querySelector('.track.current');
				const colour = (selector) => rgb(getComputedStyle(current.querySelector(selector)).color);
				return {
					ground: rgb(getComputedStyle(current).backgroundColor),
					title: colour('.title'),
					time: colour('.duration'),
					other: rgb(getComputedStyle(document.querySelector('.track:not(.current)')).backgroundColor)
				};
			});
			assert.deepEqual(row.ground, (await computed(page, 'var(--accent-selected)')).slice(0, 3), 'the playing row has no selected surface');
			assert.deepEqual(row.title, (await computed(page, 'var(--accent-text-raised)')).slice(0, 3), 'the playing title does not use raised accent ink');
			assert.deepEqual(row.time, (await computed(page, 'var(--text-faint-raised)')).slice(0, 3), 'the playing time does not use raised faint ink');
			for (const part of ['title', 'time']) {
				const ratio = contrast(row[part], row.ground);
				assert.ok(ratio >= 4.5, `the ${part} on the playing row: ${ratio.toFixed(1)} to 1`);
			}

			// The proportional title uses the ordinary track-change transition, not
			// the fixed-width scramble. Read the animation rather than timing a wait.
			const title = page.locator('aside.panel h2.title');
			await page.locator('aside.panel button[aria-label="Next track"]').click();
			await page.waitForFunction(() => document.querySelector('aside.panel .text')?.getAnimations().length > 0);
			const motion = await page.evaluate(() => {
				const animation = document.querySelector('aside.panel .text').getAnimations()[0];
				animation.pause();
				return { duration: animation.effect.getTiming().duration, playState: animation.playState };
			});
			assert.equal(motion.duration, 480);
			assert.equal(motion.playState, 'paused');
			await page.evaluate(() => document.querySelector('aside.panel .text').getAnimations().forEach((animation) => animation.play()));
			await page.waitForFunction(() => document.querySelector('aside.panel h2.title')?.textContent === 'Song 1b');
			assert.equal(await title.textContent(), 'Song 1b');
			assert.equal(await title.getAttribute('data-text'), 'Song 1b');
		} finally {
			await liquid();
			subsonic.state.audio = null;
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * Terminal's bar is a continuous rounded track: held past either end it
	 * stays its length. Liquid's stretches there, as library.test.mjs also reads.
	 */
	test('the volume and seek bars keep their length when held past an end', async () => {
		await settings({ theme: 'terminal' });
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		const { page, problems } = await watchedPage();
		/** The scale ElasticSlider gives the track wrapper, 1 with no stretch. */
		const stretch = (slider) =>
			slider.evaluate((el) => {
				const transform = getComputedStyle(el.querySelector('.slider-track-wrapper')).transform;
				return transform === 'none' ? 1 : new DOMMatrix(transform).a;
			});
		const pullPastEnd = async (slider) => {
			const box = await slider.boundingBox();
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(box.x + box.width + 60, box.y + box.height / 2, { steps: 6 });
			const held = await stretch(slider);
			await page.mouse.up();
			return held;
		};
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: /^(Play|Pause) Song 1a$/ }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			const volume = page.locator('[role="slider"][aria-label="Volume"]');
			const seek = page.locator('[role="slider"][aria-label="Seek within track"]');
			assert.equal(await pullPastEnd(volume), 1, 'the volume bar stretched past its end');
			assert.equal(await pullPastEnd(seek), 1, 'the seek bar stretched past its end');

			// The stretch is Liquid's, where the bars are bands.
			await settings({ theme: 'dark' });
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			await volume.waitFor();
			assert.ok((await pullPastEnd(volume)) > 1.02, 'the volume bar did not stretch in Liquid');
		} finally {
			await liquid();
			subsonic.state.audio = null;
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * The four ways the artwork meets the panel, each drawn by the layer over
	 * it. Chosen in Settings, the one on the page changes without a load.
	 */
	test('the player\'s artwork is dissolved into dots, faded plainly, crossed by scanlines or in two tones, as chosen', async () => {
		// A blue cover under a green accent, so the two can be told apart.
		await settings({ theme: 'terminal', playerArt: 'dither', accent: 'green' });
		// On an album no other test plays: the browser keeps a cover it has fetched.
		subsonic.state.coverColors.set('al-38', [40, 60, 210]);
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		const { page, problems } = await watchedPage();
		const drawn = () =>
			page.evaluate(() => {
				const art = document.querySelector('aside.panel .art');
				const layer = getComputedStyle(art, '::after');
				return {
					layer: /^(radial-gradient|repeating-linear-gradient)/.exec(layer.backgroundImage)?.[1] ?? layer.backgroundImage,
					fill: layer.backgroundColor,
					blend: layer.mixBlendMode,
					masked: layer.maskImage !== 'none',
					picture: getComputedStyle(art.querySelector('.cover')).filter
				};
			});
		try {
			await page.goto(app.url + '/albums/al38', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: /^(Play|Pause) Song 38a$/ }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			assert.deepEqual(await drawn(), { layer: 'radial-gradient', fill: 'rgba(0, 0, 0, 0)', blend: 'normal', masked: true, picture: 'none' });

			// By the rail, so the page is not loaded again and the track goes on.
			await page.locator('nav.rail a[href="/settings"]').click();
			await page.waitForURL(app.url + '/settings');
			const choose = async (value) => {
				await autosaved(page, () => pick(select(page, 'playerArt'), value));
				await page.waitForFunction((value) => document.documentElement.dataset.art === value, value);
				return drawn();
			};
			assert.deepEqual(await choose('plain'), { layer: 'none', fill: 'rgba(0, 0, 0, 0)', blend: 'normal', masked: true, picture: 'none' });
			assert.deepEqual(await choose('scanlines'), { layer: 'repeating-linear-gradient', fill: 'rgba(0, 0, 0, 0)', blend: 'normal', masked: false, picture: 'none' });
			await choose('duotone');
			// The second tone fades in over the grey picture, so it is read when it has.
			await page.waitForFunction(() => /^rgb\(/.test(getComputedStyle(document.querySelector('aside.panel .art'), '::after').backgroundColor));
			const duotone = await drawn();
			assert.equal(duotone.blend, 'multiply');
			assert.match(duotone.picture, /grayscale\(1\)/);
			// The cover's own colour, and not the accent: blue over green.
			const [red, green, blue] = duotone.fill.match(/\d+/g).map(Number);
			assert.ok(blue > red && blue > green, `the second tone is ${duotone.fill} for a blue cover`);
			assert.notDeepEqual([red, green, blue], (await computed(page, 'var(--accent)')).slice(0, 3));
			// The track went on playing through the three saves.
			assert.ok(await page.evaluate(() => [...document.querySelectorAll('audio')].some((a) => !a.paused)));
		} finally {
			await liquid();
			subsonic.state.audio = null;
			subsonic.state.coverColors.delete('al-38');
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * Terminal's own arrival: the list rises in, and the page under it stays
	 * still. Liquid's, under a page that rises, has its test under "motion".
	 */
	test('a list rises in after a navigation, and the page does not', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/playlists', { waitUntil: 'networkidle' });
			await page.evaluate(() => {
				window.__rise = null;
				const look = () => {
					const list = [...document.querySelectorAll('.content .hh-rise')].find((el) => el.style.transform !== '');
					if (list) {
						window.__rise = { names: document.getAnimations().map((a) => a.animationName).filter((name) => /rise/.test(name ?? '')) };
						return;
					}
					requestAnimationFrame(look);
				};
				requestAnimationFrame(look);
			});
			await page.locator('nav.rail').getByRole('link', { name: 'Library', exact: true }).click();
			await page.waitForFunction(() => window.__rise !== null, null, { timeout: 5000 });
			const rise = await page.evaluate(() => window.__rise);
			assert.deepEqual(rise.names, [], 'the page rose with the list');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});


	test('Settings offers Terminal its scheme, its accent and its dots, and the other two the aurora', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		const rows = async () => ({
			scheme: await select(page, 'scheme').count(),
			accent: await select(page, 'accent').count(),
			dots: await select(page, 'dots').count(),
			art: await select(page, 'playerArt').count(),
			aurora: await select(page, 'aurora').count(),
			backdrop: await select(page, 'backdrop').count(),
			face: new Map(await optionsOf(select(page, 'font'))).get('manrope')
		});
		try {
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			assert.equal(await page.locator('input[name=\"theme\"]').inputValue(), 'terminal');
			assert.equal(new Map(await optionsOf(select(page, 'theme'))).get('terminal'), 'Terminal');
			assert.deepEqual(await rows(), { scheme: 1, accent: 1, dots: 1, art: 1, aurora: 0, backdrop: 0, face: 'Geist' });
			// The rows follow the theme picked, and it saves as it is picked.
			await autosaved(page, () => pick(select(page, 'theme'), 'dark'));
			assert.deepEqual(await rows(), { scheme: 0, accent: 0, dots: 0, art: 0, aurora: 1, backdrop: 1, face: 'Manrope' });
			// Saved without them on the form, the two keep their stored values:
			// set behind the page's back, they survive the next save.
			await settings({ accent: 'cyan', dots: 'medium' });
			await autosaved(page, () => pick(select(page, 'gridSize'), 'comfortable'));
			const saved = await (await context.request.get(`${app.url}/api/settings`)).json();
			assert.deepEqual([saved.theme, saved.accent, saved.dots], ['dark', 'cyan', 'medium']);
		} finally {
			await settings({ gridSize: 'compact' });
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * The album page's actions as one row of matte keys: the mix button and the
	 * heart are components of their own, and keep the same frame and radius.
	 */
	test('the album page\'s actions line up as flat keys, and the heart and share sit by the rating', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		const row = () =>
			page.evaluate(() => {
				const actions = document.querySelector('.hero .actions, header .actions');
				const fav = document.querySelector('.badge-row .fav');
				const share = document.querySelector('.badge-row .share');
				const sty = (el) => getComputedStyle(el);
				// The ones drawn: More is there on a phone only.
				const shown = [...actions.children].filter((el) => el.getClientRects().length > 0);
				const keys = [...shown, fav, share].filter((el) => !el.classList.contains('hh-button--primary'));
				return {
					keys: keys.map((el) => ({
						radius: sty(el).borderTopLeftRadius,
						border: [sty(el).borderTopWidth, sty(el).borderLeftWidth],
						ground: sty(el).backgroundColor
					})),
					pseudos: [
						[sty(fav, '::before').content, sty(fav, '::after').content].join(' '),
						[sty(share, '::before').content, sty(share, '::after').content].join(' ')
					],
					word: fav.querySelector('.label') ? sty(fav.querySelector('.label')).display : 'absent',
					// PulseHeart names itself by a visually hidden span.
					name: fav.querySelector('.sr-only')?.textContent,
					lefts: shown.map((el) => Math.round(el.getBoundingClientRect().left)),
					tops: shown.map((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2))
				};
			});
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			let drawn = await row();
			assert.ok(drawn.keys.length >= 6, `expected the action keys, got ${drawn.keys.length}`);
			for (const key of drawn.keys) {
				assert.equal(key.radius, '8px', 'an action key has the wrong radius');
				assert.deepEqual(key.border, ['1px', '1px'], 'an action key has no 1px frame');
			}
			assert.equal(new Set(drawn.keys.map((key) => key.ground)).size, 1, 'the action keys have different grounds');
			assert.ok(drawn.pseudos.every((pseudo) => !pseudo.includes('"')), 'a heart or share key draws brackets');
			assert.notEqual(drawn.word, 'none', 'the word is not drawn');
			assert.equal(drawn.name, 'Add to favourites', 'the word is in its name');
			assert.equal(new Set(drawn.tops).size, 1, 'the actions do not fit on one line at 1440px');
			// Narrow enough to wrap: what starts the second line is under the play key.
			await page.setViewportSize({ width: 1000, height: 900 });
			drawn = await row();
			const second = drawn.tops.findIndex((top) => top > drawn.tops[0] + 12);
			assert.ok(second > 0, 'the row did not wrap at 1000px');
			assert.ok(Math.abs(drawn.lefts[second] - drawn.lefts[0]) <= 1, `the second line starts ${drawn.lefts[second] - drawn.lefts[0]}px from the first`);

			// In Liquid the heart is a glyph, as it was.
			await page.setViewportSize({ width: 1440, height: 900 });
			await settings({ theme: 'dark' });
			await page.reload({ waitUntil: 'networkidle' });
			drawn = await row();
			assert.equal(drawn.word, 'none');
			assert.ok(drawn.pseudos.every((pseudo) => !pseudo.includes('"')));
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * Fill labels and readable text are separate contracts. Ordinary tokens
	 * are measured on the real panel; raised tokens on the real field and on
	 * every surface their controls use. The visual package applies the raised
	 * tokens to the controls themselves.
	 */
	test('fill labels and semantic text tokens hold 4.5:1 on their intended real surfaces', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			const schemes = (await optionsOf(select(page, 'scheme'))).map(([value]) => value);
			assert.equal(schemes.length, 11);
			assert.equal(schemes[0], 'heddohon');
			const measured = await page.evaluate((schemes) => {
				const root = document.documentElement;
				const inline = root.style.cssText;
				const chosen = { scheme: root.dataset.scheme, accent: root.dataset.accent };
				const still = document.createElement('style');
				still.textContent = '*, *::before, *::after { transition: none !important; }';
				document.head.append(still);
				const probe = document.createElement('div');
				document.body.append(probe);
				const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
				const rgb = (value) => {
					probe.style.color = value;
					canvas.clearRect(0, 0, 1, 1);
					canvas.fillStyle = getComputedStyle(probe).color;
					canvas.fillRect(0, 0, 1, 1);
					return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
				};
				const luminance = (colour) =>
					colour.reduce((sum, c, at) => {
						const v = c / 255;
						return sum + (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][at];
					}, 0);
				const ratio = (one, two) => {
					const [hi, lo] = [luminance(rgb(one)), luminance(rgb(two))].sort((a, b) => b - a);
					return (hi + 0.05) / (lo + 0.05);
				};
				const low = [];
				const check = (name, one, two) => {
					const found = ratio(one, two);
					if (found < 4.5) low.push(`${name} at ${found.toFixed(2)}`);
				};
				const same = (name, one, two) => {
					if (rgb(one).join(',') !== rgb(two).join(',')) low.push(`${name} is not on its stated surface`);
				};
				const grounds = {};
				const kinds = {};
				const ordinary = 'var(--bg-surface)';
				const raised = ['var(--bg-sunken)', 'var(--bg-raised)', 'var(--bg-hover)', 'var(--bg-active)'];
				const rail = document.querySelector('nav.rail');
				const field = document.querySelector('input.hh-input[aria-label="Find a setting"]');
				if (!rail) low.push('the settings rail is missing');
				if (!field) low.push('the settings search field is missing');
				for (const scheme of schemes) {
					root.dataset.scheme = scheme;
					root.dataset.accent = 'artwork';
					grounds[scheme] = rgb('var(--bg-base)').join(',');
					kinds[scheme] = getComputedStyle(root).colorScheme;
					for (const role of ['strong', 'default', 'muted', 'faint']) {
						check(`${scheme}: --text-${role} on the panel`, `var(--text-${role})`, ordinary);
						for (const surface of raised) check(`${scheme}: --text-${role}-raised on ${surface}`, `var(--text-${role}-raised)`, surface);
					}
					for (const signal of ['positive', 'danger']) {
						check(`${scheme}: --${signal} on the panel`, `var(--${signal})`, ordinary);
						for (const surface of raised) check(`${scheme}: --${signal}-raised on ${surface}`, `var(--${signal}-raised)`, surface);
					}
					if (rail) {
						const ground = getComputedStyle(rail).backgroundColor;
						same(`${scheme}: the real panel`, ground, ordinary);
						for (const role of ['strong', 'default', 'muted', 'faint']) {
							check(`${scheme}: --text-${role} on the real panel`, `var(--text-${role})`, ground);
						}
						for (const signal of ['positive', 'danger']) check(`${scheme}: --${signal} on the real panel`, `var(--${signal})`, ground);
					}
					for (const accent of ['green', 'amber', 'cyan', 'violet', 'rose', 'white']) {
						root.dataset.accent = accent;
						check(`${scheme}: the label on ${accent}`, 'var(--accent-contrast)', 'var(--accent)');
						check(`${scheme}: the label on ${accent} hover`, 'var(--accent-contrast)', 'var(--accent-strong)');
						check(`${scheme}: ${accent} text on the panel`, 'var(--accent-text)', ordinary);
						for (const surface of raised) check(`${scheme}: ${accent} raised text on ${surface}`, 'var(--accent-text-raised)', surface);
					}
					root.dataset.accent = 'artwork';
					for (let hue = 0; hue < 360; hue += 15) {
						for (const saturation of [18, 70]) {
							root.style.setProperty('--art-h', String(hue));
							root.style.setProperty('--art-s', `${saturation}%`);
							check(`${scheme}: the artwork label at ${hue}/${saturation}`, 'var(--accent-contrast)', 'var(--accent)');
							check(`${scheme}: the artwork hover label at ${hue}/${saturation}`, 'var(--accent-contrast)', 'var(--accent-strong)');
							check(`${scheme}: artwork text at ${hue}/${saturation}`, 'var(--accent-text)', ordinary);
							for (const surface of raised) {
								check(`${scheme}: raised artwork text at ${hue}/${saturation} on ${surface}`, 'var(--accent-text-raised)', surface);
							}
						}
					}
					if (field) {
						field.blur();
						let ground = getComputedStyle(field).backgroundColor;
						same(`${scheme}: the field`, ground, 'var(--bg-sunken)');
						check(`${scheme}: raised field text on the real sunken field`, 'var(--text-strong-raised)', ground);
						check(`${scheme}: raised placeholder on the real sunken field`, 'var(--text-faint-raised)', ground);
						field.focus();
						ground = getComputedStyle(field).backgroundColor;
						same(`${scheme}: the focused field`, ground, 'var(--bg-raised)');
						check(`${scheme}: raised field text on the real raised field`, 'var(--text-strong-raised)', ground);
						check(`${scheme}: raised placeholder on the real raised field`, 'var(--text-faint-raised)', ground);
						field.blur();
					}
				}
				root.style.cssText = inline;
				root.dataset.scheme = chosen.scheme;
				root.dataset.accent = chosen.accent;
				probe.remove();
				still.remove();
				return { low, grounds, kinds };
			}, schemes);
			assert.deepEqual(measured.low, []);
			assert.equal(new Set(Object.values(measured.grounds)).size, 11, JSON.stringify(measured.grounds));
			assert.deepEqual(
				Object.entries(measured.kinds).filter(([, kind]) => kind === 'light').map(([scheme]) => scheme),
				['heddohon-light']
			);

			await page.reload({ waitUntil: 'networkidle' });
			await autosaved(page, () => pick(select(page, 'scheme'), 'nord'));
			await page.waitForFunction(() => document.documentElement.dataset.scheme === 'nord');
			assert.deepEqual((await computed(page, 'var(--bg-base)')).slice(0, 3), [0x2e, 0x34, 0x40]);
			await page.reload({ waitUntil: 'networkidle' });
			assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#2e3440');
			await settings({ theme: 'dark' });
			await page.reload({ waitUntil: 'networkidle' });
			assert.notDeepEqual((await computed(page, 'var(--bg-base)')).slice(0, 3), [0x2e, 0x34, 0x40]);
		} finally {
			await settings({ scheme: 'heddohon' });
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/* Measure the semantic tokens against the real raised and hover plates.
	 * The visual package applies them to these rows; fills are checked only
	 * under their own labels, not as text on the plates. */
	test('the real current and hover rows read their semantic tokens at 4.5:1', async () => {
		await settings({ theme: 'terminal', scheme: 'heddohon', accent: 'artwork' });
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			const schemes = (await optionsOf(select(page, 'scheme'))).map(([value]) => value);
			await page.goto(app.url + '/folders/d-al1', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: /^(Play|Pause) Song 1a$/ }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			await page.locator('.track.current').waitFor();
			await page.locator('.track:not(.current)').first().hover();
			await page.waitForFunction(() => {
				const row = document.querySelector('.track:hover:not(.current)');
				return row && getComputedStyle(row, '::before').opacity === '1';
			});
			const measured = await page.evaluate((schemes) => {
				const root = document.documentElement;
				const current = document.querySelector('.track.current');
				const hover = document.querySelector('.track:hover:not(.current)');
				if (!current || !hover) return { low: ['the current or hover row is missing'], checks: 0 };
				const inline = root.style.cssText;
				const chosen = { scheme: root.dataset.scheme, accent: root.dataset.accent };
				const still = document.createElement('style');
				still.textContent = '*, *::before, *::after { transition: none !important; }';
				document.head.append(still);
				const probe = document.createElement('div');
				document.body.append(probe);
				const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
				const rgb = (value) => {
					probe.style.color = value;
					canvas.clearRect(0, 0, 1, 1);
					canvas.fillStyle = getComputedStyle(probe).color;
					canvas.fillRect(0, 0, 1, 1);
					return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
				};
				const luminance = (colour) =>
					colour.reduce((sum, c, at) => {
						const v = c / 255;
						return sum + (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][at];
					}, 0);
				const ratio = (one, two) => {
					const [hi, lo] = [luminance(rgb(one)), luminance(rgb(two))].sort((a, b) => b - a);
					return (hi + 0.05) / (lo + 0.05);
				};
				const low = [];
				let checks = 0;
				const check = (name, one, two) => {
					checks++;
					const found = ratio(one, two);
					if (found < 4.5) low.push(`${name} at ${found.toFixed(2)}`);
				};
				const same = (name, one, two) => {
					if (rgb(one).join(',') !== rgb(two).join(',')) low.push(`${name} is not on its stated surface`);
				};
				const parts = [
					['current title', current, '.title', '--accent-text-raised'],
					['current artist', current, '.sub', '--text-muted-raised'],
					['current duration', current, '.duration', '--text-faint-raised'],
					['current index', current, '.index', '--accent-text-raised'],
					['hover title', hover, '.title', '--text-strong-raised'],
					['hover artist', hover, '.sub', '--text-muted-raised'],
					['hover duration', hover, '.duration', '--text-faint-raised'],
					['hover index', hover, '.index .resting', '--text-strong-raised']
				];
				for (const [name, row] of [['current', current], ['hover', hover]]) {
					if (row.querySelector('.quality .badge')) parts.push([`${name} quality`, row, '.quality .badge', '--text-muted-raised']);
				}
				for (const [name, row, selector] of parts) if (!row.querySelector(selector)) low.push(`${name} is missing`);
				for (const scheme of schemes) {
					root.dataset.scheme = scheme;
					root.dataset.accent = 'artwork';
					const hoverGround = getComputedStyle(hover, '::before').backgroundColor;
					same(`${scheme}: the hover row`, hoverGround, 'var(--bg-hover)');
					for (const accent of ['artwork', 'green', 'amber', 'cyan', 'violet', 'rose', 'white']) {
						root.dataset.accent = accent;
						if (accent === 'artwork') {
							root.style.setProperty('--art-h', '255');
							root.style.setProperty('--art-s', '38%');
						}
						const currentGround = getComputedStyle(current).backgroundColor;
						same(`${scheme}/${accent}: the current row`, currentGround, 'var(--accent-selected)');
						check(`${scheme}/${accent}: the fill label`, 'var(--accent-contrast)', 'var(--accent)');
						check(`${scheme}/${accent}: the hover fill label`, 'var(--accent-contrast)', 'var(--accent-strong)');
						for (const [name, row, selector, token] of parts) {
							if (!row.querySelector(selector)) continue;
							const ground = row === current ? currentGround : hoverGround;
							check(`${scheme}/${accent}: ${name} ${token}`, `var(${token})`, ground);
						}
					}
				}
				root.style.cssText = inline;
				root.dataset.scheme = chosen.scheme;
				root.dataset.accent = chosen.accent;
				probe.remove();
				still.remove();
				return { low, checks, parts: parts.length };
			}, schemes);
			assert.deepEqual(measured.low, []);
			assert.equal(measured.checks, schemes.length * 7 * (measured.parts + 2));
		} finally {
			await liquid();
			subsonic.state.audio = null;
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * Two lists that kept Liquid's hover: a wash of the accent that opens from
	 * the left, with the cover lifting over a glow or the name stepping right.
	 */
	test('the tiles under Jump back in and the playlists in the picker hover as flat rows', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		const hover = (selector, moved) =>
			page.evaluate(
				([selector, moved]) => {
					const row = document.querySelector(selector);
					const wash = getComputedStyle(row, '::before');
					return { wash: wash.backgroundImage, moved: getComputedStyle(row.querySelector(moved)).translate };
				},
				[selector, moved]
			);
		try {
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			const tile = page.locator('section.resume a.tile').first();
			await tile.hover();
			await page.waitForTimeout(400);
			assert.deepEqual(await hover('section.resume a.tile:hover', '.thumb'), { wash: 'none', moved: 'none' });
			assert.equal(await tile.locator('.thumb').evaluate((el) => getComputedStyle(el, '::before').display), 'none', 'the cover still casts a glow');

			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			await page.locator('.track').first().getByRole('button', { name: 'More for Song 1a' }).click();
			await page.getByRole('menuitem', { name: 'Add to playlist…' }).click();
			const row = page.locator('dialog.picker .row').first();
			await row.hover();
			await page.waitForTimeout(400);
			assert.deepEqual(await hover('dialog.picker .row:hover', '.name'), { wash: 'none', moved: 'none' });
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the command line opens on :, ; and Ctrl+K, suggests, runs, and says what went wrong', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			const field = page.getByRole('combobox', { name: 'Command' });

			// The button names its shortcut, and is drawn in the accent until the line has been opened once.
			const button = page.getByRole('button', { name: 'Command line' });
			assert.match(await button.textContent(), /command\s*Ctrl K/);
			assert.equal(await button.evaluate((node) => node.classList.contains('fresh')), true);

			// A command's name suggests the commands it begins.
			await page.keyboard.press(':');
			await field.waitFor();
			await field.pressSequentially('se');
			const names = await page.getByRole('option').allTextContents();
			assert.ok(names.some((name) => name.startsWith('seek')) && names.some((name) => name.startsWith('search')), names.join(' | '));

			// cd goes to a page; the line closes and the strip says where.
			await field.fill('');
			await field.pressSequentially('cd albums');
			await page.keyboard.press('Enter');
			await page.waitForURL(/\/albums$/);
			await field.waitFor({ state: 'detached', timeout: 2000 });
			await page.getByRole('status').filter({ hasText: '~/albums' }).waitFor();

			// play looks the words up and plays the best match.
			await page.keyboard.press('Control+k');
			await field.pressSequentially('play Artist 0003');
			await page.getByRole('option').first().waitFor();
			await page.keyboard.press('Enter');
			await page.getByRole('status').filter({ hasText: /^playing Song 3a/ }).waitFor();
			assert.equal(await page.evaluate(() => document.title.includes('Song 3a')), true);

			// `;`, the same key without Shift.
			await page.keyboard.press(';');
			await field.pressSequentially('vol 40');
			await page.keyboard.press('Enter');
			await page.getByRole('status').filter({ hasText: 'volume 40' }).waitFor();

			// Plain words that are not a command search the library instead.
			await page.keyboard.press(':');
			await field.pressSequentially('frobnicate');
			await page.keyboard.press('Enter');
			await page.getByRole('alert').filter({ hasText: 'Nothing in the library matches "frobnicate"' }).waitFor();
			await page.keyboard.press('Escape');
			assert.equal(await field.count(), 0);
			assert.equal(await button.evaluate((node) => node.classList.contains('fresh')), false, 'the button still asks to be found');

			// Typing in a field does not open it.
			await page.goto(app.url + '/search', { waitUntil: 'networkidle' });
			await page.getByRole('searchbox').first().pressSequentially('a:b');
			assert.equal(await field.count(), 0, 'a colon typed into the search field opened the command line');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('cd goes to a section of Settings, and eq sets the equaliser', async () => {
		await settings({ theme: 'terminal' });
		const { page, problems } = await watchedPage();
		const command = async (line, said) => {
			await page.keyboard.press('Control+k');
			const field = page.getByRole('combobox', { name: 'Command' });
			await field.pressSequentially(line);
			await page.keyboard.press('Enter');
			await page.getByRole('status').filter({ hasText: said }).waitFor();
		};
		try {
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			const field = page.getByRole('combobox', { name: 'Command' });

			// A slash after settings lists its sections; before it, the places.
			await page.keyboard.press('Control+k');
			await field.pressSequentially('cd settings/s');
			const options = await page.getByRole('option').allTextContents();
			assert.deepEqual(options.map((option) => option.trim()), ['settings/security', 'settings/sharing', 'settings/storage']);
			await page.keyboard.press('Escape');

			await command('cd settings/security', '~/settings/security');
			assert.match(page.url(), /\/settings\?tab=security$/);
			await page.getByRole('heading', { name: 'Two-step sign-in' }).waitFor();

			// From Settings itself: the open section follows the address.
			await command('cd settings/playback', '~/settings/playback');
			await page.getByRole('heading', { name: 'Transcoding' }).waitFor();
			assert.equal(await page.getByRole('heading', { name: 'Two-step sign-in' }).isVisible(), false);

			await page.keyboard.press('Control+k');
			await field.pressSequentially('cd settings/nowhere');
			await page.keyboard.press('Enter');
			await page.getByRole('alert').filter({ hasText: 'Settings has appearance' }).waitFor();
			await page.keyboard.press('Escape');

			await command('eq bass', 'equaliser bass');
			const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('heddohon:audio-processing')));
			assert.equal(saved.enabled, true);
			assert.deepEqual(saved.gains, [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]);
			await command('eq off', /^processing off/);
			assert.equal((await page.evaluate(() => JSON.parse(localStorage.getItem('heddohon:audio-processing')))).enabled, false);
		} finally {
			await page.evaluate(() => localStorage.removeItem('heddohon:audio-processing')).catch(() => undefined);
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the shortcuts sheet opens on ?, and Q, L and M work in any theme', async () => {
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al1', { waitUntil: 'networkidle' });
			await page.locator('body').focus();
			await page.keyboard.press('?');
			const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
			await sheet.waitFor({ state: 'visible' });
			assert.ok((await sheet.textContent()).includes('Play or pause'));
			await page.keyboard.press('Escape');
			await sheet.waitFor({ state: 'hidden' });

			// L opens the lyrics and the same key closes them; Q opens the queue.
			await page.keyboard.press('l');
			await page.locator('aside.panel .lyrics-layer').waitFor();
			await page.keyboard.press('l');
			await page.locator('aside.panel .lyrics-layer').waitFor({ state: 'detached' });
			await page.keyboard.press('q');
			await page.locator('aside.panel .queue').waitFor();
			await page.keyboard.press('q');
			await page.locator('aside.panel .queue').waitFor({ state: 'detached' });

			// M mutes and unmutes: the volume fold's key changes its name.
			const mute = page.locator('aside.panel .volume button[aria-label="Mute"]');
			await mute.waitFor();
			await page.keyboard.press('m');
			await page.locator('aside.panel .volume button[aria-label="Unmute"]').waitFor();
			await page.keyboard.press('m');
			await mute.waitFor();
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('the command line and quick search open in every theme', async () => {
		const { page } = await watchedPage();
		try {
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			await page.keyboard.press('/');
			const field = page.getByRole('combobox', { name: 'Command' });
			await field.waitFor();
			// Plain words show library results, taken on Enter.
			await field.pressSequentially('Album 4');
			await page.getByRole('option').first().waitFor();
			await page.keyboard.press('Enter');
			await page.waitForURL(/\/albums\/al4$/);
			await field.waitFor({ state: 'detached' });

			// The path strip's button opens the same panel in Liquid.
			await page.goto(app.url + '/', { waitUntil: 'networkidle' });
			const button = page.getByRole('button', { name: 'Command line' });
			await button.waitFor();
			await button.click();
			await field.waitFor();
			await page.keyboard.press('Escape');
			assert.equal(await field.count(), 0);
		} finally {
			await page.close();
		}
	});
});

describe('Glitch', () => {
	/* As for Terminal: each test sets the theme and puts Liquid back. */
	const settings = (patch) => context.request.patch(`${app.url}/api/settings`, { data: patch, headers: { origin: app.url } });
	const liquid = () => settings({ theme: 'dark', accent: 'artwork' });

	test('no page logs an error in it', async () => {
		await settings({ theme: 'glitch' });
		const { page, problems } = await watchedPage();
		try {
			for (const path of ['/', '/albums', '/albums/al1', '/artists', '/artists/ar1', '/favourites', '/genres', '/radio', '/library', '/playlists', '/playlists/import', '/folders', '/history', '/stats', '/stats/recap', '/stats/recap/story', '/search?q=song', '/people', '/settings', '/downloads']) {
				const response = await page.goto(app.url + path, { waitUntil: 'networkidle' });
				assert.equal(response?.status(), 200, path);
				assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'glitch', path);
			}
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('draws a subtle CRT overlay, dithered player art, halftone album art and monospace type', async () => {
		await settings({ theme: 'glitch' });
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		subsonic.state.coverColors.set('al-37', [220, 60, 30]);
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al37', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: 'Play Song 37a', exact: true }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			await page.waitForTimeout(500);
			const seen = await page.evaluate(() => {
				const panel = document.querySelector('aside.panel');
				const title = panel.querySelector('.title');
				const art = panel.querySelector('.art');
				const volume = panel.querySelector('.volume-slider [role="slider"]');
				const overlay = document.querySelector('.glitch-overlay');
				const accent = document.createElement('div');
				accent.style.color = 'var(--accent)';
				document.body.append(accent);
				const drawn = {
					theme: document.documentElement.dataset.theme,
					canvas: getComputedStyle(document.documentElement).backgroundColor,
					bar: document.querySelector('meta[name="theme-color"]').getAttribute('content'),
					overlay: Boolean(overlay?.querySelector('canvas')),
					overlayPointer: overlay ? getComputedStyle(overlay).pointerEvents : null,
					overlayOpacity: overlay ? Number(getComputedStyle(overlay).opacity) : null,
					halftone: Boolean(document.querySelector('.halftone-art canvas')),
					playerArtCanvas: Boolean(art?.querySelector('.dither canvas')),
					playerArtCover: Boolean(art?.querySelector('.fallback .cover')),
					volume: Boolean(volume),
					face: getComputedStyle(document.body).fontFamily.split(',')[0].replaceAll('"', '').trim(),
					titleFace: getComputedStyle(title).fontFamily.split(',')[0].replaceAll('"', '').trim(),
					titleColour: getComputedStyle(title).color === getComputedStyle(accent).color,
					titleShadow: getComputedStyle(title).textShadow
				};
				accent.remove();
				return drawn;
			});
			assert.equal(seen.theme, 'glitch');
			assert.equal(seen.canvas, 'rgb(5, 5, 5)');
			assert.equal(seen.bar, '#050505');
			assert.equal(seen.overlay, true, 'the CRT overlay is missing');
			assert.equal(seen.overlayPointer, 'none', 'the CRT overlay takes pointer events');
			assert.ok(seen.overlayOpacity > 0 && seen.overlayOpacity < 0.4, `the CRT overlay is not subtle: ${seen.overlayOpacity}`);
			assert.equal(seen.halftone, true, 'album art is not a halftone');
			assert.equal(seen.playerArtCanvas, true, 'the player art is not the dither canvas');
			assert.equal(seen.playerArtCover, true, 'the player has no plain cover fallback');
			assert.equal(seen.volume, true, 'the volume slider is missing');
			assert.equal(seen.face, 'Heddohon Terminal');
			assert.equal(seen.titleFace, 'Heddohon Terminal');
			assert.ok(seen.titleColour, 'the title is not in the accent');
			assert.notEqual(seen.titleShadow, 'none');
		} finally {
			await liquid();
			subsonic.state.audio = null;
			subsonic.state.coverColors.delete('al-37');
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	/*
	 * No colour anywhere: every token is a neutral grey, the accent ignores
	 * the artwork and every fixed accent from Settings, and pictures and
	 * canvases are drawn in grey. The grey tokens hold 4.5:1.
	 */
	test('stays black and white whatever the accent or artwork colour says', async () => {
		await settings({ theme: 'glitch' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums', { waitUntil: 'networkidle' });
			const measured = await page.evaluate(() => {
				const root = document.documentElement;
				root.style.transition = 'none';
				const probe = document.createElement('div');
				document.body.append(probe);
				const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
				const rgb = (value) => {
					probe.style.color = value;
					canvas.clearRect(0, 0, 1, 1);
					canvas.fillStyle = getComputedStyle(probe).color;
					canvas.fillRect(0, 0, 1, 1);
					return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
				};
				const luminance = (colour) =>
					colour.reduce((sum, c, at) => {
						const v = c / 255;
						return sum + (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][at];
					}, 0);
				const ratio = (one, two) => {
					const [hi, lo] = [luminance(rgb(one)), luminance(rgb(two))].sort((a, b) => b - a);
					return (hi + 0.05) / (lo + 0.05);
				};
				const tokens = [
					'--bg-base', '--bg-sunken', '--bg-surface', '--bg-raised', '--bg-hover', '--bg-active',
					'--text-strong', '--text-default', '--text-muted', '--text-faint',
					'--border-hairline', '--border-strong', '--accent', '--accent-strong', '--accent-quiet',
					'--accent-contrast', '--accent-wash', '--accent-selected', '--led', '--positive', '--danger',
					'--glitch-ghost-light', '--glitch-ghost-dark', '--tui-panel'
				];
				const coloured = tokens.filter((token) => {
					const [r, g, b] = rgb(`var(${token})`);
					return r !== g || g !== b;
				});
				const accent = rgb('var(--accent)').join(',');
				const accents = {};
				for (const value of ['artwork', 'green', 'amber', 'cyan', 'violet', 'rose', 'white']) {
					root.dataset.accent = value;
					root.style.setProperty('--art-h', '140');
					root.style.setProperty('--art-s', '80%');
					root.style.setProperty('--art-l', '50%');
					accents[value] = rgb('var(--accent)').join(',');
				}
				const low = [];
				for (const [label, one, two] of [
					['the accent on the pane', 'var(--accent)', 'var(--bg-surface)'],
					['the label on the accent', 'var(--accent-contrast)', 'var(--accent)'],
					['the indicator on the pane', 'var(--led)', 'var(--bg-surface)']
				]) {
					const found = ratio(one, two);
					if (found < 4.5) low.push(`${label} at ${found.toFixed(2)}`);
				}
				for (const tone of ['strong', 'default', 'muted', 'faint']) {
					const found = ratio(`var(--text-${tone})`, 'var(--bg-surface)');
					if (found < 4.5) low.push(`--text-${tone} at ${found.toFixed(2)}`);
				}
				const image = document.createElement('img');
				const art = document.querySelector('.halftone-art canvas');
				document.body.append(image);
				const filters = [getComputedStyle(image).filter, art ? getComputedStyle(art).filter : null];
				let canvasGrey = true;
				const context = art?.getContext('2d');
				if (art && context) {
					const pixels = context.getImageData(0, 0, art.width, art.height).data;
					for (let i = 0; i < pixels.length; i += 4 * 37) {
						if (pixels[i] !== pixels[i + 1] || pixels[i + 1] !== pixels[i + 2]) {
							canvasGrey = false;
							break;
						}
					}
				}
				image.remove();
				probe.remove();
				return { coloured, accent, accents, low, filters, canvasGrey };
			});
			assert.deepEqual(measured.coloured, [], 'a Glitch token is not grey');
			assert.equal(measured.accent, '240,240,240');
			for (const [accent, colour] of Object.entries(measured.accents)) {
				assert.equal(colour, measured.accent, `accent ${accent} changed the colour`);
			}
			assert.deepEqual(measured.low, []);
			assert.equal(measured.filters[0], 'grayscale(1)', 'a picture is not grey');
			assert.equal(measured.filters[1], 'none', 'a CSS filter is laid over the WebGL canvas');
			assert.equal(measured.canvasGrey, true, 'the halftone canvas is not grey');
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('Settings omits its accent, colour scheme, dots, player artwork and background', async () => {
		await settings({ theme: 'glitch' });
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/settings', { waitUntil: 'networkidle' });
			assert.equal(await page.locator('input[name="theme"]').inputValue(), 'glitch');
			assert.equal(new Map(await optionsOf(select(page, 'theme'))).get('glitch'), 'Glitch');
			const rows = {
				scheme: await select(page, 'scheme').count(),
				accent: await select(page, 'accent').count(),
				dots: await select(page, 'dots').count(),
				art: await select(page, 'playerArt').count(),
				aurora: await select(page, 'aurora').count(),
				face: new Map(await optionsOf(select(page, 'font'))).get('manrope')
			};
			assert.deepEqual(rows, { scheme: 0, accent: 0, dots: 0, art: 0, aurora: 0, face: 'JetBrains Mono' });
		} finally {
			await liquid();
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe("Liquid's frost", () => {
	/*
	 * Since 2026-11-29 a pane is one even frost: the cover's colour mixed into
	 * it all the way down, with no grain and no fade, and what floats has a
	 * rim lit along the top. Accounts start in Liquid.
	 */
	test('is glass with no grain or fade, the cover in its ground, and a lit rim on what floats', async () => {
		subsonic.state.audio = { type: 'audio/wav', body: silentWav(30) };
		subsonic.state.coverColors.set('al-37', [220, 60, 30]);
		const { page, problems } = await watchedPage();
		try {
			await page.goto(app.url + '/albums/al37', { waitUntil: 'networkidle' });
			await page.getByRole('button', { name: 'Play Song 37a', exact: true }).click();
			await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0));
			await page.goto(app.url + '/library', { waitUntil: 'networkidle' });
			// As long as the room takes to reach the cover's colour.
			await page.waitForTimeout(2200);
			const seen = await page.evaluate(() => {
				const rail = document.querySelector('nav.rail');
				const tile = document.querySelector('main .way');
				const wash = getComputedStyle(rail, '::after');
				// Through a canvas, which reads `color(srgb ...)` as well as `rgb()`.
				const canvas = document.createElement('canvas').getContext('2d');
				canvas.fillStyle = getComputedStyle(tile).backgroundColor;
				canvas.fillRect(0, 0, 1, 1);
				const [r, , b] = canvas.getImageData(0, 0, 1, 1).data;
				return {
					images: [getComputedStyle(rail).backgroundImage, getComputedStyle(tile).backgroundImage],
					mask: wash.maskImage || wash.webkitMaskImage,
					warm: r - b,
					rim: getComputedStyle(rail).boxShadow
				};
			});
			assert.deepEqual(seen.images, ['none', 'none'], 'no grain and no fade on the glass');
			assert.equal(seen.mask, 'none', "the rail's wash is even, not faded down");
			assert.ok(seen.warm >= 4, `a tile's ground takes the red cover: ${seen.warm}`);
			assert.match(seen.rim, /rgba\(255, 255, 255, 0\.3\) 0px 1px 0px 0px inset/, `the rail's rim: ${seen.rim}`);
		} finally {
			subsonic.state.audio = null;
			subsonic.state.coverColors.delete('al-37');
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});

describe('signing in on a slow device', () => {
	/*
	 * Svelte sets an input's `value` attribute as it hydrates, over what was
	 * typed before. On a slow phone the name typed while the page's code ran
	 * was gone, and the press on Sign in found the field empty. The page's
	 * name field takes the server's answer as its default value instead.
	 */
	test('a name and password typed before the page has hydrated still sign in', async () => {
		const slow = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		try {
			const page = await slow.newPage();
			const cdp = await slow.newCDPSession(page);
			await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
			await page.goto(`${app.url}/login`);
			await page.getByLabel('Username').fill('testuser');
			await page.getByLabel('Password').fill('testpass');
			await page.getByRole('button', { name: 'Sign in', exact: true }).click();
			await page.waitForURL((url) => url.pathname === '/', { timeout: 15_000 });
		} finally {
			await slow.close();
		}
	});
});
