import { isAnalysisAccount } from '#lib/server/analysis/account.ts';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { config } from '#lib/server/config.ts';
import {
	accountOfSignIn,
	checkSignIn,
	createSession,
	knownDevice,
	rememberDevice,
	storeAccount,
	type UpstreamSignIn
} from '#lib/server/auth.ts';

const MAX_USERNAME = 256;
const MAX_PASSWORD = 1024;
import { backendFor, isBackendKind, UpstreamError } from '#lib/server/backends/index.ts';
import { safeNext } from '#lib/server/next.ts';
import {
	clearLoginFailures,
	loginKeys,
	pruneLoginAttempts,
	refundLoginAttempt,
	reserveLoginAttempt,
	visitorAddress
} from '#lib/server/ratelimit.ts';
import { log, reason } from '#lib/server/log.ts';
import { beginStep, currentStep, dropStep, finishStepWithCode, passkeysOffered, stepMethods } from '#lib/server/twofactor.ts';

/**
 * The answer to a refused password. The account sound analysis reads gets the
 * same words, so the form does not tell anyone which account it is. On
 * Subsonic, an account created by Navidrome's OIDC login plugin has a
 * generated password, so the sentence says where to set one (issue #485).
 */
function refusedPassword(backend: string): string {
	const base = 'That username and password were not accepted by the music server.';
	return backend === 'subsonic'
		? `${base} If this Navidrome account signs in through an SSO login, set a password on the account's page in Navidrome first.`
		: base;
}

export const load: PageServerLoad = async (event) => {
	const cfg = config();
	// A sign-in waiting for its second factor in this browser: the page asks
	// for it, after a reload too.
	const step = await currentStep(event);
	return {
		appName: cfg.appName,
		hint: cfg.registrationHint,
		// Only the label and kind reach the browser. The upstream URL is never
		// serialised into the page.
		servers: await Promise.all(
			cfg.upstreams.map(async (upstream) => ({
				kind: upstream.kind,
				label: upstream.label,
				// Off by default on Jellyfin, so offered only where the server says it
				// is on. The answer is cached in the adapter.
				quickConnect: (await backendFor(upstream.kind).quickConnect?.enabled()) ?? false
			}))
		),
		step: step ? { ...(await stepMethods(event, step)), username: step.held.upstream.credential.username } : null,
		// Whether this address can sign in with a passkey at all; see `passkeysOffered`.
		passkeys: passkeysOffered(event.url),
		// The identity provider's name for its button, or null where there is none.
		oidc: cfg.oidc?.label ?? null,
		oidcProblem: oidcProblem(event.url.searchParams.get('oidc'), cfg.oidc?.label ?? null)
	};
};

/**
 * What a return from the identity provider that did not sign in says, by the
 * `oidc` the callback sends back here (`routes/login/oidc/callback`). Fixed
 * words: the parameter is in the address, which anyone can write.
 */
function oidcProblem(result: string | null, provider: string | null): string | null {
	if (!result || !provider) return null;
	switch (result) {
		case 'unlinked':
			return `No account here is linked to that ${provider} account. Sign in with your password, then link it under Settings, Security.`;
		case 'stale':
			return 'The music server no longer takes the password stored here. Sign in with your password once.';
		case 'cancelled':
			return `The sign-in was cancelled at ${provider}.`;
		case 'expired':
			return 'That sign-in took too long, or was finished in another browser. Try again.';
		case 'unreachable':
			return `${provider} or the music server could not be reached. Try again shortly.`;
		case 'throttled':
			return `Too many sign-ins through ${provider}. Try again in a few minutes.`;
		default:
			return `${provider} did not complete the sign-in. Try again.`;
	}
}

export const actions: Actions = {
	default: async (event) => {
		const data = await event.request.formData();
		// The second step posts here too, with the code in place of a password.
		// A page with named actions cannot keep a default one, and every client
		// and test posts the password to `/login`.
		if (data.has('code') || data.has('cancel')) return secondStep(event, data);
		const username = String(data.get('username') ?? '').trim();
		const password = String(data.get('password') ?? '');
		const requestedBackend = data.get('backend');
		const next = safeNext(data.get('next'));

		const servers = config().upstreams;
		const backend = isBackendKind(requestedBackend)
			? requestedBackend
			: servers.length === 1
				? servers[0].kind
				: null;

		if (!backend || !servers.some((server) => server.kind === backend)) {
			return fail(400, { username, backend: null, error: 'Choose which music server to sign in to.' });
		}
		if (!username || !password) {
			return fail(400, { username, backend, error: 'Enter your username and password.' });
		}
		/*
		 * Bounded before anything is counted. The username becomes a key in the
		 * throttle table, and unbounded, an anonymous visitor wrote a row the
		 * size of the request body, 400 KB, for every distinct name sent.
		 */
		if (username.length > MAX_USERNAME || password.length > MAX_PASSWORD) {
			return fail(400, {
				username: username.slice(0, MAX_USERNAME),
				backend,
				error: 'That username and password were not accepted by the music server.'
			});
		}

		/*
		 * Counted before the upstream is asked, so a throttled attacker costs the
		 * music server nothing, and so concurrent attempts cannot all pass a
		 * check none has paid for. The keys come from the submitted username,
		 * not a resolved account: the limit is on guesses at accounts that may
		 * not exist. Anything the upstream did not judge is handed back below.
		 */
		const keys = loginKeys(backend, username, visitorAddress(event), await knownDevice(event, backend, username));
		const verdict = await reserveLoginAttempt(keys);
		if (!verdict.allowed) {
			// A throttled address is the sign of somebody guessing, and the line an
			// operator points fail2ban at.
			log.warn('sign-in-throttled', {
				username,
				backend,
				address: event.getClientAddress(),
				retryAfter: verdict.retryAfter
			});
			return fail(429, {
				username,
				backend,
				error: `Too many sign-in attempts. Try again in ${Math.ceil(verdict.retryAfter / 60)} minute${verdict.retryAfter > 60 ? 's' : ''}.`
			});
		}

		/*
		 * The account sound analysis reads the library as never signs in here
		 * (`analysis/account.ts`). Refused before the music server is asked, so
		 * its password is never tried, and with the answer a wrong password gets
		 * and counted as one, so the form does not tell anyone which name it is.
		 * The log does.
		 */
		if (await isAnalysisAccount(backend, username)) {
			await pruneLoginAttempts();
			log.warn('sign-in-refused-analysis-account', { username, backend, address: event.getClientAddress() });
			return fail(401, { username, backend, error: refusedPassword(backend) });
		}

		let upstream: UpstreamSignIn;
		try {
			upstream = await checkSignIn(backend, username, password);
		} catch (err) {
			if (err instanceof UpstreamError) {
				// Only a rejected credential counts. Counting an unreachable music
				// server would let an outage lock every user out.
				if (err.kind === 'auth') await pruneLoginAttempts();
				else await refundLoginAttempt(keys);
				log.warn('sign-in-rejected', {
					username,
					backend,
					address: event.getClientAddress(),
					kind: err.kind,
					detail: err.kind === 'auth' ? undefined : err.message
				});
				// "No such user" and "wrong password" get the same message.
				//
				// Anything else gets a fixed one. `err.message` can carry the Subsonic
				// server's error text, the configured timeout or a fetch failure, and
				// this response goes to a visitor who is not signed in. The detail is
				// in the log line above.
				const message =
					err.kind === 'auth'
						? refusedPassword(backend)
						: 'The music server could not complete the sign-in. Try again shortly.';
				return fail(err.kind === 'auth' ? 401 : 502, { username, backend, error: message });
			}
			// A fault on this side is not a guess either.
			await refundLoginAttempt(keys);
			log.error('sign-in-failed', { username, backend, detail: reason(err) });
			return fail(500, { username, backend, error: 'Sign-in failed unexpectedly.' });
		}

		// The password was right, whatever follows: the throttle on the name is
		// for guesses at it.
		await clearLoginFailures(keys);

		const step = await beginStep(event, backend, await accountOfSignIn(backend, upstream), upstream, 'password');
		if (step) {
			log.info('sign-in-step', { username: upstream.credential.username, backend, address: event.getClientAddress() });
			return { username, backend, step: true };
		}

		const account = await storeAccount(backend, upstream.credential, upstream.remoteUserId);
		await createSession(event, account, event.request.headers.get('user-agent'));
		rememberDevice(event, account);
		log.info('signed-in', { username: account.username, backend, address: event.getClientAddress() });
		redirect(303, next);
	}
};

/**
 * The second step: a code from the account's app, or a recovery code, for
 * the sign-in this browser holds (`beginStep`). `cancel` drops it, and the
 * page asks for the password again.
 */
async function secondStep(event: Parameters<Actions[string]>[0], data: FormData) {
	const next = safeNext(data.get('next'));
	if (data.has('cancel')) {
		await dropStep(event);
		return { cancelled: true };
	}
	const code = String(data.get('code') ?? '');
	if (!code.trim() || code.length > 64) return fail(400, { error: 'Enter the code from your app, or a recovery code.' });

	const outcome = await finishStepWithCode(event, code);
	if (!outcome.ok) return fail(outcome.status, { error: outcome.message });

	const { account } = outcome;
	await createSession(event, account, event.request.headers.get('user-agent'));
	rememberDevice(event, account);
	log.info('signed-in', {
		username: account.username,
		backend: account.backend,
		method: outcome.method,
		factor: outcome.recoveryLeft === null ? 'totp' : 'recovery-code',
		address: event.getClientAddress()
	});
	redirect(303, next);
}
