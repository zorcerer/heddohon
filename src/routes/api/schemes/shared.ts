import { error } from '@sveltejs/kit';
import { backendFor } from '#lib/server/backends/index.ts';
import { refusedCredential } from '#lib/server/library.ts';
import { MAX_SCHEME_BYTES, Refused } from '#lib/server/schemes.ts';

/** The music server answers afresh for every validate, read, export and write. */
export async function administrator(locals: App.Locals) {
	const session = locals.session;
	if (!session) error(401, 'Not signed in');
	const backend = backendFor(session.account.backend);
	let role: boolean | null;
	try {
		role = await backend.isAdmin(session.credential);
	} catch (err) {
		await refusedCredential(locals, err);
		error(502, 'The music server could not confirm this account as an administrator.');
	}
	// A clear answer needs no second call. Only an unknown role asks the
	// credential check to distinguish a revoked login from an upstream failure.
	if (role === false) error(403, 'The music server does not list this account as an administrator.');
	if (role === true) return session;
	try {
		await backend.checkCredential(session.credential);
	} catch (err) {
		await refusedCredential(locals, err);
		error(502, 'The music server could not confirm this account as an administrator.');
	}
	error(502, 'The music server did not report whether this account is an administrator.');
}

/** Read JSON as it arrives, rather than allocating an unbounded request body. */
export async function readJson(request: Request): Promise<unknown> {
	if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
		throw new Refused('expected application/json', 415, 'json_required');
	}
	const declared = Number(request.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > MAX_SCHEME_BYTES) {
		throw new Refused(`a scheme document is at most ${MAX_SCHEME_BYTES} bytes`, 413, 'scheme_too_large');
	}
	if (!request.body) throw new Refused('it is not valid JSON', 400, 'invalid_json');
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_SCHEME_BYTES) {
			await reader.cancel().catch(() => undefined);
			throw new Refused(`a scheme document is at most ${MAX_SCHEME_BYTES} bytes`, 413, 'scheme_too_large');
		}
		chunks.push(value);
	}
	try {
		return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, total)));
	} catch {
		throw new Refused('it is not valid JSON', 400, 'invalid_json');
	}
}

export function schemeFailure(err: unknown): never {
	if (err instanceof Refused) error(err.status, err.message);
	error(500, 'the scheme store could not be read or written');
}
