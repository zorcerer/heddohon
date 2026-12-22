import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { nearestCoverSize, proxyMedia, streamRequestFrom } from '#lib/server/proxy.ts';
import { cachedCoverHeaders, collectCover, coverScope, readCover, writeCover } from '#lib/server/covercache.ts';

/**
 * Whether this request may write the cover to the cache.
 *
 * The cookie is `SameSite=Lax`, so a top-level navigation from another site
 * arrives signed in: another site could otherwise make a signed-in browser
 * read covers of its choosing into the cache, up to the cache's budget. The
 * cover is still served, only not kept: a navigation to an image is not a
 * request to fail, and a 403 would tell the other site whether the visitor is
 * signed in.
 *
 * `none` is a typed or bookmarked navigation, and absent is a client that does
 * not send the header (curl, the suites, a native app), which is also the case
 * the cache exists for.
 */
function mayStore(request: Request): boolean {
	const site = request.headers.get('sec-fetch-site');
	return site === null || site === 'same-origin' || site === 'none';
}

const handler: RequestHandler = async (event) => {
	const session = event.locals.session;
	if (!session) error(401, 'Not signed in');
	const size = nearestCoverSize(event.url.searchParams.get('size'));
	const id = event.params.id;
	// A cached cover skips the music server, so its permission check does not
	// run on a hit. The scope stands in for it: on Jellyfin the key carries the
	// viewer, so a hit is this account's own earlier fetch.
	const scope = coverScope(session.account);

	const hit = await readCover(scope, id, size);
	if (hit) {
		const headers = cachedCoverHeaders(hit.contentType, hit.etag);
		// Without this a browser revalidating after its max-age would be sent the
		// whole cover again, where the proxy would have relayed a 304.
		if (event.request.headers.get('if-none-match') === hit.etag) {
			return new Response(null, { status: 304, headers });
		}
		// A `Buffer` is a `Uint8Array`; wrap a view rather than copying the image.
		const bytes = new Uint8Array(hit.body.buffer as ArrayBuffer, hit.body.byteOffset, hit.body.byteLength);
		return new Response(event.request.method === 'HEAD' ? null : bytes, { status: 200, headers });
	}

	const req = streamRequestFrom(event);
	const response = await proxyMedia(event, 'cover', (media) =>
		media.openCover(session.credential, id, size, req)
	);

	/*
	 * Cached on the way past.
	 *
	 * The body is split as it arrives: one half goes to the browser, the other
	 * is collected and written once complete, so a client that disconnects
	 * leaves no half-written file. Read whole before the first byte was sent,
	 * an uncached cover was held for its whole transfer from the music server.
	 * Only a plain 200 is kept: a 206 is a fragment and a 304 has no body.
	 *
	 * Both halves are read to the end. A clone left one unread, and an unread
	 * body holds the upstream connection open until it is collected. A client
	 * that goes away cancels only its own half, and the cover is still stored.
	 */
	if (response.status === 200 && event.request.method === 'GET' && response.body && mayStore(event.request)) {
		const type = response.headers.get('content-type') ?? '';
		const [toClient, toCache] = response.body.tee();
		void collectCover(toCache).then((body) => {
			if (body) return writeCover(scope, id, size, type, body);
		});
		return new Response(toClient, { status: 200, headers: response.headers });
	}

	return response;
};

export const GET = handler;
export const HEAD = handler;
