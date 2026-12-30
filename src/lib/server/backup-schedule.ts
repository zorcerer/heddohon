/**
 * Scheduled database backups, kept in `HEDDOHON_DATA_DIR/backups`.
 *
 * Off unless `HEDDOHON_BACKUP_HOURS` is above zero. When on, a backup made by
 * `makeBackup` (the same archive as Settings' Download a backup) is written
 * with mode 0600 and older `heddohon-backup-<time>.zip` files beyond
 * `HEDDOHON_BACKUP_KEEP` are removed. The newest file's own timestamp decides
 * when the next is due, so a restart does not make another one early.
 *
 * `makeBackup` builds the archive in memory and refuses a database past
 * 512MB, so this only runs on a schedule an operator chose, and a failure is
 * logged and retried after the interval rather than stopping the server.
 */
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BackupBusyError, BackupTooLargeError, makeBackup } from './backup';
import { config } from './config';
import { log, reason } from './log';

const HOUR_MS = 60 * 60 * 1000;
const BACKUP_DIR = 'backups';
const NAME = /^heddohon-backup-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})Z\.zip$/;

interface Archive {
	name: string;
	at: number;
	path: string;
}

let timer: NodeJS.Timeout | null = null;
let started = false;
let stopped = false;
let running: Promise<void> | null = null;
/** Set when Settings changes the schedule while a tick is already running. */
let wanted = false;

export const backupDirectory = (dataDir: string) => join(dataDir, BACKUP_DIR);

function timeOf(name: string): number | null {
	const match = NAME.exec(name);
	if (!match) return null;
	const iso = match[1].replace(/T(\d\d)-(\d\d)-(\d\d)$/, 'T$1:$2:$3') + 'Z';
	const at = Date.parse(iso);
	return Number.isFinite(at) ? at : null;
}

async function archives(dir: string): Promise<Archive[]> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw err;
	}
	const found: Archive[] = [];
	for (const name of entries) {
		if (!NAME.test(name)) continue;
		const path = join(dir, name);
		const info = await stat(path).catch(() => null);
		if (!info?.isFile()) continue;
		const fromName = timeOf(name);
		found.push({ name, at: fromName ?? info.mtimeMs, path });
	}
	found.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
	return found;
}

/** Removes scheduled archives past `keep`, newest first; returns how many were removed and what remains. */
export async function pruneBackups(dir: string, keep: number): Promise<{ removed: number; kept: Archive[] }> {
	const found = await archives(dir);
	const kept = found.slice(0, keep);
	const expired = found.slice(keep);
	for (const archive of expired) await rm(archive.path, { force: true });
	return { removed: expired.length, kept };
}

/**
 * Makes one scheduled backup now and rotates the directory. `at` is the
 * timestamp in the file name (the tests pass fixed dates). Throws
 * `BackupBusyError` while a manual or scheduled backup is running.
 */
export async function runScheduledBackup(
	at: Date = new Date(),
	dataDir: string = config().dataDir,
	keep: number = config().backupKeep
): Promise<{ name: string; bytes: number; removed: number; kept: number }> {
	const dir = backupDirectory(dataDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	const backup = await makeBackup(at);
	const final = join(dir, backup.name);
	const temp = join(dir, `.scheduled-${process.pid}-${Date.now()}.tmp`);
	try {
		await writeFile(temp, backup.zip, { mode: 0o600, flag: 'w' });
		await chmod(temp, 0o600);
		await rename(temp, final);
	} catch (err) {
		await rm(temp, { force: true }).catch(() => undefined);
		throw err;
	}
	const { removed, kept } = await pruneBackups(dir, keep);
	log.warn('backup-scheduled', { file: backup.name, bytes: backup.zip.byteLength, kept: kept.length, removed });
	return { name: backup.name, bytes: backup.zip.byteLength, removed, kept: kept.length };
}

function launch(): void {
	if (stopped) return;
	if (running) {
		wanted = true;
		return;
	}
	wanted = false;
	running = tick().finally(() => {
		running = null;
		if (wanted && !stopped) launch();
	});
}

function schedule(ms: number): void {
	if (stopped) return;
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		timer = null;
		launch();
	}, Math.max(1000, ms));
	// A schedule is not a reason to keep the process alive.
	timer.unref();
}

async function tick(): Promise<void> {
	if (stopped) return;
	let cfg;
	try {
		cfg = config();
	} catch {
		// The setup may still be saved in this process; look again shortly.
		schedule(60_000);
		return;
	}
	if (cfg.backupHours <= 0) return;
	const interval = cfg.backupHours * HOUR_MS;
	const dir = backupDirectory(cfg.dataDir);
	try {
		let found = await archives(dir);
		const removed = found.slice(cfg.backupKeep);
		for (const archive of removed) await rm(archive.path, { force: true });
		found = found.slice(0, cfg.backupKeep);
		const newest = found[0]?.at ?? null;
		const now = Date.now();
		if (newest === null || now - newest >= interval) {
			await runScheduledBackup(new Date(), cfg.dataDir, cfg.backupKeep);
			schedule(interval);
		} else {
			schedule(newest + interval - now);
		}
	} catch (err) {
		const why =
			err instanceof BackupTooLargeError || err instanceof BackupBusyError
				? err.message
				: reason(err);
		log.warn('backup-schedule-failed', { detail: why });
		schedule(interval);
	}
}

/** Starts the scheduled backups, once per process. Call with `init` in `hooks.server.ts`. */
export function startBackupSchedule(): void {
	if (started) return;
	started = true;
	launch();
}

/**
 * Re-reads the schedule after Settings changes it: clears the timer and looks
 * now, so turning it on writes the first backup and a new interval or count
 * takes effect without a restart.
 */
export function wakeBackupSchedule(): void {
	if (!started || stopped) return;
	if (timer) {
		clearTimeout(timer);
		timer = null;
	}
	launch();
}

/** Stops the timer and waits for a backup already being written. */
export async function stopBackupSchedule(): Promise<void> {
	stopped = true;
	if (timer) clearTimeout(timer);
	timer = null;
	await running?.catch(() => undefined);
	running = null;
	wanted = false;
	started = false;
	stopped = false;
}
