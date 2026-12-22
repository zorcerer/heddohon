/**
 * The administrator's scheme editor: import, live validation, scoped preview,
 * direct export, save/delete, keyboard controls and axe.
 *
 *   npm run build
 *   node --test tests/browser/scheme-editor.test.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { app, subsonic, setUpSuite, watchedPage } from './suite.mjs';

const axeSource = readFileSync(new URL('../../node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');

setUpSuite();

const dark = (id, body = {}) => ({
	id,
	heddohon: 2,
	name: 'Browser scheme',
	base: 'terminal',
	polarity: 'dark',
	ground: '#191724',
	raised: '#26233a',
	foreground: '#e0def4',
	accents: { green: '#9ccfd8', amber: '#f6c177', cyan: '#9ccfd8', violet: '#c4a7e7', rose: '#ebbcba', white: '#e0def4' },
	...body,
	id
});

const light = (id, body = {}) => ({
	id,
	heddohon: 2,
	name: 'Browser light',
	base: 'terminal',
	polarity: 'light',
	ground: '#f4f5f6',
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
	accents: { green: '#167333', amber: '#955600', cyan: '#0b6b88', violet: '#6741c2', rose: '#b3245a', white: '#111315' },
	...body,
	id
});

async function openEditor(page) {
	await page.goto(app.url + '/settings?tab=appearance', { waitUntil: 'networkidle' });
	const editor = page.locator('#scheme-editor');
	await editor.waitFor({ state: 'visible' });
	await page.locator('[data-scheme-preview]').waitFor();
	return editor;
}

async function importScheme(page, scheme) {
	const validated = page.waitForResponse((response) => {
		if (!response.url().endsWith('/api/schemes/validate') || response.request().method() !== 'POST') return false;
		return response.request().postDataJSON()?.id === scheme.id;
	});
	await page.getByLabel('Import scheme', { exact: true }).setInputFiles({
		name: `${scheme.id}.json`,
		mimeType: 'application/json',
		buffer: Buffer.from(JSON.stringify(scheme))
	});
	return validated;
}

async function axeViolations(page) {
	await page.evaluate(axeSource);
	return page.evaluate(async () => {
		const report = await axe.run(document.querySelector('#scheme-editor'), { resultTypes: ['violations'] });
		return report.violations.map((violation) => ({ id: violation.id, targets: violation.nodes.map((node) => node.target) }));
	});
}

async function currentPreviewContrast(page) {
	return page.locator('[data-preview="current"]').evaluate((element) => {
		const rgb = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
		const luminance = (value) =>
			rgb(value).reduce((sum, channel, at) => {
				const part = channel / 255;
				return sum + (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][at];
			}, 0);
		const [hi, lo] = [luminance(getComputedStyle(element).color), luminance(getComputedStyle(element).backgroundColor)].sort((a, b) => b - a);
		return (hi + 0.05) / (lo + 0.05);
	});
}

describe('the administrator scheme editor', () => {
	test('imports with FileReader, shows live surface warnings, and keeps preview tokens off the root', async () => {
		const { page, problems } = await watchedPage();
		const original = await (await page.context().request.get(`${app.url}/api/settings`)).json();
		await page.context().request.patch(`${app.url}/api/settings`, { data: { theme: 'terminal' }, headers: { origin: app.url } });
		try {
			await openEditor(page);
			const saveDisabled = await page.getByRole('button', { name: 'Save', exact: true }).isDisabled();
			const draftId = await page.getByLabel('Id', { exact: true }).inputValue();
			await page.getByLabel('Import scheme', { exact: true }).setInputFiles({
				name: 'oversized.json',
				mimeType: 'application/json',
				buffer: Buffer.alloc(16 * 1024 + 1, 32)
			});
			await page.locator('[data-scheme-warning]').filter({ hasText: /16384 bytes/ }).waitFor();
			assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).isDisabled(), saveDisabled);
			assert.equal(await page.getByLabel('Id', { exact: true }).inputValue(), draftId, 'a refused import keeps the draft');
			const rootBefore = await page.evaluate(() => ({
				inline: document.documentElement.style.cssText,
				ground: getComputedStyle(document.documentElement).getPropertyValue('--bg-base')
			}));
			const response = await importScheme(page, light('browser-light'));
			assert.equal(response.status(), 200);
			const preview = page.locator('[data-scheme-preview]');
			await preview.waitFor();
			assert.equal(await page.getByLabel('Id', { exact: true }).inputValue(), 'browser-light');
			assert.equal(await page.getByLabel('Polarity', { exact: true }).inputValue(), 'light');
			assert.match(await preview.getAttribute('style'), /--bg-base:\s*#f4f5f6/);
			assert.match(await preview.getAttribute('style'), /--text-faint-raised:/);
			assert.equal(await preview.locator('style').count(), 0, 'preview uses inline declarations, not a stylesheet');
			for (const surface of ['ordinary', 'sunken', 'raised', 'hover', 'active', 'primary', 'current', 'field']) {
				await page.locator(`[data-preview="${surface}"]`).waitFor();
			}
			for (const accent of ['green', 'amber', 'cyan', 'violet', 'rose', 'white']) {
				await page.getByLabel('Preview accent', { exact: true }).selectOption(accent);
				const ratio = await currentPreviewContrast(page);
				assert.ok(ratio >= 4.5, `${accent} preview current row holds ${ratio.toFixed(2)}:1`);
			}
			const rootAfter = await page.evaluate(() => ({
				inline: document.documentElement.style.cssText,
				ground: getComputedStyle(document.documentElement).getPropertyValue('--bg-base')
			}));
			assert.deepEqual(rootAfter, rootBefore, 'preview declarations did not leak onto the app root');

			const warned = page.waitForResponse(
				(response) => response.url().endsWith('/api/schemes/validate') && response.request().postDataJSON()?.faint === '#aaaaaa'
			);
			await page.getByLabel('Faint', { exact: true }).fill('#aaaaaa');
			assert.equal((await warned).status(), 400);
			await page.locator('[data-scheme-warning]').filter({ hasText: /faint.*surface.*under 4.5:1/i }).waitFor();
			const expectedProblem = problems.findIndex((message) => message.includes('Failed to load resource') && message.includes('400 (Bad Request)'));
			assert.ok(expectedProblem >= 0, 'the intentional validation failure did not reach the browser console');
			problems.splice(expectedProblem, 1);
			assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);
			assert.equal(await page.locator('[data-scheme-preview]').count(), 0, 'an invalid draft has no stale preview');

			const corrected = page.waitForResponse((response) => {
				if (!response.url().endsWith('/api/schemes/validate')) return false;
				const body = response.request().postDataJSON();
				return body?.id === 'browser-light' && body?.faint === undefined;
			});
			await page.getByLabel('Faint', { exact: true }).fill('');
			assert.equal((await corrected).status(), 200);
			await page.locator('[data-scheme-preview]').waitFor();
			assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).isEnabled(), true);

			const named = page.waitForResponse(
				(response) => response.url().endsWith('/api/schemes/validate') && response.request().postDataJSON()?.name === 'Keyboard scheme'
			);
			await page.getByLabel('Name', { exact: true }).focus();
			await page.keyboard.press('Control+A');
			await page.keyboard.type('Keyboard scheme');
			await page.keyboard.press('Tab');
			assert.equal(
				await page.getByLabel('Polarity', { exact: true }).evaluate((element) => element === document.activeElement),
				true,
				'Tab reaches the next native control'
			);
			assert.equal((await named).status(), 200);
			await page.locator('[data-scheme-preview]').waitFor();
			assert.deepEqual(await axeViolations(page), []);
		} finally {
			await page.context().request.patch(`${app.url}/api/settings`, {
				data: { theme: original.theme, scheme: original.scheme, accent: original.accent },
				headers: { origin: app.url }
			});
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('keeps version 1 base and polarity meaningless on import', async () => {
		const { page, problems } = await watchedPage();
		try {
			await openEditor(page);
			const response = await importScheme(page, {
				id: 'legacy-scheme',
				heddohon: 1,
				name: 'Legacy scheme',
				base: 'liquid',
				polarity: 'light',
				ground: '#191724',
				raised: '#26233a',
				foreground: '#e0def4',
				accents: { green: '#9ccfd8', amber: '#f6c177', cyan: '#9ccfd8', violet: '#c4a7e7', rose: '#ebbcba', white: '#e0def4' }
			});
			assert.equal(response.status(), 200);
			assert.equal(await page.getByLabel('Id', { exact: true }).inputValue(), 'legacy-scheme');
			assert.equal(await page.getByLabel('Polarity', { exact: true }).inputValue(), 'dark');
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('saves, downloads the validated file directly, and deletes it', async () => {
		const { page, problems } = await watchedPage();
		const id = 'browser-save';
		const target = join(app.dataDir, 'themes', `${id}.json`);
		try {
			await openEditor(page);
			assert.equal((await importScheme(page, dark(id))).status(), 200);
			await page.locator('[data-scheme-preview]').waitFor();
			assert.equal(await page.getByRole('button', { name: 'Export', exact: true }).isDisabled(), true);
			assert.equal(await page.getByRole('link', { name: 'Export', exact: true }).count(), 0, 'an unsaved draft cannot export');
			const saved = page.waitForResponse(
				(response) => response.url().endsWith(`/api/schemes/${id}`) && response.request().method() === 'PUT'
			);
			await page.getByRole('button', { name: 'Save', exact: true }).click();
			assert.equal((await saved).status(), 200);
			await page.getByText('Scheme saved.', { exact: true }).waitFor();
			assert.equal(statSync(target).mode & 0o777, 0o600);

			const exportLink = page.getByRole('link', { name: 'Export', exact: true });
			await exportLink.waitFor();
			assert.equal(await exportLink.getAttribute('href'), `/api/schemes/${id}/export`);
			const downloading = page.waitForEvent('download');
			await exportLink.click();
			const download = await downloading;
			assert.equal(download.suggestedFilename(), `${id}.json`);
			const file = await download.path();
			assert.ok(file);
			assert.equal(JSON.parse(readFileSync(file, 'utf8')).id, id);
			assert.equal(download.url().startsWith(app.url), true, 'the download is a direct same-origin response');

			const dirtied = page.waitForResponse(
				(response) => response.url().endsWith('/api/schemes/validate') && response.request().postDataJSON()?.name === 'Dirty draft'
			);
			await page.getByLabel('Name', { exact: true }).fill('Dirty draft');
			assert.equal((await dirtied).status(), 200);
			assert.equal(await page.getByRole('button', { name: 'Export', exact: true }).isDisabled(), true);
			assert.equal(await page.getByRole('link', { name: 'Export', exact: true }).count(), 0, 'a dirty saved draft cannot export');
			const cleaned = page.waitForResponse(
				(response) => response.url().endsWith('/api/schemes/validate') && response.request().postDataJSON()?.name === 'Browser scheme'
			);
			await page.getByLabel('Name', { exact: true }).fill('Browser scheme');
			assert.equal((await cleaned).status(), 200);
			await exportLink.waitFor();

			await page.getByLabel('Import scheme', { exact: true }).setInputFiles({
				name: 'invalid-import.json',
				mimeType: 'application/json',
				buffer: Buffer.from(
					JSON.stringify({
						id: 'invalid-import',
						heddohon: 2,
						name: 'Invalid import',
						base: 'terminal',
						polarity: 'dark',
						ground: '#191724',
						raised: '#26233a'
					})
				)
			});
			await page.locator('[data-scheme-warning]').filter({ hasText: /foreground/ }).waitFor();
			assert.equal(await page.getByLabel('Id', { exact: true }).inputValue(), id);
			assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Browser scheme');
			assert.equal(await page.getByLabel('Custom scheme', { exact: true }).inputValue(), id);
			assert.equal(await page.getByRole('button', { name: 'Delete', exact: true }).isEnabled(), true);
			await exportLink.waitFor({ state: 'visible' });

			page.once('dialog', (dialog) => void dialog.accept());
			const deleted = page.waitForResponse(
				(response) => response.url().endsWith(`/api/schemes/${id}`) && response.request().method() === 'DELETE'
			);
			await page.getByRole('button', { name: 'Delete', exact: true }).click();
			assert.equal((await deleted).status(), 200);
			assert.equal(existsSync(target), false);
			await page.waitForFunction(() => document.querySelector('#scheme-editor input')?.value === 'my-scheme');
			assert.equal(await page.getByLabel('Id', { exact: true }).inputValue(), 'my-scheme');
			assert.equal(await page.getByRole('button', { name: 'Delete', exact: true }).isDisabled(), true);
		} finally {
			await page.close();
		}
		assert.deepEqual(problems, []);
	});

	test('does not render the editor after the backend demotes the account', async () => {
		const { page, problems } = await watchedPage();
		subsonic.state.admin = false;
		try {
			await page.goto(app.url + '/settings?tab=appearance', { waitUntil: 'networkidle' });
			assert.equal(await page.locator('#scheme-editor').count(), 0);
		} finally {
			subsonic.state.admin = true;
			await page.close();
		}
		assert.deepEqual(problems, []);
	});
});
