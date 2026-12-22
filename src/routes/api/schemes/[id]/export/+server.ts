import type { RequestHandler } from './$types';
import { readCustomScheme } from '#lib/server/schemes.ts';
import { administrator, schemeFailure } from '../../shared.ts';

/** A validated saved document as a direct same-origin attachment. */
export const GET: RequestHandler = async ({ locals, params }) => {
	await administrator(locals);
	try {
		const scheme = readCustomScheme(params.id);
		return new Response(scheme.json, {
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'content-disposition': `attachment; filename="${scheme.id}.json"`,
				'content-length': String(Buffer.byteLength(scheme.json, 'utf8')),
				'cache-control': 'private, no-store'
			}
		});
	} catch (err) {
		schemeFailure(err);
	}
};
