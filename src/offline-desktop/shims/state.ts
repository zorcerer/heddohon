/**
 * The page state the shared layout reads, without SvelteKit's server. The
 * offline bundle sets the account from the desktop bridge before mounting.
 */
const settings = {
	theme: 'dark',
	scheme: 'heddohon',
	accent: 'artwork',
	dots: 'faint',
	playerArt: 'dither',
	volume: 0.85,
	transition: 'gapless',
	crossfadeSeconds: 4,
	crossfadeWithinAlbum: false,
	normalizeVolume: false,
	reportPlayback: false,
	historyDays: 0,
	historyOtherApps: false,
	newReleases: false,
	homeShelves: [],
	homeHidden: [],
	featuresSeen: [],
	libraries: [],
	listeningOtherApps: false,
	aurora: 'moving',
	backdrop: 'drift',
	showQualityBadge: true,
	gridSize: 'comfortable',
	uiScale: '100',
	font: 'manrope',
	preloadNext: true,
	defaultAlbumSort: 'recentlyAdded',
	transcode: false,
	transcodeCodec: 'mp3',
	transcodeBitrateKbps: 192,
	installCardDismissed: true
};

const data: Record<string, unknown> = {
	appName: 'Heddohon',
	appVersion: '',
	sharing: false,
	downloads: false,
	volumeLimit: 1,
	remoteControl: false,
	together: false,
	listeners: false,
	autoeq: false,
	folders: true,
	radio: false,
	profiles: true,
	ratings: false,
	analysis: false,
	karaoke: false,
	account: null,
	serverLabel: '',
	settings,
	customSchemes: [],
	sessionExpiresAt: null,
	isLoginPage: false,
	isSharePage: false,
	isScreenPage: false
};

export const page = {
	url: new URL('heddohon-offline://ui/downloads'),
	data,
	state: {} as { sheet?: boolean },
	params: {},
	status: 200,
	error: null,
	form: null
};

export const navigating = { from: null, to: null, type: null, delta: 0, willUnload: false };
export const updated = { current: false };
