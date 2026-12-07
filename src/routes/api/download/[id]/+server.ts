import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { backendFor, UpstreamError } from '#lib/server/backends/index.ts';
import { config } from '#lib/server/config.ts';
import { tiedToSession } from '#lib/server/auth.ts';
import { proxyMedia, streamRequestFrom } from '#lib/server/proxy.ts';
import type { Song } from '#lib/types.ts';
import { refusedCredential } from '#lib/server/library.ts';
import { attachment } from '#lib/server/attachment.ts';

/**
 * The original file, as a download.
 *
 * The bytes `/api/stream` sends, with the account's credential, never
 * transcoded, with `Content-Disposition: attachment` and a name built from the
 * tags. Ranges are relayed, so a browser can resume.
 *
 * `HEDDOHON_DOWNLOADS=false` removes the button and this route. It is not copy
 * protection: a signed-in browser is sent the same file to play it.
 */
const handler: RequestHandler = async (event) => {
	const session = event.locals.session;
	if (!session) error(401, 'Not signed in');
	if (!config().downloads) error(404, 'Not found');
	const id = event.params.id;
	if (id.length === 0 || id.length >= 256) error(404, 'Not found');

	const backend = backendFor(session.account.backend);
	let song: Song | undefined;
	try {
		[song] = await backend.getSongs(session.credential, [id]);
	} catch (err) {
		await refusedCredential(event.locals, err);
		if (!(err instanceof UpstreamError)) throw err;
		error(err.kind === 'not_found' ? 404 : 502, 'Not found');
	}
	if (!song) error(404, 'Not found');

	const req = streamRequestFrom(event);
	const response = await proxyMedia(event, 'stream', (media) =>
		media.openStream(session.credential, id, req, null)
	);
	if (response.status === 200 || response.status === 206) {
		response.headers.set('content-disposition', attachment([song.artist, song.title], 'track', song.quality.format?.toLowerCase() ?? '', 'audio'));
	}
	return tiedToSession(session, event.request.signal, response);
};

export const GET = handler;
export const HEAD = handler;
