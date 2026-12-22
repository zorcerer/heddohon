import type { LayoutServerLoad } from './$types';
import { backendFor } from '#lib/server/backends/index.ts';
import { SetupRequired, config } from '#lib/server/config.ts';
import { radioEnabled } from '#lib/server/radio.ts';
import { defaultSettings, shippedSettings } from '#lib/server/settings.ts';
import { customSchemes } from '#lib/server/schemes.ts';
import { APP_VERSION } from '#lib/server/version.ts';

export const load: LayoutServerLoad = async ({ locals, url }) => {
	let cfg;
	try {
		cfg = config();
	} catch (err) {
		if (!(err instanceof SetupRequired)) throw err;
		// The setup page, the one page a deployment that is not set up serves:
		// drawn bare, as the sign-in page is, with everything off.
		return {
			appName: 'Heddohon',
			appVersion: APP_VERSION,
			sharing: false,
			downloads: false,
			volumeLimit: 1,
			remoteControl: false,
			together: false,
			listeners: false,
			autoeq: false,
			folders: false,
			radio: false,
			profiles: false,
			ratings: false,
			analysis: false,
			karaoke: false,
			account: null,
			serverLabel: '',
			settings: shippedSettings(),
			customSchemes: [],
			sessionExpiresAt: null,
			isLoginPage: true,
			isSharePage: false,
			isScreenPage: false
		};
	}
	const session = locals.session;
	const settings = locals.settings ?? defaultSettings();
	const files = customSchemes();

	return {
		appName: cfg.appName,
		appVersion: APP_VERSION,
		// The routes enforce it. This keeps the buttons from offering what the
		// server will refuse.
		sharing: cfg.sharing,
		downloads: cfg.downloads,
		// Scales every player's volume; see `HEDDOHON_VOLUME_LIMIT`.
		volumeLimit: cfg.volumeLimit,
		remoteControl: cfg.remoteControl,
		// Listening together needs both; see `together.ts`.
		together: cfg.sharing && cfg.remoteControl,
		// What the others are playing arrives on the remote control stream; see `listening.ts`.
		listeners: cfg.listeners && cfg.remoteControl,
		// Whether headphone corrections can be searched for; see `autoeq.ts`.
		autoeq: cfg.autoeqUrl !== null,
		// Whether the library can be browsed by folder; see `HEDDOHON_FOLDERS`.
		folders: cfg.folders,
		// Whether the music server keeps internet radio stations (Navidrome does) and they are offered.
		radio: radioEnabled(session),
		// Whether profile pages and People are on; see `profilepage.ts`.
		profiles: cfg.profiles,
		// Whether the music server keeps star ratings (Navidrome does, Jellyfin
		// does not). The stars are drawn only where a press can be saved.
		ratings: Boolean(session && backendFor(session.account.backend).setRating),
		// Whether Track details asks for a song's tempo, key and loudness; see `/api/sound/[id]`.
		analysis: cfg.analysis,
		// Whether a song can be played as karaoke; see `karaoke/karaoke.ts`.
		karaoke: cfg.karaoke,
		account: session?.account ?? null,
		// The upstream URL is never included — the browser only learns the label.
		serverLabel:
			cfg.upstreams.find((upstream) => upstream.kind === session?.account.backend)?.label ?? '',
		settings,
		// Colour schemes from files, each offered under the theme it colours.
		customSchemes: files.map(({ id, name, base, polarity, ground }) => ({ id, name, base, polarity, ground })),
		sessionExpiresAt: session?.expiresAt ?? null,
		isLoginPage: url.pathname === '/login',
		// A shared link, a listen-together link, a now-playing link and a public
		// profile link each open on a page of their own, without the rail and the
		// player column, signed in or not.
		isSharePage:
			url.pathname.startsWith('/share/') ||
			url.pathname.startsWith('/together/') ||
			url.pathname.startsWith('/now/') ||
			url.pathname.startsWith('/p/'),
		// The living-room screen and a recap's story are drawn without the rail
		// and the player panel, signed in and with the player running, and take
		// the keys themselves.
		isScreenPage: url.pathname === '/screen' || url.pathname === '/stats/recap/story'
	};
};
