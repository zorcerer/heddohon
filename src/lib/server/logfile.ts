/**
 * The log, kept on disk as well as written to stdout and stderr.
 *
 * One file a day in `HEDDOHON_DATA_DIR/logs`, `heddohon-YYYY-MM-DD.log`, by
 * the UTC date its lines carry. Files dated more than
 * `HEDDOHON_LOG_KEEP_DAYS` days back (7 unless set) are deleted when the
 * process starts and each time the date changes. 0 writes and deletes none.
 *
 * `docker logs` is gone with the container. This is for reading the log after
 * an update replaced it.
 *
 * The files hold the same lines at the same level, so at the default level a
 * working server writes an empty directory.
 *
 * Read from the environment, as in `log.ts`. A directory that cannot be made
 * or written to turns the files off for the life of the process and is
 * reported once, on stderr. Logging never throws. Writes are queued and
 * appended asynchronously, in order, so a debug log line never blocks the
 * request that wrote it.
 */
import { mkdir, open as openFile, readdir, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { building } from '$app/env';

const DEFAULT_KEEP_DAYS = 7;
/** Ten years; the bound only keeps the date arithmetic sane. */
const MAX_KEEP_DAYS = 3650;
const FILE = /^heddohon-(\d{4}-\d{2}-\d{2})\.log$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function envKeepDays(): number {
	const raw = (process.env.HEDDOHON_LOG_KEEP_DAYS ?? '').trim();
	if (raw === '') return DEFAULT_KEEP_DAYS;
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value >= 0 ? Math.min(value, MAX_KEEP_DAYS) : DEFAULT_KEEP_DAYS;
}

const keepDays = envKeepDays();
const directory = join((process.env.HEDDOHON_DATA_DIR ?? '').trim() || '/data', 'logs');

let open: { day: string; handle: FileHandle } | null = null;
let off = keepDays === 0 || building;

interface Pending {
	day: string;
	line: string;
	onFailure?: (failure: string) => void;
}

const queue: Pending[] = [];
let draining = false;
const idle: (() => void)[] = [];

/** How many days of log files are kept; 0 when none are written. */
export function logKeepDays(): number {
	return off ? 0 : keepDays;
}

/** Deletes the files dated more than `keepDays` days before `today`. Other files in the directory are left. */
async function prune(today: string): Promise<void> {
	const cutoff = Date.parse(`${today}T00:00:00Z`) - keepDays * DAY_MS;
	for (const name of await readdir(directory)) {
		const day = FILE.exec(name)?.[1];
		if (!day) continue;
		const at = Date.parse(`${day}T00:00:00Z`);
		if (Number.isFinite(at) && at < cutoff) {
			try {
				await unlink(join(directory, name));
			} catch {
				// Gone already, or not ours to delete; the next change of date tries again.
			}
		}
	}
}

async function append(task: Pending): Promise<void> {
	if (open?.day !== task.day) {
		if (open) {
			const closing = open.handle;
			open = null;
			await closing.close().catch(() => undefined);
		}
		await mkdir(directory, { recursive: true });
		// Appended to: a restart on the same day carries on in the same file.
		open = { day: task.day, handle: await openFile(join(directory, `heddohon-${task.day}.log`), 'a', 0o640) };
		await prune(task.day);
	}
	await open.handle.write(`${task.line}\n`);
}

async function turnOff(task: Pending, err: unknown): Promise<void> {
	off = true;
	queue.length = 0;
	if (open) {
		const closing = open.handle;
		open = null;
		await closing.close().catch(() => undefined);
	}
	try {
		task.onFailure?.(err instanceof Error ? err.message : String(err));
	} catch {
		// Reporting the failure is the caller's; logging itself never throws.
	}
}

async function drain(): Promise<void> {
	try {
		while (queue.length > 0 && !off) {
			const task = queue[0];
			try {
				await append(task);
				queue.shift();
			} catch (err) {
				await turnOff(task, err);
			}
		}
	} finally {
		draining = false;
		if (queue.length > 0 && !off) {
			draining = true;
			void drain();
		} else {
			for (const done of idle.splice(0)) done();
		}
	}
}

/**
 * Queues a line for the file of the day in `time` (an ISO timestamp).
 * `onFailure` is called once, with what went wrong, the one time the files are
 * turned off.
 */
export function writeLogFile(time: string, line: string, onFailure?: (failure: string) => void): void {
	if (off) return;
	queue.push({ day: time.slice(0, 10), line, onFailure });
	if (!draining) {
		draining = true;
		void drain();
	}
}

/** Resolves once every line queued before the call has been written or dropped. */
export function flushLogFile(): Promise<void> {
	if (!draining && queue.length === 0) return Promise.resolve();
	return new Promise((resolve) => idle.push(resolve));
}
