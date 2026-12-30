import { wakeAnalysisJob } from '#lib/server/analysis/job.ts';
import { AnalysisAccountRefused, analysisAccountStatus, removeAnalysisAccount, saveAnalysisAccount } from '#lib/server/analysis/account.ts';
import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { MAX_BACKUP_HOURS, MAX_BACKUP_KEEP, config, fromEnvironment, parseOrigins, saveSetup } from '#lib/server/config.ts';
import { backupValues, decidedByEnvironment, MAX_COVER_CACHE_MB, serverValues } from '#lib/server/setup.ts';
import { wakeBackupSchedule } from '#lib/server/backup-schedule.ts';
import { addressesWithoutSecure } from '#lib/server/origin.ts';
import { destroyAllSessions, endSessions, listSessions } from '#lib/server/auth.ts';
import { getSettings, saveSettings } from '#lib/server/settings.ts';
import { cacheStats, clearCache } from '#lib/server/covercache.ts';
import { filledBy, fillStatus } from '#lib/server/coverfill.ts';
import {
	linkDiscord,
	linkedIntegrations,
	linkListenBrainz,
	offeredIntegrations,
	unlinkIntegration,
	type LinkFailure
} from '#lib/server/integrations.ts';
import { backendFor, UpstreamError, type ScrobblerService } from '#lib/server/backends/index.ts';
import { linkStateDigest } from '#lib/server/crypto.ts';
import { log, reason } from '#lib/server/log.ts';
import { describeShares, revokeAllShares, revokeShare } from '#lib/server/shares.ts';
import { clearHistory, importPlays, recentPlays } from '#lib/server/history.ts';
import { getProfile } from '#lib/server/listening.ts';
import { pluginHeard, pluginOffered, requestImport } from '#lib/server/plugin.ts';
import { reportStatus } from '#lib/server/libraryreport.ts';
import { createMcpToken, listMcpTokens, MAX_MCP_TOKEN_NAME, MAX_MCP_TOKENS, revokeMcpToken } from '#lib/server/mcp.ts';
import { FEATURE_IDS, FEATURES, featureStates } from '#lib/server/features.ts';
import { makeNowPlayingLink, nowPlayingLinkMadeAt, withdrawNowPlayingLink } from '#lib/server/nowplaying.ts';
import { MAX_SCHEME_BYTES, customSchemes } from '#lib/server/schemes.ts';

/**
 * How long the import action waits for the Navidrome plugin to send the whole
 * scrobble history before it answers that the import is still arriving. The
 * plugin starts within 15 seconds and sends 1000 plays a request.
 */
const IMPORT_WAIT_MS = 45_000;

/**
 * A ListenBrainz user token as issued: a UUID, 36 characters. Up to 128 of the
 * same alphabet are allowed in case the format grows. It is passed to the
 * music server as a JSON string and nowhere else.
 */
const LISTENBRAINZ_TOKEN = /^[A-Za-z0-9-]{1,128}$/;
const SERVICES: ScrobblerService[] = ['lastfm', 'listenbrainz'];

/**
 * The failure an action returns for an upstream error. A rejected credential
 * ends every session for the account, as `library()` does for page loads.
 */
async function scrobblerFailure(locals: App.Locals, err: unknown, step: string) {
	if (err instanceof UpstreamError && err.kind === 'auth' && locals.session) {
		await destroyAllSessions(locals.session.account.id);
		return fail(401, { scrobblerError: 'Your music server credentials are no longer valid. Sign in again.' });
	}
	log.warn('scrobbler-failed', { step, detail: reason(err) });
	if (err instanceof UpstreamError && err.status === 429) {
		return fail(429, { scrobblerError: 'The music server is limiting sign-ins. Try again in a minute.' });
	}
	return fail(502, { scrobblerError: 'The music server did not complete that. Try again.' });
}

export const load: PageServerLoad = async ({ locals, url }) => {
	const session = locals.session!;
	const cfg = config();

	/*
	 * Streamed: it is two calls to Navidrome's own API, with a sign-in there
	 * first when no session token is held, and nothing else on the page depends
	 * on it. Null where the server cannot link either service, or the status
	 * could not be read.
	 */
	const scrobblers = backendFor(session.account.backend).scrobblers;
	const scrobblerLinks = scrobblers
		? scrobblers.status(session.credential).catch((err) => {
				log.warn('scrobbler-failed', { step: 'status', detail: reason(err) });
				return null;
			})
		: Promise.resolve(null);

	// Independent reads, started together. Awaited in turn, the page waited for
	// the sum of a directory scan, two upstream calls and two database reads.
	const offered = offeredIntegrations();
	const [coverCache, coverFillKeeper, isAdmin, settings, sessions, shares, history, linked, upstream, profile, mcpTokens] = await Promise.all([
		cacheStats(),
		filledBy(session.account.backend),
		/*
		 * Read here, not stored at sign-in: only this page shows it, and an
		 * account promoted on the music server since does not have to sign in
		 * again. Null where the server does not answer, which changes nothing
		 * the page allows.
		 */
		backendFor(session.account.backend).isAdmin(session.credential),
		// Read again, not taken from `locals`: after the save action this load
		// runs in the same request, and `locals` holds the settings from before.
		getSettings(session.account.id),
		listSessions(session),
		describeShares(session),
		recentPlays(session.account.id, 0, 0),
		linkedIntegrations(session.account.id),
		// Waited for only where it decides what the page offers, below.
		offered.listenbrainz && scrobblers ? scrobblerLinks : null,
		// What the account shows the others here, where that is offered; see `listening.ts`.
		cfg.listeners && cfg.remoteControl ? getProfile(session.account.id) : null,
		listMcpTokens(session.account.id)
	]);

	/*
	 * ListenBrainz is one setting for an account. Where the music server links
	 * it itself (Navidrome, under Scrobbling) this server's own is not offered:
	 * the page showed two token fields for one service, and both linked would
	 * send each play twice. An account that linked it here before keeps the
	 * row, to unlink it.
	 */
	const viaMusicServer = upstream?.listenbrainz.available === true;

	return {
		coverCache,
		coverFill: fillStatus(session.account.id),
		// The library report, for an administrator; see `libraryreport.ts`.
		libraryReport: isAdmin === true ? reportStatus(session.account.id) : null,
		// Whether the fill is repeated daily, by this administrator or another.
		coverFillDaily: coverFillKeeper !== null,
		isAdmin,
		// Raw colour data goes to the editor only for an administrator. Other
		// accounts receive the layout's id, name, base, polarity and ground alone.
		schemeEditor:
			isAdmin === true
				? {
						maxBytes: MAX_SCHEME_BYTES,
						schemes: customSchemes()
							.filter((scheme) => scheme.base === 'terminal')
							.map(({ id, name, base, polarity, ground, document }) => ({ id, name, base, polarity, ground, document }))
					}
				: null,
		settings,
		account: session.account,
		serverLabel:
			cfg.upstreams.find((upstream) => upstream.kind === session.account.backend)?.label ?? '',
		sessionExpiresAt: session.expiresAt,
		sessionMaxHours: cfg.sessionMaxHours,
		sessions,
		shares,
		scrobblerLinks,
		// Whether the music server links scrobblers: the Connections tab is offered for it before the links load.
		scrobbling: scrobblers !== null,
		// Which of a Discord channel and ListenBrainz this account is offered, and
		// the name of what it has linked. Never the webhook or the token.
		integrations: {
			offered: { ...offered, listenbrainz: offered.listenbrainz && (!viaMusicServer || linked.listenbrainz !== null) },
			linked,
			viaMusicServer
		},
		historyCount: history.total,
		// Whether the server allows the "New releases" shelf; see `newreleases.ts`.
		newReleasesOffered: config().musicbrainzUrl !== null,
		/*
		 * Where the Navidrome plugin's endpoint is on for this account: whether
		 * the plugin has been heard from in the last minute. Null where it is
		 * off, and the page says nothing of it.
		 */
		plugin: pluginOffered(session.account.backend) ? { heard: pluginHeard() } : null,
		/*
		 * What an administrator of the music server can change about this
		 * deployment without its environment: the addresses it is opened at, the
		 * size of the cover cache and the scheduled backup interval and count.
		 * Null to any other account. `fromEnvironment` says which the environment
		 * gives, and the form then shows without offering to change.
		 */
		server:
			isAdmin === true
				? {
						origins: cfg.origins,
						// The saved addresses a sign-in cookie goes out on without Secure.
						withoutSecure: addressesWithoutSecure(cfg.origins, cfg.cookieSecure),
						coverCacheMb: Math.round(cfg.coverCacheBytes / (1024 * 1024)),
						maxCoverCacheMb: MAX_COVER_CACHE_MB,
						backupHours: cfg.backupHours,
						backupKeep: cfg.backupKeep,
						maxBackupHours: MAX_BACKUP_HOURS,
						maxBackupKeep: MAX_BACKUP_KEEP,
						fromEnvironment: {
							...decidedByEnvironment(),
							backupHours: fromEnvironment('HEDDOHON_BACKUP_HOURS'),
							backupKeep: fromEnvironment('HEDDOHON_BACKUP_KEEP')
						}
					}
				: null,
		// As the `listeners` event carries it, which replaces it once the stream is open.
		profile: profile && { id: profile.handle, name: profile.name, shown: profile.shown, avatar: profile.avatarAt },
		// The now-playing link for OBS and Home Assistant, where the remote control's reports exist; see nowplaying.ts.
		nowPlaying: cfg.remoteControl ? { madeAt: await nowPlayingLinkMadeAt(session.account.id) } : null,
		/*
		 * The AI tab: the account's tokens for an AI assistant and the address
		 * its client is given, where the endpoint is on, and for an
		 * administrator of the music server the switch that turns it on.
		 * Kept while it is off if the account still has tokens, so they can be
		 * withdrawn before it is turned back on. Null, the tab is not shown.
		 */
		mcp:
			cfg.mcp || mcpTokens.length > 0 || isAdmin === true
				? {
						on: cfg.mcp,
						endpoint: `${url.origin}/api/mcp`,
						tokens: mcpTokens,
						max: MAX_MCP_TOKENS,
						maxName: MAX_MCP_TOKEN_NAME,
						// Whether this account may switch it, and whether the environment decides it instead.
						admin: isAdmin === true ? { fromEnvironment: decidedByEnvironment().mcp } : null
					}
				: null,
		/*
		 * The music server's libraries, for the choice of which to browse (issue
		 * #365). Streamed: one upstream call nothing else on the page waits for.
		 * Null where the server keeps no libraries apart (Jellyfin) or did not say.
		 */
		libraries: (() => {
			const backend = backendFor(session.account.backend);
			return backend.getLibraries
				? backend.getLibraries(session.credential).catch((err) => {
						log.warn('libraries-failed', { detail: reason(err) });
						return null;
					})
				: Promise.resolve(null);
		})(),
		// The Server tab's Features: each optional feature's switch, for an administrator of the music server.
		features: isAdmin === true ? featureStates() : null,
		// Settings, Server, Sound analysis, for an administrator: the switch, and the account it reads as.
		// What the job is doing is asked of `/api/analysis` while the section is open.
		analysis:
			isAdmin === true
				? {
						on: cfg.analysis,
						fromEnvironment: fromEnvironment('HEDDOHON_ANALYSIS'),
						account: cfg.analysis ? await analysisAccountStatus(session.account.backend) : null
					}
				: null,
		// Settings, Security: the switch that requires a second factor of every account, for an administrator.
		twoFactorAdmin:
			isAdmin === true ? { required: cfg.requireTwoFactor, fromEnvironment: decidedByEnvironment().requireTwoFactor } : null
	};
};

export const actions: Actions = {
	/**
	 * Makes a token for an AI assistant's client; see `mcp.ts`. The token is
	 * in this answer alone and is not kept.
	 */
	makeMcpToken: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if (!config().mcp) return fail(404, { mcpError: 'AI assistants are not turned on for this server.' });
		const form = await request.formData();
		const name = String(form.get('name') ?? '');
		if (name.length > 300) return fail(400, { mcpError: `A name is at most ${MAX_MCP_TOKEN_NAME} characters.` });
		const made = await createMcpToken(session.account.id, name, form.get('writes') === 'on');
		if (made === 'full') {
			return fail(409, { mcpError: `An account holds at most ${MAX_MCP_TOKENS} tokens. Withdraw one to make another.` });
		}
		return { mcpToken: { token: made.token, id: made.summary.id, name: made.summary.name } };
	},

	/**
	 * Turns the MCP endpoint on or off for the deployment, for an
	 * administrator of the music server, as `saveServer` changes the address.
	 * Saved in `setup.json` and taken with the next request. Off, the tokens
	 * stay, each listed to its account, and open nothing until it is on again.
	 */
	saveMcp: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if ((await backendFor(session.account.backend).isAdmin(session.credential)) !== true) {
			return fail(403, { mcpSwitchError: 'Only an administrator of the music server can change this.' });
		}
		if (decidedByEnvironment().mcp) return fail(409, { mcpSwitchError: 'HEDDOHON_MCP in the environment decides this.' });
		const on = (await request.formData()).get('mcp') === 'on';
		// Off is the default, so it is saved as no value.
		saveSetup({ HEDDOHON_MCP: on ? 'true' : '' });
		log.warn('mcp-switched', { by: session.account.username, on });
		return { mcpSaved: true };
	},

	/**
	 * Makes the account's now-playing link, replacing the one it had; see
	 * `nowplaying.ts`. The token is in this answer alone: only its digest is
	 * kept.
	 */
	makeNowPlaying: async ({ locals }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if (!config().remoteControl) return fail(404, { nowPlayingError: 'This server has the remote control turned off.' });
		return { nowPlayingToken: await makeNowPlayingLink(session.account.id) };
	},

	/** Withdraws the account's now-playing link. */
	withdrawNowPlaying: async ({ locals }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		await withdrawNowPlayingLink(session.account.id);
		return { nowPlayingWithdrawn: true };
	},

	/**
	 * Turns the optional features on and off for the deployment, for an
	 * administrator of the music server; see `features.ts`. Each is saved in
	 * `setup.json` and taken with the next request. One the environment sets
	 * is left as it is. Saving also marks every feature as seen for this
	 * account, so the home page's notice of them goes.
	 */
	saveFeatures: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if ((await backendFor(session.account.backend).isAdmin(session.credential)) !== true) {
			return fail(403, { featuresError: 'Only an administrator of the music server can change these.' });
		}
		const form = await request.formData();
		const values: Partial<Record<(typeof FEATURES)[number]['variable'], string>> = {};
		const on: string[] = [];
		for (const feature of FEATURES) {
			if (fromEnvironment(feature.variable)) continue;
			const wanted = form.get(feature.id) === 'on';
			// The default is saved as no value, so a later default applies to it.
			values[feature.variable] = wanted === (feature.defaultOn ?? false) ? '' : String(wanted);
			if (wanted) on.push(feature.id);
		}
		saveSetup(values);
		wakeAnalysisJob();
		await saveSettings(session.account.id, { featuresSeen: [...FEATURE_IDS] });
		log.warn('features-switched', { by: session.account.username, on: on.join(',') || 'none' });
		return { featuresSaved: true };
	},

	/**
	 * Names the account sound analysis reads the library as, for an
	 * administrator, while the feature is on. The music server is asked to
	 * sign it in and what it may do, and an administrator account, or one
	 * with a Heddohon account of its own, is refused; see `analysis/account.ts`.
	 */
	saveAnalysisAccount: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if ((await backendFor(session.account.backend).isAdmin(session.credential)) !== true) {
			return fail(403, { analysisError: 'Only an administrator of the music server can change this.' });
		}
		const form = await request.formData();
		const username = String(form.get('username') ?? '').slice(0, 200);
		const password = String(form.get('password') ?? '').slice(0, 1000);
		try {
			await saveAnalysisAccount(session.account.backend, username, password, session.account.username);
			wakeAnalysisJob();
		} catch (err) {
			if (err instanceof AnalysisAccountRefused) return fail(400, { analysisError: err.message, analysisUsername: username });
			throw err;
		}
		return { analysisSaved: true };
	},

	/** Forgets the analysis account, for an administrator. The music server keeps it. */
	removeAnalysisAccount: async ({ locals }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if ((await backendFor(session.account.backend).isAdmin(session.credential)) !== true) {
			return fail(403, { analysisError: 'Only an administrator of the music server can change this.' });
		}
		await removeAnalysisAccount(session.account.backend, session.account.username);
		wakeAnalysisJob();
		return { analysisRemoved: true };
	},

	/** Withdraws one of the account's tokens, by the id the list shows. */
	withdrawMcpToken: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const id = (await request.formData()).get('id');
		if (typeof id !== 'string' || id.length > 64 || !(await revokeMcpToken(session.account.id, id))) {
			return fail(404, { mcpError: 'That token was already withdrawn.' });
		}
		return { mcpWithdrawn: true };
	},

	/**
	 * Saves the addresses the deployment is opened at and the size of the
	 * cover cache, for an administrator of the music server. Both take effect
	 * with the next request, without a restart.
	 *
	 * The list has to go on accepting the address this was sent from. Saved
	 * without it, every write from that address would be refused as
	 * cross-origin, the one that puts it back among them.
	 */
	saveServer: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if ((await backendFor(session.account.backend).isAdmin(session.credential)) !== true) {
			return fail(403, { serverError: 'Only an administrator of the music server can change these.' });
		}
		const form = await request.formData();
		const text = (name: string) => {
			const value = form.get(name);
			return typeof value === 'string' ? value : undefined;
		};
		const checked = serverValues({ origin: text('origins'), coverCacheMb: text('coverCacheMb') });
		if ('field' in checked) return fail(400, { serverError: checked.message });

		if (checked.values.ORIGIN !== undefined) {
			const next = parseOrigins(checked.values.ORIGIN);
			const here = request.headers.get('origin');
			// With no address saved for a host, the server takes it to be https there.
			const assumed = `https://${request.headers.get('host') ?? ''}`;
			const sameHostSaved = next.some((origin) => here !== null && new URL(origin).host === new URL(here).host);
			if (here && !next.includes(here) && (here !== assumed || sameHostSaved)) {
				return fail(400, {
					serverError: `The address you are on now, ${here}, has to stay in the list. Saved without it, every change made from here would be refused, this one included.`
				});
			}
		}

		saveSetup(checked.values);
		try {
			config();
		} catch (err) {
			log.error('server-settings-invalid', { detail: reason(err) });
			return fail(500, { serverError: 'Saved, but the configuration is not valid. See the server log.' });
		}
		log.warn('server-settings-saved', { by: session.account.username, changed: Object.keys(checked.values).join(',') || 'nothing' });
		return { serverSaved: true };
	},

	/**
	 * Saves the scheduled database backup interval and count, for an
	 * administrator of the music server. `saveSetup` keeps them in `setup.json`
	 * and the scheduler is woken so the change takes effect without a restart.
	 */
	saveBackup: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		if ((await backendFor(session.account.backend).isAdmin(session.credential)) !== true) {
			return fail(403, { backupError: 'Only an administrator of the music server can change these.' });
		}
		const form = await request.formData();
		const text = (name: string) => {
			const value = form.get(name);
			return typeof value === 'string' ? value : undefined;
		};
		const checked = backupValues({ backupHours: text('backupHours'), backupKeep: text('backupKeep') });
		if ('field' in checked) return fail(400, { backupError: checked.message });
		saveSetup(checked.values);
		let saved;
		try {
			saved = config();
		} catch (err) {
			log.error('backup-settings-invalid', { detail: reason(err) });
			return fail(500, { backupError: 'Saved, but the configuration is not valid. See the server log.' });
		}
		wakeBackupSchedule();
		log.warn('backup-settings-saved', {
			by: session.account.username,
			hours: saved.backupHours,
			keep: saved.backupKeep,
			changed: Object.keys(checked.values).join(',') || 'nothing'
		});
		return { backupSaved: true };
	},

	save: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });

		const form = await request.formData();
		const bool = (name: string) => form.get(name) === 'on';

		const settings = await saveSettings(session.account.id, {
			theme: form.get('theme'),
			// These four are on the form only in Terminal, and aurora and
			// backdrop only outside it. One left off the form keeps its stored value.
			scheme: form.get('scheme'),
			accent: form.get('accent'),
			dots: form.get('dots'),
			playerArt: form.get('playerArt'),
			transition: form.get('transition'),
			crossfadeSeconds: Number(form.get('crossfadeSeconds')),
			crossfadeWithinAlbum: bool('crossfadeWithinAlbum'),
			gridSize: form.get('gridSize'),
			uiScale: form.get('uiScale'),
			font: form.get('font'),
			defaultAlbumSort: form.get('defaultAlbumSort'),
			normalizeVolume: bool('normalizeVolume'),
			aurora: form.get('aurora'),
			backdrop: form.get('backdrop'),
			reportPlayback: bool('reportPlayback'),
			showQualityBadge: bool('showQualityBadge'),
			preloadNext: bool('preloadNext'),
			transcode: bool('transcode'),
			transcodeCodec: form.get('transcodeCodec'),
			transcodeBitrateKbps: Number(form.get('transcodeBitrateKbps'))
		});

		return { saved: true, settings };
	},

	/**
	 * Signs out one of the account's other sessions, by the handle the list
	 * shows. This browser signs out through `/logout`, which also clears its
	 * cookie.
	 */
	endSession: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const handle = (await request.formData()).get('handle');
		if (typeof handle !== 'string' || !/^[0-9a-f]{16}$/.test(handle) || handle === session.handle) {
			return fail(400, { sessionError: 'That session cannot be signed out from here.' });
		}
		if ((await endSessions(session, [handle])) === 0) {
			return fail(404, { sessionError: 'That session had already ended.' });
		}
		return { endedSessions: 1 };
	},

	/** Signs out every session of the account but this one. */
	endOtherSessions: async ({ locals }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		return { endedSessions: await endSessions(session, 'others') };
	},

	/** Withdraws one of this account's own links. See `revokeShare`. */
	revokeShare: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const id = (await request.formData()).get('id');
		if (typeof id !== 'string' || id.length > 64 || !await revokeShare(session.account.id, id)) {
			return fail(404, { shareError: 'That link was already gone.' });
		}
		return { revoked: true };
	},

	/**
	 * Withdraws every link the account holds. Signing out does not do this: a
	 * link plays through the stored credential, not through a session.
	 */
	revokeAllShares: async ({ locals }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		return { revoked: true, revokedAll: await revokeAllShares(session.account.id) };
	},

	/**
	 * Hands a ListenBrainz token to the music server, which checks it against
	 * ListenBrainz and stores it. Heddohon keeps nothing.
	 */
	linkListenBrainz: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const scrobblers = backendFor(session.account.backend).scrobblers;
		if (!scrobblers) return fail(404, { scrobblerError: 'This music server cannot link ListenBrainz.' });
		const token = String((await request.formData()).get('token') ?? '').trim();
		if (!LISTENBRAINZ_TOKEN.test(token)) {
			return fail(400, { scrobblerError: 'That is not a ListenBrainz token. Copy it from your ListenBrainz settings.' });
		}
		// The other way round from `linkIntegration`: this server already sends them.
		if ((await linkedIntegrations(session.account.id)).listenbrainz) {
			return fail(409, {
				scrobblerError:
					'ListenBrainz is already linked under “Your plays, elsewhere”. Unlink it there first: with both, each play would be sent twice.'
			});
		}
		try {
			if (!(await scrobblers.linkListenBrainz(session.credential, token))) {
				return fail(400, { scrobblerError: 'ListenBrainz did not accept that token.' });
			}
		} catch (err) {
			return scrobblerFailure(locals, err, 'listenbrainz-link');
		}
		log.info('scrobbler-linked', { service: 'listenbrainz' });
		return { scrobblerLinked: 'listenbrainz' as const };
	},

	unlinkScrobbler: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const scrobblers = backendFor(session.account.backend).scrobblers;
		const service = (await request.formData()).get('service') as ScrobblerService;
		if (!scrobblers || !SERVICES.includes(service)) return fail(400, { scrobblerError: 'Unknown service.' });
		try {
			await scrobblers.unlink(session.credential, service);
		} catch (err) {
			return scrobblerFailure(locals, err, `${service}-unlink`);
		}
		log.info('scrobbler-unlinked', { service });
		return { scrobblerUnlinked: service };
	},

	/**
	 * Returns the last.fm approval page to send the browser to. That page sends
	 * the browser back to `/settings/lastfm` with a token, which that route
	 * hands to the music server.
	 *
	 * Returned for the page to navigate to, not as a redirect: a 303 from a
	 * form post to another origin is refused by `form-action 'self'`, and
	 * `goto` in the enhanced form refuses external URLs.
	 *
	 * `state` ties the return to this account: a callback that arrives with
	 * another session, or with a link token this account was not given, is
	 * refused there before anything reaches the music server.
	 */
	startLastfm: async ({ locals, url }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const scrobblers = backendFor(session.account.backend).scrobblers;
		if (!scrobblers) return fail(404, { scrobblerError: 'This music server cannot link Last.fm.' });
		let start;
		try {
			start = await scrobblers.startLastfm(session.credential);
		} catch (err) {
			return scrobblerFailure(locals, err, 'lastfm-start');
		}
		if (!start) return fail(404, { scrobblerError: 'Last.fm is turned off on this music server.' });

		const callback = new URL('/settings/lastfm', url.origin);
		callback.searchParams.set('uid', start.linkToken);
		callback.searchParams.set('state', linkStateDigest(`${session.account.id}\u0000${start.linkToken}`));
		const approval = new URL('https://www.last.fm/api/auth/');
		approval.searchParams.set('api_key', start.apiKey);
		approval.searchParams.set('cb', callback.toString());
		return { lastfmUrl: approval.toString() };
	},

	/**
	 * Links a Discord channel (a webhook address) or ListenBrainz (a user
	 * token) for the account's plays; see `integrations.ts`. The value is
	 * checked with the service, sealed, and not sent back.
	 */
	linkIntegration: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const form = await request.formData();
		const kind = form.get('kind');
		const value = String(form.get('value') ?? '').trim();
		if ((kind !== 'discord' && kind !== 'listenbrainz') || value.length === 0 || value.length > 300) {
			return fail(400, { integrationError: 'That cannot be linked.' });
		}
		// Where Navidrome links ListenBrainz itself, that is the one place for
		// it; see `load`.
		const scrobblers = backendFor(session.account.backend).scrobblers;
		if (kind === 'listenbrainz' && scrobblers) {
			const upstream = await scrobblers.status(session.credential).catch(() => null);
			if (upstream?.listenbrainz.available) {
				return fail(409, {
					integrationError: 'ListenBrainz is linked under Scrobbling on this server, where the music server sends each play.'
				});
			}
		}
		const result =
			kind === 'discord'
				? await linkDiscord(session.account.id, value)
				: await linkListenBrainz(session.account.id, value);
		if (typeof result !== 'string') return { integrationLinked: kind };
		const service = kind === 'discord' ? 'Discord' : 'ListenBrainz';
		const messages: Record<LinkFailure, [number, string]> = {
			off: [404, `${service} is not turned on for this server.`],
			malformed: [
				400,
				kind === 'discord'
					? 'That is not a Discord webhook address. Copy it from the channel under Integrations, Webhooks.'
					: 'That is not a ListenBrainz token. Copy it from your ListenBrainz settings.'
			],
			refused: [400, kind === 'discord' ? 'Discord has no webhook at that address.' : 'ListenBrainz did not accept that token.'],
			unreachable: [502, `${service} did not answer. Try again.`],
			throttled: [429, 'That is several attempts in a row. Try again in a few minutes.']
		};
		const [status, integrationError] = messages[result];
		return fail(status, { integrationError });
	},

	unlinkIntegration: async ({ locals, request }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const kind = (await request.formData()).get('kind');
		if (kind !== 'discord' && kind !== 'listenbrainz') return fail(400, { integrationError: 'Unknown service.' });
		await unlinkIntegration(session.account.id, kind);
		return { integrationUnlinked: kind };
	},

	/**
	 * Empties the cover cache. Not per account: the cache holds the music
	 * server's artwork, the same bytes for everyone signed in to it. Any
	 * account can clear it, and each cover is then fetched upstream once more.
	 */
	clearCovers: async ({ locals }) => {
		if (!locals.session) return fail(401, { error: 'Not signed in' });
		await clearCache();
		return { cleared: true, coverCache: await cacheStats() };
	},

	clearHistory: async ({ locals }) => {
		if (!locals.session) return fail(401, { error: 'Not signed in' });
		await clearHistory(locals.session.account.id);
		return { historyCleared: true };
	},

	/**
	 * Brings the music server's last play of each song into the history, once.
	 * See `importPlays` for what is skipped. On Navidrome the read walks the
	 * whole library, 500 songs a request.
	 */
	importHistory: async ({ locals }) => {
		const session = locals.session;
		if (!session) return fail(401, { error: 'Not signed in' });
		const backend = backendFor(session.account.backend);
		const { historyDays } = await getSettings(session.account.id);
		const read = () => backend.getPlayedSongs(session.credential);
		let result;
		try {
			/*
			 * With the Navidrome plugin running, every play Navidrome kept and
			 * not only the last of each song. The plugin is asked at its next
			 * poll, up to 15 seconds away, and this waits for the last page.
			 */
			if (pluginOffered(session.account.backend) && pluginHeard()) {
				const asked = await requestImport(session.account, read, historyDays);
				if (asked === 'busy') {
					return fail(503, { historyImportError: 'Other accounts are importing. Try again in a few minutes.' });
				}
				if (asked === null) return fail(409, { historyImportError: 'An import is already running for this account.' });
				const outcome = await Promise.race([
					asked,
					new Promise<null>((resolve) => setTimeout(() => resolve(null), IMPORT_WAIT_MS).unref())
				]);
				// Still arriving: it goes on without this request.
				if (outcome === null) return { historyImportPending: true };
				if (outcome === 'failed') {
					return fail(502, {
						historyImportError:
							'Navidrome did not send the history. Its Heddohon plugin has to be allowed your user, under Plugins in Navidrome.'
					});
				}
				return { historyImported: outcome, historyImportFull: true };
			}
			result = await importPlays(session.account.id, read, historyDays);
		} catch (err) {
			if (err instanceof UpstreamError && err.kind === 'auth') {
				await destroyAllSessions(session.account.id);
				return fail(401, { historyImportError: 'Your music server credentials are no longer valid. Sign in again.' });
			}
			log.warn('history-import-failed', { detail: reason(err) });
			return fail(502, { historyImportError: 'The music server did not answer. Try again.' });
		}
		if (!result) return fail(409, { historyImportError: 'An import is already running for this account.' });
		log.info('history-imported', { found: result.found, imported: result.imported });
		return { historyImported: result };
	}
};
