/**
 * A ZIP archive streamed as it is made: the album downloads Jellyfin has no
 * archive endpoint for (`openAlbumArchive` in `backends/jellyfin.ts`).
 *
 * Each file is stored, not compressed, as Navidrome's `download` does, and
 * written with a data descriptor (bit 3): its CRC and sizes are only known
 * after its bytes have passed, so the archive keeps no file in memory. The
 * central directory holds one entry per file and is written at the end.
 *
 * Sizes and offsets are 32-bit, as in `zip.ts`: an album past 4GB, or an
 * archive of 65536 files, is refused rather than written wrong. A streaming
 * ZIP64 writer would lift that; an album this large is not what this is for.
 */
import { crc32Update, dosTime } from './zip';

export interface ZipStreamEntry {
	name: string;
	/**
	 * Opens the file's bytes when the writer reaches it, so one upstream
	 * stream is open at a time. Null is an empty file.
	 */
	open: () => Promise<ReadableStream<Uint8Array> | null>;
}

const MAX32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;

interface Written {
	name: Buffer;
	crc: number;
	size: number;
	offset: number;
}

function header(name: Buffer, time: number, date: number, crc: number, size: number, offset?: number): Buffer {
	if (offset === undefined) {
		// Local file header: version 2.0, UTF-8 names (bit 11), data descriptor
		// (bit 3), stored (method 0). CRC and sizes are zero until the descriptor.
		const fixed = Buffer.alloc(30);
		fixed.writeUInt32LE(0x04034b50, 0);
		fixed.writeUInt16LE(20, 4);
		fixed.writeUInt16LE(0x0008 | 0x0800, 6);
		fixed.writeUInt16LE(0, 8);
		fixed.writeUInt16LE(time, 10);
		fixed.writeUInt16LE(date, 12);
		fixed.writeUInt32LE(0, 14);
		fixed.writeUInt32LE(0, 18);
		fixed.writeUInt32LE(0, 22);
		fixed.writeUInt16LE(name.length, 26);
		fixed.writeUInt16LE(0, 28);
		return Buffer.concat([fixed, name]);
	}
	// Central directory entry: made by version 2.0, same fields, then the
	// offset of the local header before the name.
	const fixed = Buffer.alloc(46);
	fixed.writeUInt32LE(0x02014b50, 0);
	fixed.writeUInt16LE(20, 4);
	fixed.writeUInt16LE(20, 6);
	fixed.writeUInt16LE(0x0008 | 0x0800, 8);
	fixed.writeUInt16LE(0, 10);
	fixed.writeUInt16LE(time, 12);
	fixed.writeUInt16LE(date, 14);
	fixed.writeUInt32LE(crc, 16);
	fixed.writeUInt32LE(size, 20);
	fixed.writeUInt32LE(size, 24);
	fixed.writeUInt16LE(name.length, 28);
	fixed.writeUInt16LE(0, 30);
	fixed.writeUInt16LE(0, 32);
	fixed.writeUInt16LE(0, 34);
	fixed.writeUInt16LE(0, 36);
	fixed.writeUInt32LE(0, 38);
	fixed.writeUInt32LE(offset, 42);
	return Buffer.concat([fixed, name]);
}

export function zipStream(entries: ZipStreamEntry[], at: Date = new Date()): ReadableStream<Uint8Array> {
	if (entries.length > MAX_ENTRIES) return errorStream(new Error('Too many files in one archive'));
	const { time, date } = dosTime(at);
	const names = entries.map((entry) => Buffer.from(entry.name, 'utf8'));
	const written: Written[] = [];

	let index = 0;
	let current: { reader: ReadableStreamDefaultReader<Uint8Array>; crc: number; size: number; offset: number } | null = null;
	let offset = 0;
	let done = false;

	const add = (bytes: Uint8Array) => {
		if (offset + bytes.length > MAX32) throw new Error('The archive is larger than 4GB');
		offset += bytes.length;
	};

	const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
		const directory: Buffer[] = [];
		let directorySize = 0;
		for (const file of written) {
			const entry = header(file.name, time, date, file.crc, file.size, file.offset);
			directory.push(entry);
			directorySize += entry.length;
		}
		const listed = Buffer.concat(directory);
		const end = Buffer.alloc(22);
		end.writeUInt32LE(0x06054b50, 0);
		end.writeUInt16LE(0, 4);
		end.writeUInt16LE(0, 6);
		end.writeUInt16LE(written.length, 8);
		end.writeUInt16LE(written.length, 10);
		end.writeUInt32LE(directorySize, 12);
		end.writeUInt32LE(offset, 16);
		end.writeUInt16LE(0, 20);
		add(listed);
		controller.enqueue(listed);
		controller.enqueue(end);
		done = true;
		controller.close();
	};

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				if (done) return;
				if (!current) {
					if (index >= entries.length) return finish(controller);
					const entry = entries[index];
					const body = await entry.open();
					if (!body) {
						const start = offset;
						const name = names[index++];
						const local = header(name, time, date, 0, 0);
						add(local);
						controller.enqueue(local);
						const descriptor = Buffer.alloc(16);
						descriptor.writeUInt32LE(0x08074b50, 0);
						add(descriptor);
						controller.enqueue(descriptor);
						written.push({ name, crc: 0, size: 0, offset: start });
						return;
					}
					const start = offset;
					const name = names[index];
					const local = header(name, time, date, 0, 0);
					add(local);
					controller.enqueue(local);
					current = { reader: body.getReader(), crc: 0xffffffff, size: 0, offset: start };
					return;
				}
				const { done: ended, value } = await current.reader.read();
				if (ended) {
					await current.reader.releaseLock();
					const crc = (current.crc ^ 0xffffffff) >>> 0;
					const descriptor = Buffer.alloc(16);
					descriptor.writeUInt32LE(0x08074b50, 0);
					descriptor.writeUInt32LE(crc, 4);
					descriptor.writeUInt32LE(current.size, 8);
					descriptor.writeUInt32LE(current.size, 12);
					add(descriptor);
					controller.enqueue(descriptor);
					written.push({ name: names[index++], crc, size: current.size, offset: current.offset });
					current = null;
					return;
				}
				if (value && value.length) {
					current.crc = crc32Update(current.crc, value);
					current.size += value.length;
					add(value);
					controller.enqueue(value);
				}
			} catch (err) {
				const reader = current?.reader;
				current = null;
				await reader?.cancel().catch(() => undefined);
				done = true;
				controller.error(err);
			}
		},
		async cancel() {
			const reader = current?.reader;
			current = null;
			done = true;
			await reader?.cancel().catch(() => undefined);
		}
	});
}

function errorStream(err: Error): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.error(err);
		}
	});
}
