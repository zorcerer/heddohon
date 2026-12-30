/**
 * Scheduled database backups (HEDDOHON_BACKUP_HOURS and HEDDOHON_BACKUP_KEEP):
 * a ZIP in HEDDOHON_DATA_DIR/backups written owner-only at start-up when none
 * is due, skipped while fresh, rotated to the number kept, and off by default.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startApp } from './harness.mjs';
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
