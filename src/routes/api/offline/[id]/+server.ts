import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { tiedToSession } from '#lib/server/auth.ts';
import { proxyMedia, proxyTranscode, relayRequestFor, streamRequestFrom } from '#lib/server/proxy.ts';
import type { TranscodeRequest } from '#lib/server/backends/types.ts';

/**
 * The audio for a desktop offline download, at the quality that download
 * chose. Without quality parameters the original file is sent; with `codec`
 * and `bitrate`, that transcode is made, whatever the account's playback
 * streaming setting says. The values are held to the same allowlist as the
 * Playback settings, and normal `/api/stream` playback still follows the
 * account's settings alone.
 */
const CODECS = new Set(['mp3', 'opus', 'aac']);
const BITRATES = new Set([96, 128, 192, 256, 320]);

const handler: RequestHandler = async (event) => tiedToSession(event.locals.session!, event.request.signal, await respond(event));

const respond = async (event: Parameters<RequestHandler>[0]): Promise<Response> => {
	const session = event.locals.session!;
	const id = event.params.id;
	if (id.length === 0 || id.length >= 256) error(404, 'Not found');
	const codec = event.url.searchParams.get('codec');
	const bitrate = Number(event.url.searchParams.get('bitrate'));
	let transcode: TranscodeRequest | null = null;
	if (codec !== null || event.url.searchParams.has('bitrate')) {
		if (!CODECS.has(codec ?? '') || !BITRATES.has(bitrate)) error(400, 'Unsupported transcode quality');
		transcode = { codec: codec as TranscodeRequest['codec'], bitrateKbps: bitrate };
	}
	const req = streamRequestFrom(event);
	const asked = relayRequestFor(req, transcode);
	const relayed = () =>
		proxyMedia(
			event,
			'stream',
			(backend) => backend.openStream(session.credential, id, asked, transcode),
			{ transcode: transcode !== null }
		);
	if (!transcode) return relayed();

	const key = [session.account.id, id, transcode.codec, transcode.bitrateKbps].join('\u0000');
	return proxyTranscode(
		event,
		key,
		(backend) => backend.openStream(session.credential, id, { method: 'GET', whole: true }, transcode),
		relayed
	);
};

export const GET = handler;
export const HEAD = handler;
