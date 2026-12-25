import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { Refused, schemeSummary, validateCustomScheme } from '#lib/server/schemes.ts';
import { administrator, readJson } from '../shared.ts';

/** Derive a preview from the same reader a save uses. Nothing is written. */
export const POST: RequestHandler = async ({ locals, request }) => {
	await administrator(locals);
	try {
		const input = await readJson(request);
		const id = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>).id : undefined;
		if (typeof id !== 'string') throw new Refused('"id" is missing or is not a string');
		const scheme = validateCustomScheme(id, input);
		return json({ valid: true, ...schemeSummary(scheme), css: scheme.css });
	} catch (err) {
		if (!(err instanceof Refused)) throw err;
		return json(
			{ valid: false, error: { code: err.code, message: err.message } },
			{ status: err.status }
		);
	}
};
