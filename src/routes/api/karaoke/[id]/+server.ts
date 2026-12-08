import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { config } from '#lib/server/config.ts';
import { destroyAllSessions, tiedToSession } from '#lib/server/auth.ts';
import { backendFor, UpstreamError } from '#lib/server/backends/index.ts';
import { MEDIA_CSP, parseRange } from '#lib/server/proxy.ts';
import { karaokeFor, KaraokeError } from '#lib/server/karaoke/karaoke.ts';

/**
 * A song as karaoke, its vocals turned down, as a 16-bit WAV in ranges.
 *
 * The first request for a song makes it (`karaoke/karaoke.ts`) and is
 * answered once it is made: about a sixteenth of the song's length on an
 * idle server, longer behind other songs. A HEAD makes it too, and the player
 * sends one for the next track as a track starts. The song is read with the
 * account's own login, as `/api/stream` reads it, and never transcoded.
 *
 * 404 with `HEDDOHON_KARAOKE` off. 503 when too many songs are waiting, 413
 * for a song past `MAX_SECONDS`, 502 when the decode or the model failed.
 */
const handler: RequestHandler = async (event) => {
	const session = event.locals.session!;
	if (!config().karaoke) error(404, 'Not found');
	const id = event.params.id;
	if (id.length === 0 || id.length >= 256) error(404, 'Not found');

	let wav: Uint8Array;
	try {
		wav = await karaokeFor(session.account.id, id, async () => {
			const upstream = await backendFor(session.account.backend).openStream(session.credential, id, { method: 'GET' });
			if (upstream.status === 401 || upstream.status === 403) {
				await upstream.body?.cancel().catch(() => undefined);
				await destroyAllSessions(session.account.id);
				error(401, 'The music server rejected your saved credentials. Please sign in again.');
			}
			if (upstream.status === 404) error(404, 'Not found');
			if (upstream.status >= 400 || !upstream.body) {
				await upstream.body?.cancel().catch(() => undefined);
				error(502, `Music server returned HTTP ${upstream.status}`);
			}
			return upstream.body;
		});
	} catch (err) {
		if (err instanceof KaraokeError) {
			if (err.kind === 'busy') error(503, err.message);
			if (err.kind === 'long') error(413, err.message);
			error(502, err.message);
		}
		if (err instanceof UpstreamError) {
			if (err.kind === 'auth') {
				await destroyAllSessions(session.account.id);
				error(401, 'The music server rejected your saved credentials. Please sign in again.');
			}
			error(err.status === 404 ? 404 : 502, err.message);
		}
		throw err;
	}

	const headers = new Headers({
		'cache-control': 'private, max-age=3600',
		'x-content-type-options': 'nosniff',
		'content-type': 'audio/wav',
		'content-security-policy': MEDIA_CSP,
		'content-disposition': 'inline',
		'accept-ranges': 'bytes'
	});
	const head = event.request.method === 'HEAD';
	const total = wav.byteLength;
	const range = parseRange(event.request.headers.get('range'));
	if (!range) {
		headers.set('content-length', String(total));
		return tiedToSession(session, event.request.signal, new Response(head ? null : bodyOf(wav, 0, total - 1), { status: 200, headers }));
	}
	if (range.start >= total) {
		headers.set('content-range', `bytes */${total}`);
		return new Response(null, { status: 416, headers });
	}
	const end = Math.min(range.end ?? total - 1, total - 1);
	headers.set('content-range', `bytes ${range.start}-${end}/${total}`);
	headers.set('content-length', String(end - range.start + 1));
	return tiedToSession(session, event.request.signal, new Response(head ? null : bodyOf(wav, range.start, end), { status: 206, headers }));
};

/** Bytes `start` to `end` inclusive, in pieces of 256KB. */
function bodyOf(wav: Uint8Array, start: number, end: number): ReadableStream<Uint8Array> {
	let at = start;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (at > end) return controller.close();
			const to = Math.min(end + 1, at + 256 * 1024);
			controller.enqueue(wav.subarray(at, to));
			at = to;
		}
	});
}

export const GET = handler;
export const HEAD = handler;
