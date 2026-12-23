/**
 * The results of sound analysis as the rest of the server reads them: the one
 * `analysis.db`, and a song's volume levelling from its measured loudness
 * (issue #320).
 *
 * Kept apart from `job.ts`, which imports the backends to read the library:
 * the backends import this to level each song they map, and importing the job
 * from there would go round in a circle.
 */
import { join } from 'node:path';
import type { ReplayGain, Song } from '#lib/types.ts';
import { config } from '../config';
import { SoundIndex } from './similar.ts';
import { fileKeyOf } from './source.ts';
import { AnalysisStore, measuredKey } from './store.ts';
import type { Measurement, SongRef } from './store.ts';

let results: AnalysisStore | null = null;

/** `analysis.db` in the data directory, opened on first use. */
export function analysisStore(): AnalysisStore {
	results ??= new AnalysisStore(join(config().dataDir, 'analysis.db'));
	return results;
}

/** Closes `analysis.db`, on shutdown. */
export function closeAnalysisStore(): void {
	results?.close();
}

/** The loudness ReplayGain 2.0 levels to. */
export const TARGET_LUFS = -18;

/**
 * The song with what sound analysis measured of it: a track gain from its
 * loudness, where the music server sent none, and its tempo and key, for the
 * crossfade (issue #324). Tags win for the gain, and so does Jellyfin's own
 * measurement.
 *
 * The gain brings it to -18 LUFS, so -10 LUFS is -8 dB. No peak: the one
 * measured is of a 90-second excerpt and not the file, so it cannot promise
 * the rest stays under full scale. Without one the player only ever lowers a
 * song (`#gainFor` in `player.svelte.ts`), and a quiet song plays as it is.
 * No album gain either: the player reads the track gain wherever there is
 * one, so an album gain beside it would not be read.
 *
 * Nothing while the server does not analyse, and nothing for a radio
 * station. The song came from the music server with the asking account's own
 * login, so the account can see it (SECURITY.md, **Sound analysis**).
 */
export function levelled(backend: string, song: Song): Song {
	if (song.live) return song;
	let measured: Measurement | null;
	try {
		if (!config().analysis) return song;
		measured = analysisStore().measuredOf({ backend, songId: song.id, fileKey: fileKeyOf(song) });
	} catch {
		// A deployment still being set up, or a file that cannot be read: as unmeasured.
		return song;
	}
	if (!measured) return song;
	return withMeasurement(song, measured);
}

/**
 * `levelled` for a list of songs: one batched lookup of the ones that are
 * not live, so mapping a library of 2,500 favourites or a restored queue of
 * 1,000 tracks does not query `analysis.db` once per song.
 */
export function levelledMany(backend: string, songs: Song[]): Song[] {
	if (songs.length === 0) return songs;
	let measured: Map<string, Measurement>;
	const refs: SongRef[] = [];
	const keys = new Map<Song, string>();
	try {
		if (!config().analysis) return songs;
		for (const song of songs) {
			if (song.live) continue;
			const ref = { backend, songId: song.id, fileKey: fileKeyOf(song) };
			refs.push(ref);
			keys.set(song, measuredKey(ref));
		}
		measured = analysisStore().measuredMany(backend, refs);
	} catch {
		// A deployment still being set up, or a file that cannot be read: as unmeasured.
		return songs;
	}
	if (measured.size === 0) return songs;
	return songs.map((song) => {
		const found = keys.has(song) ? measured.get(keys.get(song)!) : undefined;
		return found ? withMeasurement(song, found) : song;
	});
}

/** The song with what was measured of it, as `levelled` applies it. */
function withMeasurement(song: Song, measured: Measurement): Song {
	// Measured as the file is now: a "Sounds like this" mix can start from it (#323).
	let next: Song = { ...song, analysed: true };
	const loudness = measured.loudness;
	if (!song.replayGain && loudness !== null && loudness > -70) {
		const gain: ReplayGain = {
			trackGain: Math.round((TARGET_LUFS - loudness) * 100) / 100,
			albumGain: null,
			trackPeak: null,
			albumPeak: null,
			measured: true
		};
		next = { ...next, replayGain: gain };
	}
	if (measured.tempo !== null && measured.tempoConfidence !== null) {
		next = {
			...next,
			sound: { tempo: Math.round(measured.tempo * 10) / 10, tempoConfidence: Math.round(measured.tempoConfidence * 10) / 10, key: measured.key }
		};
	}
	return next;
}

/**
 * How long a sound-alike index is used before it is built again from
 * `analysis.db`, so songs the job measured since join it. Building one of
 * 50,000 songs reads 6.4MB and takes tens of milliseconds.
 */
const INDEX_MS = 5 * 60 * 1000;

const indexes = new Map<string, { index: SoundIndex; builtAt: number }>();

/**
 * The music server's songs by how they sound (issue #321), or null while the
 * server does not analyse or nothing of it is measured.
 */
export function soundIndex(backend: string): SoundIndex | null {
	try {
		if (!config().analysis) return null;
		let held = indexes.get(backend);
		if (!held || Date.now() - held.builtAt > INDEX_MS) {
			const { songIds, vectors } = analysisStore().vectors(backend);
			held = { index: new SoundIndex(songIds, vectors), builtAt: Date.now() };
			indexes.set(backend, held);
		}
		return held.index.size > 0 ? held.index : null;
	} catch {
		// A deployment still being set up, or a file that cannot be read: nothing measured.
		return null;
	}
}

/** Drops the indexes, after the results were removed. */
export function forgetSoundIndexes(): void {
	indexes.clear();
}
