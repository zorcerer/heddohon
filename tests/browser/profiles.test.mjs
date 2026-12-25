/**
 * Profile pages in Chromium: the owner picks an album and writes a bio on
 * their own page, and another account sees it under People (`profilepage.ts`).
 *
 *   npm run build && npm run test:browser
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { startApp } from '../e2e/harness.mjs';
import { startJellyfin, startSubsonic } from '../e2e/mocks.mjs';

let subsonic;
let jellyfin;
let app;
let browser;

before(async () => {
	subsonic = await startSubsonic({ artistCount: 10 });
	jellyfin = await startJellyfin();
	app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, env: { HEDDOHON_REMOTE_CONTROL: 'false' } });
	browser = await chromium.launch();
});

after(async () => {
	await browser?.close();
	await app?.stop();
	await subsonic?.close();
	await jellyfin?.close();
});

async function signedIn(username, password) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const answer = await context.request.post(`${app.url}/login`, {
		form: { username, password, backend: 'subsonic', next: '/' },
		headers: { origin: app.url, accept: 'text/html' },
		maxRedirects: 0
	});
	assert.equal(answer.status(), 303);
	const page = await context.newPage();
	const problems = [];
	// The cover the mock answers with a page fails to load on purpose; the
	// browser reports each such request on the console.
	page.on(
		'console',
		(message) =>
			message.type() === 'error' && !/^Failed to load resource/.test(message.text()) && problems.push(`${page.url()}: ${message.text()}`)
	);
	page.on('pageerror', (err) => problems.push(`${page.url()}: ${err.message}`));
	return { page, problems };
}

test('an album is picked and the page listed, and another account sees it under People', async () => {
	// A cover the music server answers with a page instead of an image: the
	// proxy refuses it, and the tile falls back to its glyph.
	subsonic.state.coverTypes.set('al-5', 'text/html');
	const owner = await signedIn('testuser', 'testpass');
	await owner.page.goto(`${app.url}/people`);
	await owner.page.getByRole('link', { name: 'Your profile' }).first().click();
	// The page as the others see it, and the editor only once asked for.
	const edit = owner.page.getByRole('button', { name: 'Edit profile' });
	await edit.waitFor();
	const heading = owner.page.getByRole('heading', { name: 'Edit your profile' });
	assert.equal(await heading.isVisible(), false, 'the editor is on the page before it is opened');

	// Escape closes it and drops what was typed.
	await edit.click();
	await heading.waitFor();
	await owner.page.getByRole('textbox', { name: /Bio/ }).fill('Not kept.');
	await owner.page.keyboard.press('Escape');
	await heading.waitFor({ state: 'hidden' });
	await edit.click();
	assert.equal(await owner.page.getByRole('textbox', { name: /Bio/ }).inputValue(), '');

	await owner.page.getByLabel('Search for an album').fill('Album');
	await owner.page.getByRole('button', { name: /Album 3/ }).click();
	await owner.page.getByRole('button', { name: /Album 5/ }).click();
	await owner.page.getByRole('textbox', { name: /Bio/ }).fill('Records I keep coming back to.');
	await owner.page.getByRole('checkbox', { name: /The other accounts on this server/ }).check();
	await owner.page.getByRole('button', { name: 'Save', exact: true }).click();
	// A save closes the editor.
	await heading.waitFor({ state: 'hidden' });
	const tile = owner.page.locator('.favourites li').first();
	await tile.getByText('Album 3').waitFor();
	// Read through the owner's credential by its place on the page.
	await tile.locator('img').evaluate(
		(img) => new Promise((done, fail) => (img.complete && img.naturalWidth > 0 ? done(true) : ((img.onload = done), (img.onerror = fail))))
	);

	const other = await signedIn('seconduser', 'secondpass');
	await other.page.goto(`${app.url}/people`);
	await other.page.getByRole('link', { name: /testuser/ }).click();
	await other.page.getByText('Records I keep coming back to.').waitFor();
	await other.page.locator('.favourites').getByText('Album 3').waitFor();
	assert.equal(await other.page.getByRole('button', { name: 'Edit profile' }).count(), 0);
	assert.equal(await other.page.getByRole('heading', { name: 'Edit your profile' }).count(), 0);

	// A full load of the page, covers drawn on the server: an `onerror` there
	// was an inline handler the policy refused.
	await other.page.reload({ waitUntil: 'networkidle' });
	await other.page.locator('.favourites img').first().waitFor();
	// The cover that does not load, drawn on the server: an `onerror` there is an
	// inline handler the policy refuses as the image fails, and the glyph never came.
	await other.page.locator('.favourites li').nth(1).locator('.none').waitFor();

	assert.deepEqual([...owner.problems, ...other.problems], []);
});

test('the picture on the home page leads to the account’s own profile', async () => {
	const owner = await signedIn('testuser', 'testpass');
	await owner.page.goto(app.url, { waitUntil: 'networkidle' });
	const me = owner.page.getByRole('link', { name: 'Your profile' });
	await me.click();
	await owner.page.waitForURL(/\/people\/[0-9a-f]{24}$/);
	await owner.page.getByRole('button', { name: 'Edit profile' }).waitFor();
	assert.deepEqual(owner.problems, []);
});

// #386: an album is taken out of "Listened to lately" in the editor.
test('an album is taken out of the ones listened to lately', async () => {
	const owner = await signedIn('testuser', 'testpass');
	const { default: Database } = await import('better-sqlite3');
	const db = new Database(`${app.dataDir}/heddohon.db`);
	try {
		const account = db.prepare('SELECT id FROM accounts WHERE username = ?').get('testuser').id;
		const insert = db.prepare(
			'INSERT INTO plays (account_id, song_id, played_at, title, artist, artist_id, album, album_id, cover_art, duration) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
		);
		insert.run(account, 's7a', Date.now() - 2000, 'Song', 'Artist Seven', 'ar7', 'Album 7', 'al7', 'al-7', 200);
		insert.run(account, 's8a', Date.now() - 1000, 'Song', 'Artist Eight', 'ar8', 'Album 8', 'al8', 'al-8', 200);
	} finally {
		db.close();
	}
	await owner.page.goto(`${app.url}/people`);
	await owner.page.getByRole('link', { name: 'Your profile' }).first().click();
	await owner.page.getByRole('button', { name: 'Edit profile' }).click();
	const heading = owner.page.getByRole('heading', { name: 'Edit your profile' });
	await heading.waitFor();
	// The list is the page's as saved, so it is there once the switch is.
	await owner.page.getByRole('checkbox', { name: /listened to lately/ }).check();
	await owner.page.getByRole('button', { name: 'Save', exact: true }).click();
	await heading.waitFor({ state: 'hidden' });
	await owner.page.getByRole('button', { name: 'Edit profile' }).click();
	await owner.page.getByRole('button', { name: 'Remove Album 8' }).click();
	assert.equal(await owner.page.getByRole('button', { name: 'Remove Album 8' }).count(), 0);
	await owner.page.getByRole('button', { name: 'Save', exact: true }).click();
	await heading.waitFor({ state: 'hidden' });
	const lately = owner.page.locator('ul.recent li');
	await lately.first().waitFor();
	assert.deepEqual(await lately.evaluateAll((items) => items.map((item) => item.getAttribute('title'))), ['Album 7 · Artist Seven']);
	assert.deepEqual(owner.problems, []);
});

test('People cards keep the shared card surface in Terminal', async () => {
	const owner = await signedIn('testuser', 'testpass');
	const other = await signedIn('seconduser', 'secondpass');
	const original = await (await other.page.request.get(`${app.url}/api/settings`)).json();
	try {
		await owner.page.goto(`${app.url}/people`, { waitUntil: 'networkidle' });
		await owner.page.getByRole('link', { name: 'Your profile' }).first().click();
		await owner.page.getByRole('button', { name: 'Edit profile' }).click();
		await owner.page.getByRole('checkbox', { name: /The other accounts on this server/ }).check();
		await owner.page.getByRole('button', { name: 'Save', exact: true }).click();
		await owner.page.getByRole('heading', { name: 'Edit your profile' }).waitFor({ state: 'hidden' });
		await other.page.request.patch(`${app.url}/api/settings`, { data: { theme: 'terminal' }, headers: { origin: app.url } });

		await other.page.goto(`${app.url}/people`, { waitUntil: 'networkidle' });
		const card = other.page.locator('a.card.hh-card.hh-glass').first();
		await card.waitFor();
		const seen = await card.evaluate((el) => {
			const probe = document.createElement('div');
			probe.className = 'hh-card hh-glass';
			el.parentElement.append(probe);
			const actual = getComputedStyle(el);
			const shared = getComputedStyle(probe);
			const read = (style) => ({
				background: style.backgroundColor,
				shadow: style.boxShadow,
				radius: style.borderRadius,
				border: style.borderTopColor
			});
			const result = { card: read(actual), shared: read(shared) };
			probe.remove();
			return result;
		});
		assert.deepEqual(seen.card, seen.shared, 'the MediaCard rule changed a People card');
	} finally {
		await other.page.request.patch(`${app.url}/api/settings`, { data: { theme: original.theme }, headers: { origin: app.url } });
		await owner.page.context().close();
		await other.page.context().close();
	}
	assert.deepEqual([...owner.problems, ...other.problems], []);
});
