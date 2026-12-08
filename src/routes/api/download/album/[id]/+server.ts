import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { config } from '#lib/server/config.ts';
import { tiedToSession } from '#lib/server/auth.ts';
import { albumDetail } from '#lib/server/details.ts';
import { library } from '#lib/server/library.ts';
import { proxyMedia } from '#lib/server/proxy.ts';
import { attachment } from '#lib/server/attachment.ts';

/**
 * An album as one ZIP, made by the music server (`openAlbumArchive`), relayed
 * as it arrives and never written to disk. Navidrome only: Jellyfin makes no
 * such file, and this answers 404 there.
 *
 * The music server decides whether the account may download: a refusal is a
 * 403, and the album page leaves the button out for an account it would
 * refuse (`albumDownload` in `downloads.ts`). `HEDDOHON_DOWNLOADS=false`
 * removes this route with the song downloads.
 *
 * One album at a time per account: a ZIP is as large as the album, and a
 * second while one is under way answers 429.
 */
const busy = new Set<string>();

const handler: RequestHandler = async (event) => {
	const session = event.locals.session;
	if (!session) error(401, 'Not signed in');
	if (!config().downloads) error(404, 'Not found');
	const id = event.params.id;
	if (id.length === 0 || id.length >= 256) error(404, 'Not found');

	// The name, and a read through the account's own credential before anything is sent.
	const album = await library(event, (ctx) => {
		if (!ctx.backend.openAlbumArchive) error(404, 'Not found');
		return albumDetail(ctx, id);
	});

	const account = session.account.id;
	if (busy.has(account)) error(429, 'An album is already downloading. Try again when it has finished.');
	busy.add(account);
	let held = true;
	const release = () => {
		if (!held) return;
		held = false;
		busy.delete(account);
	};

	let response: Response;
	try {
		response = await proxyMedia(event, 'archive', (media) =>
			media.openAlbumArchive!(session.credential, id, { method: event.request.method === 'HEAD' ? 'HEAD' : 'GET', signal: event.request.signal })
		);
	} catch (err) {
		release();
		throw err;
	}
	if (response.status !== 200 || !response.body || event.request.method === 'HEAD') {
		release();
		return response;
	}
	// Anything but a ZIP went through the relay as `application/octet-stream`; it is not sent as one.
	if (response.headers.get('content-type') !== 'application/zip') {
		release();
		await response.body.cancel().catch(() => undefined);
		error(502, 'The music server did not send a ZIP.');
	}
	response.headers.set('content-disposition', attachment([album.artist, album.name], 'album', 'zip', 'zip'));
	return tiedToSession(session, event.request.signal, new Response(released(response.body, release), response));
};

/** The body, with `release` called once it ends, fails or is cancelled. */
function released(body: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					release();
					controller.close();
				} else controller.enqueue(value);
			} catch (err) {
				release();
				controller.error(err);
			}
		},
		async cancel(reason) {
			release();
			await reader.cancel(reason).catch(() => undefined);
		}
	});
}

export const GET = handler;
export const HEAD = handler;
