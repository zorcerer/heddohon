import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { deleteCustomScheme, saveCustomScheme, schemeSummary } from '#lib/server/schemes.ts';
import { administrator, readJson, schemeFailure } from '../shared.ts';

/** Save a Terminal document under the id in its address, never under a path in its data. */
export const PUT: RequestHandler = async ({ locals, params, request }) => {
	await administrator(locals);
	try {
		const scheme = saveCustomScheme(params.id, await readJson(request));
		return json(schemeSummary(scheme));
	} catch (err) {
		schemeFailure(err);
	}
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	await administrator(locals);
	try {
		return json(schemeSummary(deleteCustomScheme(params.id)));
	} catch (err) {
		schemeFailure(err);
	}
};
