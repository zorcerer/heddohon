/**
 * Scheduled database backups (HEDDOHON_BACKUP_HOURS and HEDDOHON_BACKUP_KEEP):
 * a ZIP in HEDDOHON_DATA_DIR/backups written owner-only at start-up when none
 * is due, skipped while fresh, rotated to the number kept, and off by default.
 * An administrator sets the interval and count from Settings, Storage,
 * Database backup, and the environment locks a field it gives.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Client, startApp } from './harness.mjs';
import { startJellyfin, startSubsonic } from './mocks.mjs';

const pattern = /^heddohon-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.zip$/;

async function waitFor(names, dir, check, timeout = 5000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const found = existsSync(dir) ? readdirSync(dir).sort() : [];
		if (check(found)) return found;
		if (Date.now() > deadline) return found;
		await new Promise((done) => setTimeout(done, 50));
	}
}

describe('scheduled backups', () => {
	let subsonic;
	let jellyfin;

	before(async () => {
		subsonic = await startSubsonic({ artistCount: 2 });
		jellyfin = await startJellyfin();
	});

	after(async () => {
		await subsonic?.close();
		await jellyfin?.close();
	});

	test('write an owner-only archive on start, wait while fresh, and keep the number asked for', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-schedule-'));
		const dir = join(dataDir, 'backups');
		const env = { HEDDOHON_BACKUP_HOURS: '24', HEDDOHON_BACKUP_KEEP: '2' };
		const start = () => startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir, env });
		try {
			let app = await start();
			const first = await waitFor(null, dir, (found) => found.length === 1);
			assert.equal(first.length, 1, `no scheduled archive was written: ${app.output()}`);
			assert.match(first[0], pattern);
			assert.equal(statSync(dir).mode & 0o777, 0o700, 'the backups directory is not owner-only');
			assert.equal(statSync(join(dir, first[0])).mode & 0o777, 0o600, 'the archive is not owner-only');
			const bytes = readFileSync(join(dir, first[0]));
			assert.equal(bytes.subarray(0, 4).toString('latin1'), 'PK\x03\x04', 'not a ZIP');
			assert.match(app.output(), /backup-scheduled/, 'the log does not say a backup was made');
			await app.stop({ keepData: true });

			// A fresh archive is younger than the interval, so a restart does not duplicate it.
			app = await start();
			await new Promise((done) => setTimeout(done, 250));
			assert.deepEqual(readdirSync(dir).sort(), first, 'a restart while fresh wrote another backup');
			await app.stop({ keepData: true });

			// Old archives beyond the keep count go; the newest are kept.
			for (const stamp of ['2020-01-01T00-00-00Z', '2020-01-02T00-00-00Z', '2020-01-03T00-00-00Z']) {
				writeFileSync(join(dir, `heddohon-backup-${stamp}.zip`), 'old');
				chmodSync(join(dir, `heddohon-backup-${stamp}.zip`), 0o600);
			}
			app = await start();
			const kept = await waitFor(null, dir, (found) => found.length === 2);
			assert.equal(kept.length, 2, `old archives were not rotated: ${app.output()}`);
			assert.equal(kept.includes(first[0]), true, 'the newest archive was removed');
			assert.equal(kept.includes('heddohon-backup-2020-01-03T00-00-00Z.zip'), true, 'the next newest was removed');
			await app.stop({ keepData: true });
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test('an administrator sets the interval and count from Settings, and the schedule starts without a restart', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-schedule-ui-'));
		const dir = join(dataDir, 'backups');
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir });
		const client = new Client(app.url);
		const save = (fields) =>
			client.request('/settings?/saveBackup', {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					accept: 'application/json',
					'x-sveltekit-action': 'true'
				},
				body: new URLSearchParams(fields).toString()
			});
		const kept = () => JSON.parse(readFileSync(join(dataDir, 'setup.json'), 'utf8'));
		try {
			assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			await new Promise((done) => setTimeout(done, 200));
			assert.equal(existsSync(dir), false, 'scheduled backups started before they were set');

			const answer = await save({ backupHours: '12', backupKeep: '3' });
			assert.match(await answer.text(), /"type":"success"/);
			assert.deepEqual([kept().HEDDOHON_BACKUP_HOURS, kept().HEDDOHON_BACKUP_KEEP], ['12', '3']);
			assert.equal(statSync(join(dataDir, 'setup.json')).mode & 0o777, 0o600);
			const first = await waitFor(null, dir, (found) => found.length === 1);
			assert.equal(first.length, 1, `the schedule did not start after saving: ${app.output()}`);
			assert.equal(statSync(dir).mode & 0o777, 0o700);
			assert.equal(statSync(join(dir, first[0])).mode & 0o777, 0o600);
			assert.match(app.output(), /backup-settings-saved.*hours=12.*keep=3/, 'the log does not record the saved schedule');

			const page = (await client.page('/settings?tab=storage')).html;
			assert.match(page, /action="\?\/saveBackup"/);
			assert.match(page, /name="backupHours"/);
			assert.match(page, /value="12"/);

			for (const bad of [
				{ backupHours: '-1', backupKeep: '3' },
				{ backupHours: '12', backupKeep: '0' },
				{ backupHours: 'many', backupKeep: '3' },
				{ backupHours: '12', backupKeep: '1001' }
			]) {
				const refused = await save(bad);
				assert.match(await refused.text(), /backupError|Hours between backups|Backups kept/, JSON.stringify(bad));
			}
			assert.deepEqual([kept().HEDDOHON_BACKUP_HOURS, kept().HEDDOHON_BACKUP_KEEP], ['12', '3']);

			subsonic.state.admin = false;
			try {
				const refused = await save({ backupHours: '1', backupKeep: '2' });
				assert.match(await refused.text(), /Only an administrator/);
				assert.deepEqual([kept().HEDDOHON_BACKUP_HOURS, kept().HEDDOHON_BACKUP_KEEP], ['12', '3']);
			} finally {
				subsonic.state.admin = true;
			}
		} finally {
			await app.stop({ keepData: true });
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test('the environment locks the field it gives', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-schedule-env-'));
		const app = await startApp({
			subsonicUrl: subsonic.url,
			jellyfinUrl: jellyfin.url,
			dataDir,
			env: { HEDDOHON_BACKUP_HOURS: '6', HEDDOHON_BACKUP_KEEP: '4' }
		});
		const client = new Client(app.url);
		try {
			assert.equal((await client.signIn({ username: 'testuser', password: 'testpass', backend: 'subsonic' })).status, 303);
			const answer = await client.request('/settings?/saveBackup', {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					accept: 'application/json',
					'x-sveltekit-action': 'true'
				},
				body: new URLSearchParams({ backupHours: '1', backupKeep: '2' }).toString()
			});
			assert.match(await answer.text(), /"type":"success"/);
			let saved = {};
			try {
				saved = JSON.parse(readFileSync(join(dataDir, 'setup.json'), 'utf8'));
			} catch {
				// No file: nothing was saved.
			}
			assert.deepEqual([saved.HEDDOHON_BACKUP_HOURS, saved.HEDDOHON_BACKUP_KEEP], [undefined, undefined]);
			const page = (await client.page('/settings?tab=storage')).html;
			assert.match(page, /Set by HEDDOHON_BACKUP_HOURS in the environment/);
			assert.match(page, /Set by HEDDOHON_BACKUP_KEEP in the environment/);
			assert.doesNotMatch(page, /name="backupHours"/);
			assert.doesNotMatch(page, /name="backupKeep"/);
		} finally {
			await app.stop();
		}
	});

	test('are off by default', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'heddohon-e2e-schedule-off-'));
		const app = await startApp({ subsonicUrl: subsonic.url, jellyfinUrl: jellyfin.url, dataDir });
		try {
			await new Promise((done) => setTimeout(done, 250));
			assert.equal(existsSync(join(dataDir, 'backups')), false, 'scheduled backups ran without HEDDOHON_BACKUP_HOURS');
		} finally {
			await app.stop();
		}
	});
});
