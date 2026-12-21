/**
 * The player's volume in this browser.
 *
 * Kept in localStorage, like the audio output and the equaliser, and not in
 * the account's settings: the level belongs to the device's speakers or
 * headphones and differs between them.
 */

const STORAGE_KEY = 'heddohon:volume';
export const DEFAULT_VOLUME = 0.85;

/** The kept level, or the default where there is none or storage cannot be read. */
export function storedVolume(): number {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		const kept = raw === null ? NaN : Number(raw);
		return Number.isFinite(kept) ? Math.min(1, Math.max(0, kept)) : DEFAULT_VOLUME;
	} catch {
		return DEFAULT_VOLUME;
	}
}

/** Keeps the level. Storage that throws (a private window, a full one) keeps nothing. */
export function keepVolume(level: number): void {
	try {
		localStorage.setItem(STORAGE_KEY, String(Math.min(1, Math.max(0, level))));
	} catch {
		// Played at this level until the page goes; nothing kept.
	}
}
