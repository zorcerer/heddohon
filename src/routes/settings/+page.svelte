<script lang="ts">
	import { notices } from '#lib/client/notices.svelte.ts';
	import { enhance, type SubmitFunction } from '$app/forms';
	import { afterNavigate, refreshAll, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { tick, untrack } from 'svelte';
	import Cover from '#lib/components/Cover.svelte';
	import Avatar from '#lib/components/Avatar.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import SecuritySettings from '#lib/components/SecuritySettings.svelte';
	import AnalysisSettings from '#lib/components/AnalysisSettings.svelte';
	import SchemeEditor from '#lib/components/SchemeEditor.svelte';
	import Switch from '#lib/components/Switch.svelte';
	import Select from '#lib/components/Select.svelte';
	import ElasticSlider from '#lib/components/bits/ElasticSlider.svelte';
	import FadeContent from '#lib/components/bits/FadeContent.svelte';
	import { avatarUrl, listeners } from '#lib/client/listeners.svelte.ts';
	import { player } from '#lib/client/player.svelte.ts';
	import { EQ_FREQUENCIES, EQ_RANGE_DB } from '#lib/client/audiochain.ts';
	import { EQ_PRESETS, processing } from '#lib/client/processing.svelte.ts';
	import { APP_KINDS, APP_RELEASES, installer, INSTALL_STEPS } from '#lib/client/install.svelte.ts';
	import { formatBytes, formatLongDuration } from '#lib/client/format.ts';
	import type { ReportStatus } from '#lib/server/libraryreport.ts';
	import { HOME_SHELF_NAMES, type HomeShelf } from '#lib/homeshelves.ts';
	import { TERMINAL_SCHEMES } from '#lib/commands.ts';

	// The choices of the selects below, as each names them.
	const THEMES = [
		{ value: 'terminal', label: 'Terminal' },
		{ value: 'dark', label: 'Liquid' },
		{ value: 'light', label: 'Paper' },
		{ value: 'glitch', label: 'Glitch' }
	] as const;
	const TERMINAL_SCHEME_OPTIONS = TERMINAL_SCHEMES.map((scheme) => ({ value: scheme.id, label: scheme.name }));
	const ACCENTS = [
		{ value: 'artwork', label: 'From the artwork' },
		{ value: 'green', label: 'Green' },
		{ value: 'amber', label: 'Amber' },
		{ value: 'cyan', label: 'Cyan' },
		{ value: 'violet', label: 'Violet' },
		{ value: 'rose', label: 'Rose' },
		{ value: 'white', label: 'White' }
	] as const;
	const DOTS = [
		{ value: 'off', label: 'Off' },
		{ value: 'faint', label: 'Faint' },
		{ value: 'medium', label: 'Medium' },
		{ value: 'strong', label: 'Strong' }
	] as const;
	const PLAYER_ART = [
		{ value: 'dither', label: 'Dots' },
		{ value: 'plain', label: 'Plain' },
		{ value: 'scanlines', label: 'Scanlines' },
		{ value: 'duotone', label: 'Duotone' }
	] as const;
	const SCALES = (['100', '110', '125', '150', '175'] as const).map((value) => ({ value, label: `${value}%` }));
	const FONTS = [
		{ value: 'inter', label: 'Inter' },
		{ value: 'geist', label: 'Geist' },
		{ value: 'plex', label: 'IBM Plex Sans' },
		{ value: 'atkinson', label: 'Atkinson Hyperlegible' },
		{ value: 'system', label: 'System' }
	] as const;
	const GRID_SIZES = [
		{ value: 'compact', label: 'Compact' },
		{ value: 'comfortable', label: 'Comfortable' },
		{ value: 'roomy', label: 'Roomy' }
	] as const;
	const ALBUM_SORTS = [
		{ value: 'recentlyAdded', label: 'Recently added' },
		{ value: 'alphabetical', label: 'A–Z' },
		{ value: 'byArtist', label: 'By artist' },
		{ value: 'byYear', label: 'By year' },
		{ value: 'mostPlayed', label: 'Most played' }
	] as const;
	const AURORAS = [
		{ value: 'moving', label: 'Moving' },
		{ value: 'still', label: 'Still' },
		{ value: 'off', label: 'Off' }
	] as const;
	const BACKDROPS = [
		{ value: 'drift', label: 'Drifting light' },
		{ value: 'aurora', label: 'Aurora' }
	] as const;
	const TRANSITIONS = [
		{ value: 'off', label: 'Hard cut' },
		{ value: 'gapless', label: 'Tight handoff' },
		{ value: 'crossfade', label: 'Crossfade' }
	] as const;
	const CODECS = [
		{ value: 'mp3', label: 'MP3' },
		{ value: 'opus', label: 'Opus' },
		{ value: 'aac', label: 'AAC' }
	] as const;
	const BITRATES = [96, 128, 192, 256, 320].map((kbps) => ({ value: String(kbps), label: `${kbps} kbps` }));


	/** One of Heddohon's own apps for this system, where there is one; see `install.svelte.ts`. */
	const appKind = $derived(
		installer.route === 'app-windows' || installer.route === 'app-linux' || installer.route === 'app-android' ? APP_KINDS[installer.route] : null
	);

	/** A band's centre as it is printed under its slider: 31, 1k, 16k. */
	const bandLabel = (hz: number) => (hz >= 1000 ? `${hz / 1000}k` : String(hz));

	/*
	 * The headphone correction: a search of the AutoEq database where the
	 * server offers it (`data.autoeq`), and a ParametricEQ.txt read in this
	 * browser either way.
	 */
	interface HeadphoneMatch {
		id: string;
		name: string;
		source: string;
		rig: string | null;
	}
	let headphoneQuery = $state('');
	let headphoneMatches = $state<HeadphoneMatch[] | null>(null);
	let correctionError = $state<string | null>(null);
	let correctionBusy = $state(false);
	let searchSerial = 0;
	let searchTimer: ReturnType<typeof setTimeout> | undefined;

	/** Asks 250ms after the last key, and drops an answer that a later one has overtaken. */
	function searchHeadphones() {
		clearTimeout(searchTimer);
		const query = headphoneQuery.trim();
		const serial = ++searchSerial;
		correctionError = null;
		if (query.length < 2) {
			headphoneMatches = null;
			return;
		}
		searchTimer = setTimeout(async () => {
			const response = await fetch(`/api/autoeq?q=${encodeURIComponent(query)}`).catch(() => null);
			if (serial !== searchSerial) return;
			if (!response?.ok) {
				headphoneMatches = null;
				correctionError = 'The headphone database could not be reached. Try again later.';
				return;
			}
			headphoneMatches = (await response.json()).results as HeadphoneMatch[];
		}, 250);
	}

	async function chooseHeadphone(match: HeadphoneMatch) {
		correctionBusy = true;
		correctionError = null;
		const chosen = await processing.chooseCorrection(match.id);
		correctionBusy = false;
		if (!chosen) {
			correctionError = 'That correction could not be fetched. Try again later.';
			return;
		}
		headphoneQuery = '';
		headphoneMatches = null;
	}

	async function importCorrection(input: HTMLInputElement) {
		const file = input.files?.[0];
		// Emptied so that choosing the same file again is a change.
		input.value = '';
		if (!file) return;
		correctionError = (await processing.importCorrection(file))
			? null
			: 'That file holds no filters. It should be a ParametricEQ.txt, with lines such as "Filter 1: ON PK Fc 105 Hz Gain 6.4 dB Q 0.70".';
	}

	const signed = (db: number) => `${db > 0 ? '+' : ''}${db.toFixed(1)}`;
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// A local editable copy; re-seeded whenever the server sends new values.
	let settings = $state(untrack(() => ({ ...data.settings })));
	/** The colour schemes from files for the chosen theme, other than Terminal (`schemes.ts`). */
	const themeSchemes = $derived(data.customSchemes.filter((scheme) => scheme.base === settings.theme));
	/**
	 * A scheme colours one theme. A theme changed to one it does not colour goes
	 * back to that theme's own colours, so the scheme menu never shows a value it
	 * does not list.
	 */
	function keepScheme() {
		const offered =
			settings.theme === 'terminal'
				? TERMINAL_SCHEMES.some((scheme) => scheme.id === settings.scheme) ||
					data.customSchemes.some((scheme) => scheme.id === settings.scheme && scheme.base === 'terminal')
				: settings.scheme === 'heddohon' || themeSchemes.some((scheme) => scheme.id === settings.scheme);
		if (!offered) settings.scheme = 'heddohon';
	}
	/**
	 * The desktop app's Discord activity (issue #358): its switch is the app's,
	 * kept per computer, and only the app's window has `heddohonDiscord`
	 * (`electron/preload.js`). Null in a browser, and in an app without it.
	 */
	type DesktopDiscord = { state: () => Promise<{ on: boolean } | null>; set: (on: boolean) => Promise<{ on: boolean } | null> };
	let discordOn = $state<boolean | null>(null);
	const desktopDiscord = () => (globalThis as { heddohonDiscord?: DesktopDiscord }).heddohonDiscord;
	$effect(() => {
		void desktopDiscord()
			?.state()
			.then((state) => (discordOn = state ? state.on : null))
			.catch(() => undefined);
	});
	async function setDiscord(on: boolean) {
		const state = await desktopDiscord()?.set(on).catch(() => null);
		discordOn = state ? state.on : discordOn;
	}

	let saving = $state(false);
	/** Autosave status for Appearance and Playback: pending, saving, saved or failed. */
	let saveState = $state<'idle' | 'pending' | 'saving' | 'saved' | 'failed'>('idle');
	let clearing = $state(false);
	let clearingHistory = $state(false);

	let backingUp = $state(false);
	let backupError = $state('');
	let backupDone = $state('');

	/**
	 * Asks for the database as a ZIP (`/api/backup`) and hands it to the
	 * browser as a download. Fetched, not a form posted to the address: a
	 * refusal then shows here, and the page with the music playing stays.
	 */
	async function downloadBackup() {
		backingUp = true;
		backupError = '';
		backupDone = '';
		try {
			const response = await fetch('/api/backup', { method: 'POST' });
			if (!response.ok) {
				const body = await response.json().catch(() => null);
				backupError = body?.message ?? 'The server did not answer. Try again.';
				return;
			}
			const name =
				/filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'heddohon-backup.zip';
			const archive = await response.blob();
			const url = URL.createObjectURL(archive);
			const link = document.createElement('a');
			link.href = url;
			link.download = name;
			document.body.append(link);
			link.click();
			link.remove();
			// Held until the browser has taken the download up.
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
			backupDone = `${name}, ${formatSize(archive.size)}`;
		} catch {
			backupError = 'The server did not answer. Try again.';
		} finally {
			backingUp = false;
		}
	}
	let importingHistory = $state(false);
	/** How long the listening history is kept, saved on its own as it is changed. */
	let historyDays = $state(untrack(() => data.settings.historyDays));
	async function keepHistory(days: number) {
		if (days !== 0 && days !== 90 && days !== 365) return;
		historyDays = days;
		await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ historyDays: days })
		}).catch(() => undefined);
	}
	/** Whether what the account plays in other apps is shown to the other accounts, saved as it is changed. */
	let listeningOtherApps = $state(untrack(() => data.settings.listeningOtherApps));
	async function showOtherApps(on: boolean) {
		listeningOtherApps = on;
		await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ listeningOtherApps: on })
		}).catch(() => undefined);
	}
	/**
	 * The libraries this account browses (issue #365), saved as each is
	 * switched; empty is all of them. The last one left on cannot be switched
	 * off, and all of them on is saved as all, so a library added later is
	 * browsed too.
	 */
	let chosenLibraries = $state<string[]>(untrack(() => data.settings.libraries));
	const browsesLibrary = (id: string) => chosenLibraries.length === 0 || chosenLibraries.includes(id);
	async function setLibrary(id: string, on: boolean, all: { id: string }[]) {
		const current = chosenLibraries.length === 0 ? all.map((library) => library.id) : chosenLibraries;
		const next = on ? [...new Set([...current, id])] : current.filter((other) => other !== id);
		if (next.length === 0) return;
		const libraries = all.every((library) => next.includes(library.id)) ? [] : next;
		const answer = await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ libraries })
		}).catch(() => null);
		if (answer?.ok) chosenLibraries = ((await answer.json()) as { libraries: string[] }).libraries;
	}
	/** Whether plays the Navidrome plugin reports from other apps are noted, saved as it is changed. */
	let historyOtherApps = $state(untrack(() => data.settings.historyOtherApps));
	async function keepOtherApps(on: boolean) {
		historyOtherApps = on;
		await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ historyOtherApps: on })
		}).catch(() => undefined);
	}
	/*
	 * The history as a file. The dates are days in this browser's time zone,
	 * the start from its first moment and the end to its last, sent as the
	 * epoch millis the server reads (`/api/history/export`).
	 */
	let exportFormat = $state<'csv' | 'json'>('csv');
	let exportFrom = $state('');
	let exportTo = $state('');
	const exportRange = $derived.by(() => {
		const from = exportFrom ? new Date(`${exportFrom}T00:00`).getTime() : null;
		let to: number | null = null;
		if (exportTo) {
			const end = new Date(`${exportTo}T00:00`);
			end.setDate(end.getDate() + 1);
			to = end.getTime();
		}
		return { from, to, wrong: from !== null && to !== null && from >= to };
	});
	const exportHref = $derived.by(() => {
		const query = new URLSearchParams({ format: exportFormat });
		if (exportRange.from !== null) query.set('from', String(exportRange.from));
		if (exportRange.to !== null) query.set('to', String(exportRange.to));
		return `/api/history/export?${query}`;
	});
	/** Whether the home page has the "New releases" shelf, saved as it is changed. */
	let newReleases = $state(untrack(() => data.settings.newReleases));
	async function showNewReleases(on: boolean) {
		newReleases = on;
		await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ newReleases: on })
		}).catch(() => undefined);
	}
	/*
	 * The home page's shelves (issue #386): their order and which are hidden,
	 * saved as each is changed. New releases is listed only where the server
	 * offers it; a move steps over it where it is not.
	 */
	let homeShelves = $state<HomeShelf[]>(untrack(() => data.settings.homeShelves));
	let homeHidden = $state<HomeShelf[]>(untrack(() => data.settings.homeHidden));
	const listedShelf = (shelf: HomeShelf) => shelf !== 'newReleases' || data.newReleasesOffered;
	const listedShelves = $derived(homeShelves.filter(listedShelf));
	async function saveShelves() {
		await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ homeShelves, homeHidden })
		}).catch(() => undefined);
	}
	function showShelf(shelf: HomeShelf, on: boolean) {
		homeHidden = on ? homeHidden.filter((other) => other !== shelf) : [...homeHidden, shelf];
		void saveShelves();
	}
	async function moveShelf(shelf: HomeShelf, by: -1 | 1) {
		const order = [...homeShelves];
		const from = order.indexOf(shelf);
		let to = from + by;
		while (to >= 0 && to < order.length && !listedShelf(order[to])) to += by;
		if (to < 0 || to >= order.length) return;
		[order[from], order[to]] = [order[to], order[from]];
		homeShelves = order;
		void saveShelves();
		// The row is moved in the document, which takes the focus off its key:
		// it goes back to the same key, or to the other one at the end of the list.
		await tick();
		const key = document.getElementById(`shelf-${shelf}-${by < 0 ? 'up' : 'down'}`) as HTMLButtonElement | null;
		(key && !key.disabled ? key : document.getElementById(`shelf-${shelf}-${by < 0 ? 'down' : 'up'}`))?.focus();
	}
	/** The session lifetime in days where it is a whole number of them, and in hours otherwise. */
	const sessionLifetime = $derived(
		data.sessionMaxHours % 24 === 0
			? `${data.sessionMaxHours / 24} day${data.sessionMaxHours === 24 ? '' : 's'}`
			: `${data.sessionMaxHours} hour${data.sessionMaxHours === 1 ? '' : 's'}`
	);
	/*
	 * What this account shows the others on this server; see `ListeningNow.svelte`.
	 * Each control saves as it is used. The page's own copy stands until the
	 * event stream or a save has said what the profile is.
	 */
	const profile = $derived(listeners.you ?? data.profile);
	let profileName = $state(untrack(() => data.profile?.name ?? ''));
	let profileBusy = $state(false);
	let pictureInput = $state<HTMLInputElement | null>(null);

	async function saveProfile(work: () => Promise<boolean>) {
		profileBusy = true;
		await work();
		profileBusy = false;
	}

	async function saveName(event: SubmitEvent) {
		event.preventDefault();
		await saveProfile(() => listeners.save({ name: profileName.trim() || null }));
		// As the server keeps it: cut, and its white space collapsed.
		if (!listeners.error) profileName = listeners.you?.name ?? '';
	}

	async function choosePicture(input: HTMLInputElement) {
		const file = input.files?.[0];
		// Emptied, so choosing the same file again is a change.
		input.value = '';
		if (file) await saveProfile(() => listeners.setPicture(file));
	}

	let withdrawing = $state<string | null>(null);
	let ending = $state<string | null>(null);

	/*
	 * One group of settings at a time, chosen by tab. The tabs are links to
	 * `?tab=`, so a tab can be linked to and opens without JavaScript. With it,
	 * the switch happens here without asking the server for the page again.
	 *
	 * Sections on other tabs are hidden, not left out. The save form spans
	 * Appearance and Playback, and the server reads every field on each save,
	 * so a field missing from the post would be saved as its default.
	 *
	 * `storage` is the server's tab: the cover cache, and for an administrator
	 * the backup, the library report, this server and the features. Until
	 * 2026-11-10 the features had a tab of their own, and nine tabs wrapped to
	 * a second line beside the player; `?tab=features` still opens it.
	 */
	const TABS = [
		{ id: 'appearance', label: 'Appearance' },
		{ id: 'playback', label: 'Playback' },
		{ id: 'account', label: 'Account' },
		{ id: 'security', label: 'Security' },
		{ id: 'history', label: 'History' },
		{ id: 'connections', label: 'Scrobbling' },
		{ id: 'ai', label: 'AI' },
		{ id: 'sharing', label: 'Shared links' },
		{ id: 'storage', label: 'Server' },
		{ id: 'analysis', label: 'Sound analysis' }
	] as const;
	type Tab = (typeof TABS)[number]['id'];

	/*
	 * Five tabs, each a group of the sections above. A group with more than one
	 * section offered shows them as chips under the tabs. The URL names the
	 * section, so a link to `?tab=security` still opens on it.
	 */
	const GROUPS: readonly { id: string; label: string; sections: readonly Tab[] }[] = [
		{ id: 'you', label: 'You', sections: ['account', 'security', 'history'] },
		{ id: 'look', label: 'Look', sections: ['appearance'] },
		{ id: 'playback', label: 'Playback', sections: ['playback'] },
		{ id: 'connections', label: 'Connections', sections: ['connections', 'ai', 'sharing'] },
		{ id: 'server', label: 'Server', sections: ['storage', 'analysis'] }
	];

	const sharingShown = $derived(data.sharing || data.shares.length > 0);
	const connectionsShown = $derived(data.scrobbling || data.integrations.offered.discord || data.integrations.offered.listenbrainz);
	function offered(id: Tab): boolean {
		if (id === 'sharing') return sharingShown;
		if (id === 'ai') return data.mcp !== null;
		if (id === 'connections') return connectionsShown;
		// For an administrator of the music server, on or off; see `analysis/job.ts`.
		if (id === 'analysis') return data.analysis !== null;
		return true;
	}
	const groups = $derived(
		GROUPS.map((group) => ({
			...group,
			// Without the administrator's sections the Server tab holds the cover cache alone.
			label: group.id === 'server' && data.features === null ? 'Cover cache' : group.label,
			sections: TABS.filter((entry) => group.sections.includes(entry.id) && offered(entry.id))
		})).filter((group) => group.sections.length > 0)
	);

	function tabFrom(url: { readonly searchParams: { has(name: string): boolean; get(name: string): string | null } }): Tab {
		const requested = url.searchParams.get('tab');
		if (requested === 'features') return 'storage';
		if (TABS.some((entry) => entry.id === requested)) return requested as Tab;
		// The way back from last.fm lands on the section that started it.
		return url.searchParams.has('lastfm') ? 'connections' : 'appearance';
	}

	let tab = $state<Tab>(untrack(() => tabFrom(page.url)));
	// A navigation to Settings while it is open (`cd settings/security` on the
	// command line) keeps this component, so the section is read again from the
	// address it went to. From `to` and not `page.url`: a tab's own switch is a
	// shallow navigation, which comes through here too and leaves `page.url`
	// where it was, so reading that put every switch back. Only an address that
	// names a section: a form's answer comes back to `/settings` bare, and
	// unlinking Last.fm put the page on Appearance.
	afterNavigate(({ type, to }) => {
		if (type !== 'enter' && to?.url.searchParams.has('tab')) tab = tabFrom(to.url);
	});
	// A link to a section that is not offered: sharing off with no links left, or AI with nothing to show.
	const shown = $derived<Tab>(offered(tab) ? tab : 'appearance');
	const group = $derived(groups.find((entry) => entry.sections.some((section) => section.id === shown)) ?? groups[0]);

	/*
	 * The search field above the tabs (#413). The settings cards are the
	 * sections it finds, each by its heading and the labels inside it, and its
	 * command-line path is shown beside it. It searches every tab without
	 * leaving this page.
	 */
	interface FoundSection {
		id: string;
		tab: Tab;
		label: string;
		path: string;
		terms: string;
	}
	let settingsBody = $state<HTMLElement | null>(null);
	let findInput = $state<HTMLInputElement | null>(null);
	let findQuery = $state('');
	let found = $state<FoundSection[]>([]);

	const fold = (text: string) =>
		text
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '')
			.replace(/\s+/g, ' ')
			.trim()
			.toLowerCase();

	function allSections(): FoundSection[] {
		if (!settingsBody) return [];
		const sections: FoundSection[] = [];
		for (const element of settingsBody.querySelectorAll<HTMLElement>('section[data-settings-tab]')) {
			const sectionTab = element.dataset.settingsTab as Tab;
			const heading = element.querySelector<HTMLElement>('.group-head h2');
			const label = fold(heading?.textContent ?? '');
			if (!element.id || !label || !offered(sectionTab)) continue;
			const path = `~/settings/${sectionTab}`;
			const terms = fold(
				[
					label,
					path,
					element.id.replace(/-/g, ' '),
					...[...element.querySelectorAll('.subhead, .label, dt')].map((node) => node.textContent ?? '')
				].join(' ')
			);
			sections.push({
				id: element.id,
				tab: sectionTab,
				label: heading?.textContent?.replace(/\s+/g, ' ').trim() ?? label,
				path,
				terms
			});
		}
		return sections;
	}

	function findSections() {
		const words = fold(findQuery)
			.split(/[^a-z0-9]+/)
			.filter(Boolean);
		found = words.length === 0 ? [] : allSections().filter((section) => words.every((word) => section.terms.includes(word)));
	}

	function typeFind(event: Event) {
		findQuery = (event.currentTarget as HTMLInputElement).value;
		findSections();
	}

	function resultLinks(): HTMLAnchorElement[] {
		return [...(document.getElementById('settings-found')?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? [])];
	}

	function keyFind(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			findQuery = '';
			found = [];
			return;
		}
		if (found.length === 0) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			resultLinks()[0]?.focus();
		} else if (event.key === 'Enter') {
			event.preventDefault();
			void openSection(found[0]);
		}
	}

	function keyResult(event: KeyboardEvent, index: number) {
		const links = resultLinks();
		if (event.key === 'Escape') {
			event.preventDefault();
			findQuery = '';
			found = [];
			findInput?.focus();
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			links[index + 1]?.focus();
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			if (index === 0) findInput?.focus();
			else links[index - 1]?.focus();
		}
	}

	async function openSection(section: FoundSection, event?: MouseEvent) {
		if (event && (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)) return;
		event?.preventDefault();
		findQuery = '';
		found = [];
		tab = section.tab;
		await goto(`?tab=${section.tab}#${section.id}`, { shallow: true, replace: true, state: page.state });
		await tick();
		const target = document.getElementById(section.id);
		if (!target) return;
		const heading = target.querySelector<HTMLElement>('.group-head h2');
		heading?.setAttribute('tabindex', '-1');
		target.scrollIntoView({ block: 'start' });
		heading?.focus({ preventScroll: true });
	}

	/*
	 * The features that are off and that this administrator has not been told
	 * of (`features.ts`): a dot on the Server tab, as on the rail's link here
	 * (`notices.svelte.ts`), until the tab is opened, which marks them seen.
	 */
	let markedSeen = $state(false);
	const unseenFeatures = $derived(
		markedSeen || !data.features
			? []
			: data.features.filter((feature) => !feature.on && !data.settings.featuresSeen.includes(feature.id)).map((feature) => feature.id)
	);
	$effect(() => {
		if (shown !== 'storage' || unseenFeatures.length === 0) return;
		const seen = [...new Set([...data.settings.featuresSeen, ...unseenFeatures])];
		markedSeen = true;
		notices.features = [];
		void fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ featuresSeen: seen })
		}).catch(() => undefined);
	});

	// Opening Sound analysis is looking at the stop the dot told of.
	$effect(() => {
		if (shown === 'analysis') notices.analysisStopped = false;
	});

	// On a phone the row scrolls sideways; the chosen tab is brought into it.
	let tabRow = $state<HTMLElement | null>(null);
	$effect(() => {
		void shown;
		tabRow?.querySelector<HTMLElement>('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	});

	/*
	 * The open tab's block slides from one tab to the next, as the rail's
	 * marker slides between its icons (`Sidebar.svelte`). The tabs are a row
	 * across a phone and a list down the side on a wide page, so the marker
	 * takes its box as well as its place. Until it has a position, the open
	 * tab draws the block itself, which is also what a page without
	 * JavaScript keeps.
	 */
	let tabAnchors = $state<Array<HTMLAnchorElement | null>>([]);
	let tabMarker = $state<{ x: number; y: number; width: number; height: number } | null>(null);
	let tabMeasured = $state(false);
	let tabSettled = $state(false);

	function placeTab() {
		const index = groups.findIndex((entry) => entry.id === group?.id);
		const anchor = index >= 0 ? tabAnchors[index] : null;
		if (!anchor || !tabRow || anchor.offsetWidth === 0) {
			tabMarker = null;
			return;
		}
		const box = anchor.getBoundingClientRect();
		const base = tabRow.getBoundingClientRect();
		tabMarker = {
			x: box.left - base.left + tabRow.scrollLeft,
			y: box.top - base.top + tabRow.scrollTop,
			width: box.width,
			height: box.height
		};
		if (!tabMeasured) {
			tabMeasured = true;
			// Travel only from the second position on.
			requestAnimationFrame(() => requestAnimationFrame(() => (tabSettled = true)));
		}
	}

	$effect(() => {
		void group;
		placeTab();
	});

	$effect(() => {
		if (!tabRow) return;
		const observer = new ResizeObserver(() => placeTab());
		observer.observe(tabRow);
		return () => observer.disconnect();
	});

	function selectTab(event: MouseEvent, next: Tab) {
		// A modified click opens the tab's link as a link would.
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
		event.preventDefault();
		findQuery = '';
		found = [];
		tab = next;
		goto(`?tab=${next}`, { shallow: true, replace: true, state: page.state });
	}

	// A browser signs out only sessions that began before it did.
	const endableSessions = $derived(data.sessions.filter((entry) => entry.endable).length);
	/*
	 * How many signed-in browsers the account card lists before "Show all".
	 * An account keeps up to 50 sessions, and listing them all pushed the rest
	 * of the Account tab out of sight (issue #386). The browser in use stays in
	 * the list even if it is not among the five most recently used.
	 */
	const SESSIONS_SHOWN = 5;
	let showAllSessions = $state(false);
	const listedSessions = $derived.by(() => {
		const all = data.sessions;
		if (showAllSessions || all.length <= SESSIONS_SHOWN) return all;
		const shown = all.slice(0, SESSIONS_SHOWN);
		const current = all.find((entry) => entry.current);
		if (current && !shown.includes(current)) shown[shown.length - 1] = current;
		return shown;
	});

	const shortDate = (at: number) =>
		new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

	// The action returns fresh figures; before it runs, the loader's are current.
	const cache = $derived(
		form && 'coverCache' in form && form.coverCache ? form.coverCache : data.coverCache
	);

	/*
	 * Caching every cover: started here, done by the server (`coverfill.ts`).
	 * The loader gives where it stands when the page opens, and while it runs
	 * the page asks again every 1.5 seconds, with the Server tab showing.
	 */
	let fill = $state(untrack(() => data.coverFill));
	let fillError = $state('');
	const filling = $derived(fill.state === 'listing' || fill.state === 'running');

	$effect(() => {
		fill = data.coverFill;
	});

	async function fillRequest(method: 'GET' | 'POST' | 'DELETE') {
		const response = await fetch('/api/cover-fill', { method }).catch(() => null);
		if (!response?.ok) {
			// A poll that fails is asked again; a start that fails is said.
			if (method !== 'GET') {
				const body = await response?.json().catch(() => null);
				fillError = body?.message ?? 'The server did not answer. Try again.';
			}
			return;
		}
		fillError = '';
		const was = filling;
		fill = await response.json();
		// The loader reports the held size, which the fill has changed.
		if (was && !filling) await refreshAll();
	}

	$effect(() => {
		if (!filling || shown !== 'storage') return;
		const timer = setInterval(() => void fillRequest('GET'), 1500);
		return () => clearInterval(timer);
	});


	/*
	 * The library report: started here, made by the server (`libraryreport.ts`).
	 * Asked for again every 1.5 seconds while it is made and the Cover cache
	 * tab is showing, as the cover fill is.
	 */
	let report = $state<ReportStatus | null>(untrack(() => data.libraryReport));
	let reportError = $state('');

	async function reportRequest(method: 'GET' | 'POST') {
		const response = await fetch('/api/library-report', { method }).catch(() => null);
		if (!response?.ok) {
			const body = (await response?.json().catch(() => null)) as { message?: string } | null;
			reportError = body?.message ?? 'The report could not be asked for.';
			return;
		}
		reportError = '';
		report = await response.json();
	}

	$effect(() => {
		if (report?.state !== 'running' || shown !== 'storage') return;
		const timer = setInterval(() => void reportRequest('GET'), 1500);
		return () => clearInterval(timer);
	});

	const percent = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%');
	/** Whether the server repeats the fill daily; see `keepFilled` in `coverfill.ts`. */
	let daily = $state(untrack(() => data.coverFillDaily));

	$effect(() => {
		daily = data.coverFillDaily;
	});

	/** Sends the switch as it now stands, and puts it back where the server refused. */
	async function saveDaily() {
		const response = await fetch('/api/cover-fill', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ daily })
		}).catch(() => null);
		if (!response?.ok) {
			const body = await response?.json().catch(() => null);
			fillError = body?.message ?? 'The server did not answer. Try again.';
			daily = !daily;
			return;
		}
		// Switching it on starts a fill.
		await fillRequest('GET');
	}

	const fillSummary = $derived.by(() => {
		const count = (n: number) => `${n.toLocaleString()} cover${n === 1 ? '' : 's'}`;
		const progress = `${fill.done.toLocaleString()} of ${count(fill.total)}`;
		if (fill.state === 'done') {
			const missing = fill.failed > 0 ? `, and ${fill.failed.toLocaleString()} could not be stored` : '';
			return `${count(fill.stored)} stored. ${(fill.done - fill.stored - fill.failed).toLocaleString()} were already held${missing}.`;
		}
		if (fill.state === 'full') return `Stopped at the limit after ${progress}. A higher HEDDOHON_COVER_CACHE_MB holds the rest.`;
		if (fill.state === 'stopped') return `Stopped after ${progress}. Starting again skips the covers already held.`;
		if (fill.state === 'failed') return `The music server stopped answering after ${progress}. Starting again skips the covers already held.`;
		return '';
	});

	/** Bytes as the nearest sensible unit, one decimal from a megabyte up. */
	function formatSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	/*
	 * Appearance and Playback save as they change; there is no button. A change
	 * posts the whole form (`?/save`) 400ms after the last one, so a slider
	 * dragged or a run of clicks is one save. Until 2026-11-10 they waited for
	 * a Save button, beside switches that looked as if they had taken effect.
	 *
	 * `sent` is the form as last posted or as the server last sent it. The
	 * server's values re-seed the local copy only while nothing newer is
	 * waiting: a change made while a save is on its way survives that save's
	 * answer, and is posted after it.
	 */
	let saveForm = $state<HTMLFormElement | null>(null);
	let sent = untrack(() => JSON.stringify(data.settings));

	$effect(() => {
		const fresh = data.settings;
		const local = untrack(() => JSON.stringify(settings));
		if (local !== sent) return;
		settings = { ...fresh };
		sent = JSON.stringify(fresh);
	});

	$effect(() => {
		const now = JSON.stringify(settings);
		if (now === sent) return;
		if (saving) return;
		saveState = 'pending';
		const timer = setTimeout(() => {
			sent = now;
			saveState = 'saving';
			saveForm?.requestSubmit();
		}, 400);
		return () => clearTimeout(timer);
	});

	const expiry = $derived(
		data.sessionExpiresAt
			? new Date(data.sessionExpiresAt).toLocaleString(undefined, {
					dateStyle: 'medium',
					timeStyle: 'short'
				})
			: null
	);

	/** Which service's form is waiting on the server. */
	let linking = $state<'lastfm' | 'listenbrainz' | null>(null);

	/** What the return from last.fm said, from the query `/settings/lastfm` redirects with. */
	const LASTFM_NOTICES: Record<string, string> = {
		linked: 'Last.fm is linked.',
		failed: 'The music server did not accept the approval from last.fm. Try linking again.',
		refused: 'That approval was not started from this session, or it took longer than 5 minutes. Try linking again.'
	};
	// Own keys only: an object literal also answers `constructor`, `toString`
	// and `__proto__`, and `?lastfm=constructor` printed a function's source.
	const lastfmNotice = $derived.by(() => {
		const key = page.url.searchParams.get('lastfm') ?? '';
		return Object.hasOwn(LASTFM_NOTICES, key) ? LASTFM_NOTICES[key] : null;
	});

	/** An enhanced form that re-reads the page, so the link state follows the change. */
	function refreshAfter(service: 'lastfm' | 'listenbrainz'): SubmitFunction {
		return () => {
			linking = service;
			return async ({ update }) => {
				await update({ reset: false });
				await refreshAll();
				linking = null;
			};
		};
	}

	/** The MCP token form waiting on the server: `make`, or the id of one being withdrawn. */
	let mcpBusy = $state<string | null>(null);
	let featuresBusy = $state(false);
	/** The sound analysis account's form: waiting on the server, and the password typed or suggested. */
	let analysisBusy = $state(false);
	let analysisPassword = $state('');

	/**
	 * 32 letters and digits from the browser's own random source, about 190
	 * bits, to set on the account on the music server before saving. Shown in
	 * the field so it can be copied; once saved it is not shown again.
	 */
	function suggestAnalysisPassword() {
		const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
		let out = '';
		while (out.length < 32) {
			// Bytes from 228 up are thrown away, so every character is as likely.
			for (const byte of crypto.getRandomValues(new Uint8Array(48))) {
				if (byte < 228 && out.length < 32) out += alphabet[byte % alphabet.length];
			}
		}
		analysisPassword = out;
	}

	function mcpSubmit(busy: string): SubmitFunction {
		return () => {
			mcpBusy = busy;
			return async ({ update }) => {
				await update({ reset: true });
				await refreshAll();
				mcpBusy = null;
			};
		};
	}

	/** Which of the two forms under "Your plays, elsewhere" is waiting on the server. */
	let integrating = $state<'discord' | 'listenbrainz' | null>(null);

	function integrationSubmit(kind: 'discord' | 'listenbrainz'): SubmitFunction {
		return () => {
			integrating = kind;
			return async ({ update }) => {
				// Reset, so a webhook address or a token does not stay in the field.
				await update({ reset: true });
				await refreshAll();
				integrating = null;
			};
		};
	}

	/**
	 * Sends the browser to last.fm. The action returns the URL: `form-action
	 * 'self'` refuses a redirect to another origin after a form post, and the
	 * enhanced form's `goto` refuses one too.
	 */
	const toLastfm: SubmitFunction = () => {
		linking = 'lastfm';
		return async ({ result, update }) => {
			if (result.type === 'success' && typeof result.data?.lastfmUrl === 'string') {
				window.location.assign(result.data.lastfmUrl);
				return;
			}
			await update({ reset: false });
			linking = null;
		};
	};
</script>

<svelte:head>
	<title>Settings · Heddohon</title>
</svelte:head>

<div class="page">
	<header>
		<h1>Settings</h1>
	</header>

	<div class="layout">
		<div class="side">
			<div class="find" role="search">
				<input
					class="hh-input"
					type="search"
					bind:this={findInput}
					value={findQuery}
					placeholder="Find a setting"
					aria-label="Find a setting"
					aria-controls={findQuery.trim().length > 0 ? 'settings-found' : undefined}
					autocomplete="off"
					oninput={typeFind}
					onkeydown={keyFind}
				/>
				{#if findQuery.trim().length > 0}
					<div id="settings-found">
						{#if found.length === 0}
							<p class="find-empty hh-muted" role="status">No settings match.</p>
						{:else}
							<ul class="found" aria-label="Settings found">
								{#each found as section, index (section.id)}
									<li>
										<a
											href="?tab={section.tab}#{section.id}"
											data-sveltekit-reset="false"
											data-sveltekit-preload-data="false"
											onclick={(event) => void openSection(section, event)}
											onkeydown={(event) => keyResult(event, index)}
										>
											<span>{section.label}</span>
											<span class="find-path hh-numeric">{section.path}</span>
										</a>
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				{/if}
			</div>
			<nav class="tabs" class:measured={tabMeasured} aria-label="Settings" bind:this={tabRow}>
				<span
					class="marker"
					class:settled={tabSettled}
					class:gone={tabMarker === null}
					aria-hidden="true"
					style:--marker-x="{tabMarker?.x ?? 0}px"
					style:--marker-y="{tabMarker?.y ?? 0}px"
					style:--marker-w="{tabMarker?.width ?? 0}px"
					style:--marker-h="{tabMarker?.height ?? 0}px"
				></span>
				{#each groups as entry, index (entry.id)}
					<a
						class="tab"
						class:active={entry.id === group.id}
						bind:this={tabAnchors[index]}
						href="?tab={entry.sections[0].id}"
						aria-current={entry.id === group.id ? 'page' : undefined}
						data-sveltekit-reset="false"
						data-sveltekit-preload-data="false"
						onclickcapture={(event) => selectTab(event, entry.sections[0].id)}
					>
						{entry.label}
						{#if entry.id === 'server' && unseenFeatures.length > 0}<span class="dot" role="img" aria-label=", features to look at"></span>{:else if entry.id === 'server' && notices.analysisStopped}<span class="dot" role="img" aria-label=", sound analysis stopped"></span>{/if}
					</a>
					<!-- The open group's sections, under it where the tabs are a list down the side; the chips below are hidden there. -->
					{#if entry.id === group.id && entry.sections.length > 1}
						{#each entry.sections as section (section.id)}
							<a
								class="sub"
								class:active={section.id === shown}
								href="?tab={section.id}"
								aria-current={section.id === shown ? 'page' : undefined}
								data-sveltekit-reset="false"
								data-sveltekit-preload-data="false"
								onclickcapture={(event) => selectTab(event, section.id)}
							>
								{section.label}
							</a>
						{/each}
					{/if}
				{/each}
			</nav>

			{#if group.sections.length > 1}
				<nav class="chips" aria-label={group.label}>
					{#each group.sections as entry (entry.id)}
						<a
							class="chip"
							class:active={entry.id === shown}
							href="?tab={entry.id}"
							aria-current={entry.id === shown ? 'page' : undefined}
							data-sveltekit-reset="false"
							data-sveltekit-preload-data="false"
							onclickcapture={(event) => selectTab(event, entry.id)}
						>
							{entry.label}
						</a>
					{/each}
				</nav>
			{/if}
			{#if saveState !== 'idle'}
				<p class="save-state hh-muted" role="status" aria-live="polite">
					{saveState === 'failed'
						? 'Settings were not saved.'
						: saveState === 'saved'
							? 'Saved.'
							: 'Saving…'}
				</p>
			{/if}
		</div>

		<div class="body" bind:this={settingsBody}>
			{#if form?.saved}
				<FadeContent duration={300} threshold={0}>
					<p class="saved" role="status">Settings saved.</p>
				</FadeContent>
			{/if}

			<form
				method="POST"
				action="?/save"
				bind:this={saveForm}
				aria-busy={saving}
				hidden={shown !== 'appearance' && shown !== 'playback'}
				use:enhance={() => {
					saving = true;
					saveState = 'saving';
					return async ({ update }) => {
						try {
							await update({ reset: false });
							// The action returns only this page's data. Settings also drive the
							// layout (theme, grid density, player behaviour), so the layout load
							// re-runs.
							await refreshAll();
							saveState = 'saved';
						} catch {
							saveState = 'failed';
						} finally {
							saving = false;
						}
					};
				}}
			>
				<section class="hh-card hh-glass group" id="appearance" data-settings-tab="appearance" hidden={shown !== 'appearance'}>
					<div class="group-head">
						<h2>Appearance</h2>
					</div>

					<label class="row">
						<span class="label">Theme</span>
						<Select label="Theme" name="theme" bind:value={settings.theme} onchange={keepScheme} options={THEMES} menuWidth={320} align="right" />
					</label>

					<!-- Terminal's own scheme list. Liquid and Paper have no built-in
					     schemes, and Glitch stays grey. -->
					{#if settings.theme === 'terminal'}
						<label class="row">
							<span class="label">Colour scheme</span>
							<Select label="Colour scheme"
								menuWidth={320}
								align="right"
								name="scheme"
								bind:value={settings.scheme}
								options={[
									...TERMINAL_SCHEME_OPTIONS,
									...data.customSchemes.filter((scheme) => scheme.base === 'terminal').map((scheme) => ({ value: scheme.id, label: scheme.name }))
								]}
							/>
						</label>
					{:else if themeSchemes.length}
						<!-- Liquid and Paper have no schemes of their own: one from a
						     file (`schemes.ts`) is offered under the theme it colours. -->
						<label class="row">
							<span class="label">Colour scheme</span>
							<Select label="Colour scheme"
								menuWidth={320}
								align="right"
								name="scheme"
								bind:value={settings.scheme}
								options={[{ value: 'heddohon', label: 'Heddohon' }, ...themeSchemes.map((scheme) => ({ value: scheme.id, label: scheme.name }))]}
							/>
						</label>
					{/if}

					{#if settings.theme === 'terminal'}
						<label class="row">
							<span class="label">Accent</span>
							<Select label="Accent" name="accent" bind:value={settings.accent} options={ACCENTS} menuWidth={320} align="right" />
						</label>
					{/if}

					{#if settings.theme === 'terminal'}
						<label class="row">
							<span class="label">Background dots</span>
							<Select label="Background dots" name="dots" bind:value={settings.dots} options={DOTS} menuWidth={320} align="right" />
						</label>

						<label class="row">
							<span class="label">Player artwork</span>
							<Select label="Player artwork" name="playerArt" bind:value={settings.playerArt} options={PLAYER_ART} menuWidth={320} align="right" />
						</label>
					{/if}

					<label class="row">
						<span class="label">Interface scale</span>
						<Select label="Interface scale" name="uiScale" bind:value={settings.uiScale} options={SCALES} menuWidth={320} align="right" />
					</label>

					<label class="row">
						<span class="label">Font</span>
						<!-- In the face chosen, before it is saved; see `[data-font]` in app.css. -->
						<Select label="Font"
							menuWidth={320}
							align="right"
							name="font"
							bind:value={settings.font}
							options={[
								{ value: 'manrope', label: settings.theme === 'terminal' ? 'Geist' : settings.theme === 'glitch' ? 'JetBrains Mono' : 'Manrope' },
								...FONTS
							]}
						/>
					</label>

					<label class="row">
						<span class="label">Grid density</span>
						<Select label="Grid density" name="gridSize" bind:value={settings.gridSize} options={GRID_SIZES} menuWidth={320} align="right" />
					</label>

					<label class="row">
						<span class="label">Default album sort</span>
						<Select label="Default album sort" name="defaultAlbumSort" bind:value={settings.defaultAlbumSort} options={ALBUM_SORTS} menuWidth={320} align="right" />
					</label>

					<label class="row switch">
						<span class="label">Show quality badge</span>
						<Switch name="showQualityBadge" bind:checked={settings.showQualityBadge} />
					</label>

					<!-- Terminal and Glitch have no room for an aurora. -->
					{#if settings.theme !== 'terminal' && settings.theme !== 'glitch'}
						<label class="row">
							<span class="label">Background</span>
							<Select label="Background" name="backdrop" bind:value={settings.backdrop} options={BACKDROPS} menuWidth={320} align="right" />
						</label>
						<label class="row">
							<span class="label">Background motion</span>
							<Select label="Background motion" name="aurora" bind:value={settings.aurora} options={AURORAS} menuWidth={320} align="right" />
						</label>
					{/if}
				</section>

				<section class="hh-card hh-glass group" id="playback" data-settings-tab="playback" hidden={shown !== 'playback'}>
					<div class="group-head">
						<h2>Playback</h2>
						<span class="scope hh-eyebrow">This account</span>
					</div>

					<label class="row">
						<span class="label">Track transitions</span>
						<Select label="Track transitions" name="transition" bind:value={settings.transition} options={TRANSITIONS} menuWidth={320} align="right" />
					</label>

					{#if settings.transition === 'crossfade'}
						<label class="row">
							<span class="label">
								Crossfade length
								{#if !player.rampsVolume && !processing.enabled}
									<span class="hint hh-muted">Not on this device: it changes tracks with a tight handoff.</span>
								{/if}
							</span>
							<span class="control range">
								<ElasticSlider
									swell={false}
									bind:value={settings.crossfadeSeconds}
									startingValue={1}
									maxValue={12}
									isStepped
									stepSize={1}
									valueText="{settings.crossfadeSeconds} seconds"
								/>
								<input type="hidden" name="crossfadeSeconds" value={settings.crossfadeSeconds} />
								<span class="hh-numeric">{settings.crossfadeSeconds}s</span>
							</span>
						</label>

						<label class="row switch">
							<span class="label">Crossfade within an album</span>
							<Switch name="crossfadeWithinAlbum" bind:checked={settings.crossfadeWithinAlbum} />
						</label>
					{:else}
						<input type="hidden" name="crossfadeSeconds" value={settings.crossfadeSeconds} />
						{#if settings.crossfadeWithinAlbum}
							<input type="hidden" name="crossfadeWithinAlbum" value="on" />
						{/if}
					{/if}

					<label class="row switch">
						<span class="label">Preload the next track</span>
						<Switch name="preloadNext" bind:checked={settings.preloadNext} />
					</label>

					<label class="row switch">
						<span class="label">Volume normalisation</span>
						<Switch name="normalizeVolume" bind:checked={settings.normalizeVolume} />
					</label>

					<label class="row switch">
						<span class="label">
							Report playback to {data.serverLabel}
						</span>
						<Switch name="reportPlayback" bind:checked={settings.reportPlayback} />
					</label>
				</section>

				<section class="hh-card hh-glass group" id="transcoding" data-settings-tab="playback" hidden={shown !== 'playback'}>
					<div class="group-head">
						<h2>Transcoding</h2>
						<span class="scope hh-eyebrow">This account</span>
					</div>

					<label class="row switch">
						<span class="label">Transcode audio</span>
						<Switch name="transcode" bind:checked={settings.transcode} />
					</label>

					<label class="row">
						<span class="label">Codec</span>
						<Select label="Codec" name="transcodeCodec" bind:value={settings.transcodeCodec} options={CODECS} menuWidth={320} align="right" />
					</label>

					<label class="row">
						<span class="label">Bitrate</span>
						<Select label="Bitrate"
							menuWidth={320}
							align="right"
							name="transcodeBitrateKbps"
							value={String(settings.transcodeBitrateKbps)}
							onchange={(kbps) => (settings.transcodeBitrateKbps = Number(kbps))}
							options={BITRATES}
						/>
					</label>
				</section>

			</form>

			{#if data.isAdmin && data.schemeEditor}
				<SchemeEditor schemes={data.schemeEditor.schemes} maxBytes={data.schemeEditor.maxBytes} hidden={shown !== 'appearance'} />
			{/if}

			<!--
				Kept in this browser, for the headphones or speakers it plays through, and
				applied as they are changed. Outside the save form; its inputs have no
				names either way.
			-->
			<section class="hh-card hh-glass group" id="this-browser" data-settings-tab="playback" hidden={shown !== 'playback'}>
				<div class="group-head">
					<h2>This browser</h2>
					<span class="scope hh-eyebrow">This device</span>
				</div>

				<label class="row switch">
					<span class="label">
						Process audio
						{#if player.processing && !processing.enabled}
							<span class="hint hh-muted">Switched off; this page keeps processing until it is loaded again.</span>
						{/if}
					</span>
					<Switch checked={processing.enabled} onchange={(on) => processing.setEnabled(on)} />
				</label>

				{#if discordOn !== null}
					<label class="row switch">
						<span class="label">Show what plays on Discord</span>
						<Switch checked={discordOn} onchange={(on) => void setDiscord(on)} />
					</label>
				{/if}

				{#if processing.enabled}
					<label class="row switch">
						<span class="label">Visualiser</span>
						<Switch checked={processing.visualiser} onchange={(on) => processing.setVisualiser(on)} />
					</label>

					<label class="row" class:set-aside={processing.bandsOff}>
						<span class="label">Equaliser</span>
						<Select label="Equaliser"
							menuWidth={320}
							align="right"
							disabled={processing.bandsOff}
							value={processing.preset ?? ''}
							onchange={(key) => processing.applyPreset(key)}
							options={[
								...(processing.preset === null ? [{ value: '', label: 'Custom' }] : []),
								...Object.entries(EQ_PRESETS).map(([key, preset]) => ({ value: key, label: preset.label }))
							]}
						/>
					</label>

					<div class="eq" class:set-aside={processing.bandsOff} role="group" aria-label="Equaliser bands">
						{#each EQ_FREQUENCIES as frequency, band (frequency)}
							<div class="band">
								<span class="hz hh-numeric">{bandLabel(frequency)}</span>
								<span class="band-slider">
									<ElasticSlider
										swell={false}
										value={processing.gains[band]}
										startingValue={-EQ_RANGE_DB}
										maxValue={EQ_RANGE_DB}
										isStepped
										stepSize={1}
										label="{bandLabel(frequency)}Hz, in dB"
										disabled={processing.bandsOff}
										onchange={(gain) => processing.setGain(band, gain)}
									/>
								</span>
								<span class="gain hh-numeric">{processing.gains[band] > 0 ? '+' : ''}{processing.gains[band]}</span>
							</div>
						{/each}
					</div>

					<div class="correction">
						<div class="label">
							Headphone correction
						</div>

						{#if processing.correction}
							{@const chosen = processing.correction}
							<p class="chosen">
								<span>
									<strong>{chosen.name}</strong>
									<span class="hh-muted">
										{chosen.source ? `${chosen.source} · ` : ''}{chosen.filters.length} filter{chosen.filters.length === 1 ? '' : 's'},
										preamp {signed(chosen.preamp)} dB
									</span>
								</span>
								<button class="hh-button" type="button" onclick={() => processing.setCorrection(null)}>Remove</button>
							</p>
						{/if}

						<div class="correction-actions">
							{#if data.autoeq}
								<!-- Enter in a search field would submit a form around it. -->
								<input
									class="hh-input"
									type="search"
									placeholder="Search headphones"
									aria-label="Search headphones"
									autocomplete="off"
									bind:value={headphoneQuery}
									oninput={searchHeadphones}
									onkeydown={(event) => event.key === 'Enter' && event.preventDefault()}
								/>
							{/if}
							<label class="hh-button import">
								<Icon name="plus" size={16} />
								Import ParametricEQ.txt
								<input
									class="hh-visually-hidden"
									type="file"
									accept=".txt,text/plain"
									onchange={(event) => void importCorrection(event.currentTarget)}
								/>
							</label>
						</div>

						{#if headphoneMatches}
							{#if headphoneMatches.length === 0}
								<p class="hh-muted note">No headphone by that name in the database.</p>
							{:else}
								<ul class="matches" aria-label="Headphones found">
									{#each headphoneMatches as match (match.id)}
										<li>
											<button type="button" disabled={correctionBusy} onclick={() => void chooseHeadphone(match)}>
												<span>{match.name}</span>
												<span class="hh-muted">{match.source}{match.rig ? ` on ${match.rig}` : ''}</span>
											</button>
										</li>
									{/each}
								</ul>
							{/if}
						{/if}
						{#if correctionError}<p class="note" role="alert">{correctionError}</p>{/if}
					</div>
				{/if}
			</section>

			<!-- Outside the save form: nothing here is posted with it. -->
			<section class="hh-card hh-glass group" id="home-page" data-settings-tab="appearance" hidden={shown !== 'appearance'}>
				<div class="group-head">
					<h2>Home page</h2>
				</div>

				<ol class="shelves">
					{#each listedShelves as shelf, at (shelf)}
						<li class="row switch shelf">
							<span class="label" id="shelf-{shelf}">{HOME_SHELF_NAMES[shelf]}</span>
							<span class="shelf-keys">
								<button
									class="hh-button step"
									type="button"
									id="shelf-{shelf}-up"
									aria-label="Move {HOME_SHELF_NAMES[shelf]} up"
									title="Move up"
									disabled={at === 0}
									onclick={() => void moveShelf(shelf, -1)}
								>
									<Icon name="chevron-up" size={16} />
								</button>
								<button
									class="hh-button step"
									type="button"
									id="shelf-{shelf}-down"
									aria-label="Move {HOME_SHELF_NAMES[shelf]} down"
									title="Move down"
									disabled={at === listedShelves.length - 1}
									onclick={() => void moveShelf(shelf, 1)}
								>
									<Icon name="chevron-down" size={16} />
								</button>
								<Switch
									label="Show {HOME_SHELF_NAMES[shelf]}"
									checked={!homeHidden.includes(shelf)}
									onchange={(on) => showShelf(shelf, on)}
								/>
							</span>
						</li>
					{/each}
				</ol>
			</section>

			<section class="hh-card hh-glass group" id="install" data-settings-tab="appearance" hidden={shown !== 'appearance'}>
				<div class="group-head">
					<h2>Install the app</h2>
				</div>

				{#if installer.installed}
					<p class="note">You are using the app.</p>
				{:else if appKind}
					<div class="install-ways">
						<!-- Another site: a new tab, told nothing about this one. -->
						<a class="hh-button" href={APP_RELEASES} target="_blank" rel="noopener noreferrer">
							<Icon name="download" size={16} />
							{appKind.action}
						</a>
						{#if installer.route === 'app-android' && installer.canPrompt}
							<button class="hh-button" type="button" disabled={installer.busy} onclick={() => void installer.install()}>
								Install from the browser
							</button>
						{/if}
					</div>
				{:else if installer.route === 'prompt'}
					<button class="hh-button" type="button" disabled={installer.busy} onclick={() => void installer.install()}>
						<Icon name="download" size={16} />
						Install {data.appName}
					</button>
				{:else if installer.route === 'safari-mac' || installer.route === 'safari-ios' || installer.route === 'edge'}
					<p class="note">{INSTALL_STEPS[installer.route]}</p>
				{:else}
					<p class="hh-muted note-inline">This browser does not install web apps.</p>
				{/if}
			</section>

			<section class="hh-card hh-glass group" id="session" data-settings-tab="account" hidden={shown !== 'account'}>
				<div class="group-head">
					<h2>Session &amp; security</h2>
				</div>

				<dl class="facts">
					<div>
						<dt>Signed in as</dt>
						<dd>{data.account.username}</dd>
					</div>
					<div>
						<dt>Music server</dt>
						<dd>{data.serverLabel}</dd>
					</div>
					<div>
						<dt>This session expires</dt>
						<dd>{expiry}</dd>
					</div>
				</dl>

				<!--
					Every browser signed in to this account, the most recently used first,
					with this one marked. Another can be signed out from here. This one
					signs out with the button below, which also clears its cookie.
				-->
				<h3 class="subhead">Signed in on</h3>

				{#if form && 'sessionError' in form && form.sessionError}
					<p class="hh-muted note-inline" role="alert">{form.sessionError}</p>
				{/if}

				<ul class="shares sessions" id="sessions-list">
					{#each listedSessions as entry (entry.handle)}
						<li class="session">
							<span class="share-text">
								<span class="share-title hh-truncate">
									{entry.device ?? 'Unknown browser'}
									{#if entry.current}<span class="this hh-eyebrow">This browser</span>{/if}
								</span>
								<span class="share-sub hh-truncate hh-muted">
									Signed in <span class="hh-numeric">{shortDate(entry.createdAt)}</span> · last used
									<span class="hh-numeric">{shortDate(entry.lastSeenAt)}</span>
								</span>
							</span>
							{#if !entry.current && !entry.endable}
								<!-- Signed in after this browser; see `endSessions` in auth.ts. A
								     greyed "Sign out from that browser" read as a button that did
								     not work, so this says why there is none. -->
								<span class="hh-muted later">Signed in after this browser.</span>
							{:else if !entry.current}
								<form
									method="POST"
									action="?/endSession"
									use:enhance={() => {
										ending = entry.handle;
										return async ({ update }) => {
											await update({ reset: false });
											await refreshAll();
											ending = null;
										};
									}}
								>
									<input type="hidden" name="handle" value={entry.handle} />
									<button
										class="hh-button danger withdraw"
										type="submit"
										disabled={ending === entry.handle}
										aria-label="Sign out {entry.device ?? 'the unknown browser'}, last used {shortDate(entry.lastSeenAt)}"
									>
										{ending === entry.handle ? 'Signing out…' : 'Sign out'}
									</button>
								</form>
							{/if}
						</li>
					{/each}
				</ul>

				<div class="session-actions">
					{#if data.sessions.length > SESSIONS_SHOWN}
						<button
							class="hh-button"
							type="button"
							aria-expanded={showAllSessions}
							aria-controls="sessions-list"
							onclick={() => (showAllSessions = !showAllSessions)}
						>
							{showAllSessions ? 'Show fewer' : `Show all ${data.sessions.length}`}
						</button>
					{/if}
					<form method="POST" action="/logout">
						<button class="hh-button danger" type="submit">
							<Icon name="logout" size={16} />
							Sign out
						</button>
					</form>
					{#if endableSessions > 0}
						<form
							method="POST"
							action="?/endOtherSessions"
							use:enhance={() => {
								ending = 'others';
								return async ({ update }) => {
									await update({ reset: false });
									await refreshAll();
									ending = null;
								};
							}}
						>
							<button class="hh-button danger" type="submit" disabled={ending === 'others'}>
								{ending === 'others'
									? 'Signing out…'
									: `Sign out everywhere else (${endableSessions})`}
							</button>
						</form>
					{/if}
				</div>
			</section>

			<!-- The account's second factors; see `twofactor.ts`. Mounted while shown,
			     since it reads them from the server when it starts. -->
			<section class="hh-card hh-glass group" id="security" data-settings-tab="security" hidden={shown !== 'security'}>
				<div class="group-head">
					<h2>Two-step sign-in</h2>
				</div>
				{#if shown === 'security'}
					<SecuritySettings serverLabel={data.serverLabel} admin={data.twoFactorAdmin} />
				{/if}
			</section>

			<!-- Only where the music server keeps more than one library (issue #365). -->
			{#await data.libraries then libraries}
				{#if libraries && libraries.length > 1}
					<section class="hh-card hh-glass group" id="libraries" data-settings-tab="account" hidden={shown !== 'account'}>
						<div class="group-head">
							<h2>Libraries</h2>
						</div>
						{#each libraries as library (library.id)}
							<label class="row switch">
								<span class="label">{library.name}</span>
								<Switch
									checked={browsesLibrary(library.id)}
									disabled={browsesLibrary(library.id) && chosenLibraries.length === 1}
									onchange={(on) => void setLibrary(library.id, on, libraries)}
								/>
							</label>
						{/each}
					</section>
				{/if}
			{/await}

			<!-- Only where the operator has left it on; see `HEDDOHON_LISTENERS`. -->
			{#if profile}
				<section class="hh-card hh-glass group" id="listening" data-settings-tab="account" hidden={shown !== 'account'}>
					<div class="group-head">
						<h2>Listening now</h2>
					</div>

					{#if listeners.error}
						<p class="hh-muted note-inline" role="alert">{listeners.error}</p>
					{/if}

					<label class="row switch">
						<span class="label">Show others what I play</span>
						<Switch
							checked={profile.shown}
							disabled={profileBusy}
							onchange={(shown) => void saveProfile(() => listeners.save({ shown }))}
						/>
					</label>

					<!-- Only with the Navidrome plugin, which is what hears of the other apps. -->
					{#if data.plugin}
						<label class="row switch">
							<span class="label">Include what I play in other apps</span>
							<Switch checked={listeningOtherApps} onchange={(on) => void showOtherApps(on)} />
						</label>
					{/if}

					<div class="row">
						<label class="label" for="profile-name">
							Display name
						</label>
						<form class="profile-name" onsubmit={saveName}>
							<input
								id="profile-name"
								class="hh-input"
								type="text"
								bind:value={profileName}
								maxlength="32"
								autocomplete="nickname"
								spellcheck="false"
								placeholder={data.account.username}
							/>
							<button class="hh-button" type="submit" disabled={profileBusy || profileName.trim() === (profile.name ?? '')}>
								Save
							</button>
						</form>
					</div>

					<div class="row">
						<span class="label">Picture</span>
						<div class="profile-picture">
							<Avatar
								name={profile.name ?? data.account.username}
								src={avatarUrl(profile.id, profile.avatar)}
								size={3.5}
							/>
							<input
								bind:this={pictureInput}
								type="file"
								accept="image/*"
								hidden
								aria-label="Picture file"
								onchange={(event) => choosePicture(event.currentTarget)}
							/>
							<button class="hh-button" type="button" disabled={profileBusy} onclick={() => pictureInput?.click()}>
								{profile.avatar ? 'Change' : 'Choose a picture'}
							</button>
							{#if profile.avatar}
								<button
									class="hh-button danger"
									type="button"
									disabled={profileBusy}
									onclick={() => saveProfile(() => listeners.removePicture())}
								>
									Remove
								</button>
							{/if}
						</div>
					</div>
				</section>
			{/if}

			<!-- Only where the music server can link at least one service: Navidrome,
			     with Last.fm or ListenBrainz turned on. -->
			{#await data.scrobblerLinks then links}
				{#if links && (links.lastfm.available || links.listenbrainz.available)}
					<section class="hh-card hh-glass group" id="scrobbling" data-settings-tab="connections" hidden={shown !== 'connections'}>
						<div class="group-head">
							<h2>Scrobbling</h2>
						</div>

						{#if lastfmNotice}
							<p class="hh-muted note-inline" role="status">{lastfmNotice}</p>
						{/if}
						{#if form && 'scrobblerError' in form && form.scrobblerError}
							<p class="hh-muted note-inline" role="alert">{form.scrobblerError}</p>
						{/if}

						{#if links.lastfm.available}
							<div class="row switch">
								<span class="label">Last.fm</span>
								{#if links.lastfm.linked}
									<form method="POST" action="?/unlinkScrobbler" use:enhance={refreshAfter('lastfm')}>
										<input type="hidden" name="service" value="lastfm" />
										<button class="hh-button danger" type="submit" disabled={linking === 'lastfm'}>
											{linking === 'lastfm' ? 'Unlinking…' : 'Unlink'}
										</button>
									</form>
								{:else}
									<form method="POST" action="?/startLastfm" use:enhance={toLastfm}>
										<button class="hh-button" type="submit" disabled={linking === 'lastfm'}>
											{linking === 'lastfm' ? 'Opening last.fm…' : 'Link on last.fm'}
										</button>
									</form>
								{/if}
							</div>
						{/if}

						{#if links.listenbrainz.available}
							<div class="row switch">
								<span class="label">ListenBrainz</span>
								{#if links.listenbrainz.linked}
									<form method="POST" action="?/unlinkScrobbler" use:enhance={refreshAfter('listenbrainz')}>
										<input type="hidden" name="service" value="listenbrainz" />
										<button class="hh-button danger" type="submit" disabled={linking === 'listenbrainz'}>
											{linking === 'listenbrainz' ? 'Unlinking…' : 'Unlink'}
										</button>
									</form>
								{/if}
							</div>
							{#if !links.listenbrainz.linked}
								<form
									class="token-row"
									method="POST"
									action="?/linkListenBrainz"
									use:enhance={refreshAfter('listenbrainz')}
								>
									<input
										class="hh-input"
										type="password"
										name="token"
										required
										maxlength="128"
										autocomplete="off"
										spellcheck="false"
										aria-label="ListenBrainz user token"
										placeholder="ListenBrainz user token"
									/>
									<button class="hh-button" type="submit" disabled={linking === 'listenbrainz'}>
										{linking === 'listenbrainz' ? 'Linking…' : 'Link'}
									</button>
								</form>
							{/if}
						{/if}

					</section>
				{/if}
			{/await}

			<!-- Only where the operator has turned one of them on; see `integrations.ts`. -->
			{#if data.integrations.offered.discord || data.integrations.offered.listenbrainz}
				<section class="hh-card hh-glass group" id="activity" data-settings-tab="connections" hidden={shown !== 'connections'}>
					<div class="group-head">
						<h2>Your plays, elsewhere</h2>
					</div>

					{#if form && 'integrationError' in form && form.integrationError}
						<p class="hh-muted note-inline" role="alert">{form.integrationError}</p>
					{/if}

					{#if data.integrations.offered.discord}
						{@const name = data.integrations.linked.discord}
						<div class="row switch">
							<span class="label">
								Discord channel
								{#if name}<span class="hint hh-muted">{name}</span>{/if}
							</span>
							{#if name}
								<form method="POST" action="?/unlinkIntegration" use:enhance={integrationSubmit('discord')}>
									<input type="hidden" name="kind" value="discord" />
									<button class="hh-button danger" type="submit" disabled={integrating === 'discord'}>
										{integrating === 'discord' ? 'Unlinking…' : 'Unlink'}
									</button>
								</form>
							{/if}
						</div>
						{#if !name}
							<form class="token-row" method="POST" action="?/linkIntegration" use:enhance={integrationSubmit('discord')}>
								<input type="hidden" name="kind" value="discord" />
								<input
									class="hh-input"
									type="password"
									name="value"
									required
									maxlength="300"
									autocomplete="off"
									spellcheck="false"
									aria-label="Discord webhook address"
									placeholder="https://discord.com/api/webhooks/…"
								/>
								<button class="hh-button" type="submit" disabled={integrating === 'discord'}>
									{integrating === 'discord' ? 'Linking…' : 'Link'}
								</button>
							</form>
						{/if}
					{/if}

					{#if data.integrations.offered.listenbrainz}
						{@const user = data.integrations.linked.listenbrainz}
						<div class="row switch">
							<span class="label">
								ListenBrainz
								{#if user}<span class="hint hh-muted">{user}</span>{/if}
							</span>
							{#if user}
								<form method="POST" action="?/unlinkIntegration" use:enhance={integrationSubmit('listenbrainz')}>
									<input type="hidden" name="kind" value="listenbrainz" />
									<button class="hh-button danger" type="submit" disabled={integrating === 'listenbrainz'}>
										{integrating === 'listenbrainz' ? 'Unlinking…' : 'Unlink'}
									</button>
								</form>
							{/if}
						</div>
						{#if !user}
							<form class="token-row" method="POST" action="?/linkIntegration" use:enhance={integrationSubmit('listenbrainz')}>
								<input type="hidden" name="kind" value="listenbrainz" />
								<input
									class="hh-input"
									type="password"
									name="value"
									required
									maxlength="128"
									autocomplete="off"
									spellcheck="false"
									aria-label="ListenBrainz user token"
									placeholder="ListenBrainz user token"
								/>
								<button class="hh-button" type="submit" disabled={integrating === 'listenbrainz'}>
									{integrating === 'listenbrainz' ? 'Linking…' : 'Link'}
								</button>
							</form>
						{/if}
					{/if}

				</section>
			{/if}

			{#if data.nowPlaying}
				{@const madeLink = form && 'nowPlayingToken' in form ? form.nowPlayingToken : null}
				<section class="hh-card hh-glass group" id="now-playing" data-settings-tab="account" hidden={shown !== 'account'}>
					<div class="group-head">
						<h2>Now-playing link</h2>
					</div>
					{#if madeLink}
						<div class="made-token" role="status">
							<p>Shown this once.</p>
							<input
								class="hh-input secret"
								readonly
								value={`${page.url.origin}/now/${madeLink}`}
								aria-label="The now-playing page"
								onfocus={(event) => event.currentTarget.select()}
							/>
							<input
								class="hh-input secret"
								readonly
								value={`${page.url.origin}/api/now-playing/${madeLink}`}
								aria-label="The now-playing JSON"
								onfocus={(event) => event.currentTarget.select()}
							/>
						</div>
					{:else if data.nowPlaying.madeAt}
						<p class="hh-muted note-inline">Link made {new Date(data.nowPlaying.madeAt).toLocaleDateString()}.</p>
					{/if}
					<div class="history-links">
						<form method="POST" action="?/makeNowPlaying" use:enhance={() => async ({ update }) => update({ reset: false })}>
							<button class="hh-button" type="submit">
								<Icon name="link" size={16} />
								{data.nowPlaying.madeAt || madeLink ? 'Make a new link' : 'Make a link'}
							</button>
						</form>
						{#if data.nowPlaying.madeAt || madeLink}
							<form method="POST" action="?/withdrawNowPlaying" use:enhance={() => async ({ update }) => update({ reset: false })}>
								<button class="hh-button danger" type="submit">Withdraw the link</button>
							</form>
						{/if}
					</div>
					{#if form && 'nowPlayingError' in form && form.nowPlayingError}
						<p class="hh-muted note-inline" role="alert">{form.nowPlayingError}</p>
					{:else if form && 'nowPlayingWithdrawn' in form && form.nowPlayingWithdrawn}
						<p class="hh-muted note-inline" role="status">Withdrawn. The link no longer works.</p>
					{/if}
				</section>
			{/if}

			{#if data.mcp}
				{@const mcp = data.mcp}
				{@const made = form && 'mcpToken' in form ? form.mcpToken : null}
				{#if mcp.admin}
					<section class="hh-card hh-glass group" id="assistants-server" data-settings-tab="ai" hidden={shown !== 'ai'}>
						<div class="group-head">
							<h2>AI assistants on this server</h2>
						</div>
						<form
							method="POST"
							action="?/saveMcp"
							use:enhance={() => {
								mcpBusy = 'switch';
								return async ({ update }) => {
									await update({ reset: false });
									await refreshAll();
									mcpBusy = null;
								};
							}}
						>
							<label class="row switch">
								<span class="label">
									Allow AI assistants (MCP)
									{#if mcp.admin.fromEnvironment}
										<span class="hint hh-muted">Set by HEDDOHON_MCP in the environment.</span>
									{/if}
								</span>
								<Switch name="mcp" checked={mcp.on} disabled={mcp.admin.fromEnvironment} />
							</label>
							{#if form && 'mcpSwitchError' in form && form.mcpSwitchError}
								<p class="hh-muted note-inline" role="alert">{form.mcpSwitchError}</p>
							{:else if form && 'mcpSaved' in form && form.mcpSaved}
								<p class="hh-muted note-inline" role="status">Saved.</p>
							{/if}
							{#if !mcp.admin.fromEnvironment}
								<button class="hh-button" type="submit" disabled={mcpBusy === 'switch'}>
									{mcpBusy === 'switch' ? 'Saving…' : 'Save'}
								</button>
							{/if}
						</form>
					</section>
				{/if}

				{#if mcp.on || mcp.tokens.length > 0}
					<section class="hh-card hh-glass group" id="assistants" data-settings-tab="ai" hidden={shown !== 'ai'}>
						<div class="group-head">
							<h2>AI assistants</h2>
						</div>

						{#if !mcp.on}
							<p class="hh-muted note-inline">
								AI assistants are turned off on this server.
							</p>
						{/if}

						{#if form && 'mcpError' in form && form.mcpError}
							<p class="hh-muted note-inline" role="alert">{form.mcpError}</p>
						{/if}

						{#if made}
							<div class="made-token" role="status">
								<p>“{made.name}”, shown this once.</p>
								<input
									class="hh-input secret"
									readonly
									value={made.token}
									aria-label="The new token"
									onfocus={(event) => event.currentTarget.select()}
								/>
								<textarea
									class="hh-input secret"
									readonly
									rows="3"
									aria-label="The command that adds it to Claude Code"
									onfocus={(event) => event.currentTarget.select()}
									value={`claude mcp add --transport http heddohon ${mcp.endpoint} --header "Authorization: Bearer ${made.token}"`}
								></textarea>
								<!-- The address, for a client other than Claude Code. -->
								<input
									class="hh-input secret"
									readonly
									value={mcp.endpoint}
									aria-label="The endpoint"
									onfocus={(event) => event.currentTarget.select()}
								/>
							</div>
						{/if}

						{#if mcp.on && mcp.tokens.length < mcp.max}
							<form method="POST" action="?/makeMcpToken" use:enhance={mcpSubmit('make')}>
								<div class="token-row">
									<input
										class="hh-input"
										name="name"
										maxlength={mcp.maxName}
										autocomplete="off"
										aria-label="What the token is for"
										placeholder="Claude Code on my laptop"
									/>
									<button class="hh-button" type="submit" disabled={mcpBusy === 'make'}>
										{mcpBusy === 'make' ? 'Making…' : 'Make a token'}
									</button>
								</div>
								<label class="row switch">
									<span class="label">May change the library</span>
									<Switch name="writes" checked />
								</label>
							</form>
						{/if}

						{#if mcp.tokens.length > 0}
							<ul class="shares">
								{#each mcp.tokens as token (token.id)}
									<li class="share assistant">
										<span class="share-text">
											<span class="share-title hh-truncate">{token.name}</span>
											<span class="share-sub hh-truncate hh-muted">
												{token.writes ? 'Reads and changes' : 'Reads only'} · made
												<span class="hh-numeric">{shortDate(token.createdAt)}</span> ·
												{#if token.lastUsedAt}last used <span class="hh-numeric">{shortDate(token.lastUsedAt)}</span>{:else}not used yet{/if}
											</span>
										</span>
										<form method="POST" action="?/withdrawMcpToken" use:enhance={mcpSubmit(token.id)}>
											<input type="hidden" name="id" value={token.id} />
											<button
												class="hh-button danger withdraw"
												type="submit"
												disabled={mcpBusy === token.id}
												aria-label="Withdraw the token {token.name}"
											>
												{mcpBusy === token.id ? 'Withdrawing…' : 'Withdraw'}
											</button>
										</form>
									</li>
								{/each}
							</ul>
						{/if}

					</section>
				{/if}
			{/if}

			<!-- Kept while sharing is off if the account still has links, so they can
			     be withdrawn before the operator turns it back on. -->
			{#if data.sharing || data.shares.length > 0}
			<section class="hh-card hh-glass group" id="sharing" data-settings-tab="sharing" hidden={shown !== 'sharing'}>
				<div class="group-head">
					<h2>Shared links</h2>
				</div>

				{#if !data.sharing}
					<p class="hh-muted note-inline">
						Sharing is turned off on this server.
					</p>
				{/if}

				{#if form && 'shareError' in form && form.shareError}
					<p class="hh-muted note-inline" role="alert">{form.shareError}</p>
				{/if}

				{#if data.shares.length === 0}
					<p class="hh-muted empty">No live links.</p>
				{:else}
					<ul class="shares">
						{#each data.shares as share (share.id)}
							<li class="share">
								<span class="share-art">
									<Cover coverArt={share.item?.coverArt} size={96} alt="" radius="var(--r-sm)" />
								</span>
								<span class="share-text">
									<span class="share-title hh-truncate">
										{share.item?.title ?? `${share.kind === 'album' ? 'An album' : `A ${share.kind}`} your server no longer returns`}
									</span>
									<span class="share-sub hh-truncate hh-muted">
										{share.kind === 'song' ? 'Song' : share.kind === 'album' ? 'Album' : 'Playlist'} ·
										{#if share.item?.subtitle}{share.item.subtitle} · {/if}until
										<span class="hh-numeric">{shortDate(share.expiresAt)}</span> ·
										{#if share.plays > 0 && share.lastPlayedAt !== null}
											<span class="hh-numeric">{share.plays}</span>
											{share.plays === 1 ? 'play' : 'plays'}, last <span class="hh-numeric">{shortDate(share.lastPlayedAt)}</span>
										{:else}
											not played
										{/if}
									</span>
								</span>
								<form
									method="POST"
									action="?/revokeShare"
									use:enhance={() => {
										withdrawing = share.id;
										return async ({ update }) => {
											await update({ reset: false });
											await refreshAll();
											withdrawing = null;
										};
									}}
								>
									<input type="hidden" name="id" value={share.id} />
									<button
										class="hh-button danger withdraw"
										type="submit"
										disabled={withdrawing === share.id}
										aria-label="Withdraw the link to {share.item?.title ?? `this ${share.kind}`}"
									>
										{withdrawing === share.id ? 'Withdrawing…' : 'Withdraw'}
									</button>
								</form>
							</li>
						{/each}
					</ul>
				{/if}

				{#if data.shares.length > 1}
					<form
						method="POST"
						action="?/revokeAllShares"
						use:enhance={() => {
							withdrawing = 'all';
							return async ({ update }) => {
								await update({ reset: false });
								await refreshAll();
								withdrawing = null;
							};
						}}
					>
						<button class="hh-button danger" type="submit" disabled={withdrawing === 'all'}>
							<Icon name="trash" size={16} />
							{withdrawing === 'all' ? 'Withdrawing…' : `Withdraw all ${data.shares.length} links`}
						</button>
					</form>
				{/if}
			</section>
			{/if}

			<section class="hh-card hh-glass group" id="cover-cache" data-settings-tab="storage" hidden={shown !== 'storage'}>
				<div class="group-head">
					<h2>Cover cache</h2>
				</div>

				<dl class="facts">
					<div>
						<dt>Held</dt>
						<dd class="hh-numeric">
							{#if cache.bytes === null}
								Off
							{:else}
								{formatSize(cache.bytes)} in {cache.files} file{cache.files === 1 ? '' : 's'}
							{/if}
						</dd>
					</div>
					<div>
						<dt>Limit</dt>
						<dd class="hh-numeric">
							{cache.limitBytes > 0 ? formatSize(cache.limitBytes) : 'Caching disabled'}
						</dd>
					</div>
					<div>
						<dt>Shared with</dt>
						<dd>Everyone signed in to {data.serverLabel || 'the music server'}</dd>
					</div>
				</dl>

				<!--
					The cache is keyed by the music server's cover id, with no account in
					the key, so there is one copy of each cover for everyone. Any account
					may clear it: a clear costs each cover being fetched upstream once
					more.
				-->

				{#if cache.limitBytes > 0}
					<form
						method="POST"
						action="?/clearCovers"
						use:enhance={() => {
							clearing = true;
							return async ({ update }) => {
								await update({ reset: false });
								// The loader reports the held size, so the figures above only
								// follow the clear once it has re-run.
								await refreshAll();
								clearing = false;
							};
						}}
					>
						<button class="hh-button" type="submit" disabled={clearing}>
							<Icon name="trash" size={16} />
							{clearing ? 'Clearing…' : 'Clear cover cache'}
						</button>
					</form>
				{/if}

				<!--
					Offered to an account the music server lists as an administrator, and
					refused to any other by the server: this has the music server render
					every cover in the library.
				-->
				{#if cache.limitBytes > 0 && data.isAdmin}
					<h3 class="subhead">Cache every cover</h3>
					<label class="row switch">
						<span class="label">Keep it filled</span>
						<Switch bind:checked={daily} onchange={saveDaily} />
					</label>
					{#if filling}
						<div class="fill">
							<progress
								aria-label="Covers cached"
								max={fill.state === 'running' ? fill.total : undefined}
								value={fill.state === 'running' ? fill.done : undefined}
							></progress>
							<span class="hh-muted hh-numeric">
								{fill.state === 'listing'
									? 'Reading the library…'
									: `${fill.done.toLocaleString()} of ${fill.total.toLocaleString()}`}
							</span>
						</div>
						<button class="hh-button" type="button" onclick={() => fillRequest('DELETE')}>
							<Icon name="close" size={16} />
							Stop
						</button>
					{:else}
						<button class="hh-button" type="button" onclick={() => fillRequest('POST')}>
							<Icon name="download" size={16} />
							Cache every cover
						</button>
						{#if fillError}
							<p class="hh-muted note-inline" role="alert">{fillError}</p>
						{:else if fillSummary}
							<p class="hh-muted note-inline" role="status">{fillSummary}</p>
						{/if}
					{/if}
				{/if}
			</section>

			<!--
				Offered to an account the music server lists as an administrator, and
				refused to any other by the server: the archive holds every account's
				rows.
			-->
			{#if data.isAdmin && data.server}
				{@const server = data.server}
				<section class="hh-card hh-glass group" id="backup" data-settings-tab="storage" hidden={shown !== 'storage'}>
					<div class="group-head">
						<h2>Database backup</h2>
					</div>

					<p class="hh-muted note-inline">Opens only with this server's HEDDOHON_SECRET, which is not in it.</p>
					<button class="hh-button" type="button" onclick={downloadBackup} disabled={backingUp}>
						<Icon name="download" size={16} />
						{backingUp ? 'Making the backup…' : 'Download a backup'}
					</button>
					{#if backupError}
						<p class="hh-muted note-inline" role="alert">{backupError}</p>
					{:else if backupDone}
						<p class="hh-muted note-inline" role="status">{backupDone}</p>
					{/if}

					<h3 class="subhead">Scheduled backups</h3>
					<form
						method="POST"
						action="?/saveBackup"
						use:enhance={() =>
							async ({ update }) => {
								await update({ reset: false });
							}}
					>
						<label class="row">
							<span class="label">Hours between backups (0 is off)</span>
							{#if server.fromEnvironment.backupHours}
								<span class="hh-muted control">Set by HEDDOHON_BACKUP_HOURS in the environment.</span>
							{:else}
								<input
									class="hh-input control"
									name="backupHours"
									type="number"
									min="0"
									max={server.maxBackupHours}
									step="1"
									inputmode="numeric"
									required
									value={server.backupHours}
								/>
							{/if}
						</label>

						<label class="row">
							<span class="label">Backups kept</span>
							{#if server.fromEnvironment.backupKeep}
								<span class="hh-muted control">Set by HEDDOHON_BACKUP_KEEP in the environment.</span>
							{:else}
								<input
									class="hh-input control"
									name="backupKeep"
									type="number"
									min="1"
									max={server.maxBackupKeep}
									step="1"
									inputmode="numeric"
									required
									value={server.backupKeep}
								/>
							{/if}
						</label>

						{#if form && 'backupError' in form && form.backupError}
							<p class="hh-muted note-inline" role="alert">{form.backupError}</p>
						{:else if form && 'backupSaved' in form && form.backupSaved}
							<p class="hh-muted note-inline" role="status">Saved.</p>
						{/if}
						{#if !(server.fromEnvironment.backupHours && server.fromEnvironment.backupKeep)}
							<button class="hh-button" type="submit">Save</button>
						{/if}
					</form>
				</section>
			{/if}

			{#if report}
				<section class="hh-card hh-glass group" id="library-report" data-settings-tab="storage" hidden={shown !== 'storage'}>
					<div class="group-head">
						<h2>Library report</h2>
					</div>

					{#if report.state === 'running'}
						<p class="hh-muted note-inline" role="status">Reading the library: {report.tracks.toLocaleString()} tracks so far.</p>
					{:else}
						<button class="hh-button" type="button" onclick={() => reportRequest('POST')}>
							{report.state === 'done' ? 'Make it again' : 'Make a report'}
						</button>
					{/if}
					{#if reportError}
						<p class="hh-muted note-inline" role="alert">{reportError}</p>
					{:else if report.state === 'failed'}
						<p class="hh-muted note-inline" role="alert">{report.detail}</p>
					{/if}

					{#if report.state === 'done'}
						{@const r = report.report}
						{#if r.tracks === 0}
							<p class="hh-muted note-inline">The music server listed no tracks.</p>
						{:else}
							<dl class="report-figures hh-numeric">
								<div><dt>Tracks</dt><dd>{r.tracks.toLocaleString()}</dd></div>
								<div><dt>Albums</dt><dd>{r.albums.toLocaleString()}</dd></div>
								<div><dt>Artists</dt><dd>{r.artists.toLocaleString()}</dd></div>
								<div><dt>Length</dt><dd>{formatLongDuration(r.seconds)}</dd></div>
								<div><dt>Size</dt><dd>{formatBytes(r.bytes)}</dd></div>
								<div><dt>Lossless</dt><dd>{percent(r.lossless, r.tracks)}</dd></div>
								<div><dt>Hi-res</dt><dd>{percent(r.hiRes, r.tracks)}</dd></div>
							</dl>

							<div class="report-tables">
								<table>
									<caption>Formats</caption>
									<thead><tr><th scope="col">Format</th><th scope="col">Tracks</th><th scope="col">Size</th></tr></thead>
									<tbody>
										{#each r.formats as entry (entry.format)}
											<tr><td>{entry.format}</td><td class="hh-numeric">{entry.tracks.toLocaleString()}</td><td class="hh-numeric">{formatBytes(entry.bytes)}</td></tr>
										{/each}
									</tbody>
								</table>
								{#if r.resolutions.length > 0}
									<table>
										<caption>Lossless, by resolution</caption>
										<thead><tr><th scope="col">Resolution</th><th scope="col">Tracks</th></tr></thead>
										<tbody>
											{#each r.resolutions as entry (entry.label)}
												<tr><td>{entry.label}</td><td class="hh-numeric">{entry.tracks.toLocaleString()}</td></tr>
											{/each}
										</tbody>
									</table>
								{/if}
							</div>

							<ul class="report-lacks hh-numeric">
								<li>{r.withoutReplayGain.toLocaleString()} tracks without ReplayGain</li>
								<li>{r.withoutGenre.toLocaleString()} without a genre</li>
								<li>{r.withoutYear.toLocaleString()} without a year</li>
							</ul>

							{#if r.mixedCount > 0}
								<details>
									<summary>{r.mixedCount === 1 ? "1 album" : `${r.mixedCount.toLocaleString()} albums`} in more than one format{r.mixedCount > r.mixed.length ? `, the first ${r.mixed.length}` : ''}</summary>
									<ul class="report-list">
										{#each r.mixed as album (album.id)}
											<li><a href="/albums/{album.id}">{album.name}</a><span class="hh-muted"> · {album.artist ?? 'Unknown artist'} · {album.formats.join(', ')}</span></li>
										{/each}
									</ul>
								</details>
							{/if}
							{#if r.duplicateCount > 0}
								<details>
									<summary>{r.duplicateCount === 1 ? "1 album" : `${r.duplicateCount.toLocaleString()} albums`} held more than once{r.duplicateCount > r.duplicates.length ? `, the first ${r.duplicates.length}` : ''}</summary>
									<ul class="report-list">
										{#each r.duplicates as group, index (index)}
											<li>
												{group.name}<span class="hh-muted"> · {group.artist ?? 'Unknown artist'}:</span>
												{#each group.albums as album, i (album.id)}{i > 0 ? ', ' : ' '}<a href="/albums/{album.id}">{album.formats.join('/')} ({album.tracks})</a>{/each}
											</li>
										{/each}
									</ul>
								</details>
							{/if}
							{#if r.withoutReplayGainAlbums.length > 0}
								<details>
									<summary>Albums with tracks without ReplayGain{r.withoutReplayGainAlbums.length >= 50 ? ', the first 50' : ''}</summary>
									<ul class="report-list">
										{#each r.withoutReplayGainAlbums as album (album.id)}
											<li><a href="/albums/{album.id}">{album.name}</a><span class="hh-muted"> · {album.artist ?? 'Unknown artist'}</span></li>
										{/each}
									</ul>
								</details>
							{/if}
						{/if}
					{/if}
				</section>
			{/if}

			<!--
				The two values of the deployment an administrator can change from here.
				Everything else about it is in its environment.
			-->
			{#if data.server}
				{@const server = data.server}
				<section class="hh-card hh-glass group" id="server" data-settings-tab="storage" hidden={shown !== 'storage'}>
					<div class="group-head">
						<h2>This server</h2>
						<span class="scope hh-eyebrow">Server</span>
					</div>

					<form
						method="POST"
						action="?/saveServer"
						use:enhance={() =>
							async ({ update }) => {
								await update({ reset: false });
							}}
					>
						<label class="row">
							<span class="label">Addresses</span>
							{#if server.fromEnvironment.origin}
								<span class="hh-muted control">Set by ORIGIN in the environment.</span>
							{:else}
								<textarea
									class="hh-input control addresses"
									name="origins"
									rows={Math.max(2, server.origins.length + 1)}
									spellcheck="false"
									autocomplete="off"
									placeholder="http://192.168.1.10:3000">{server.origins.join('\n')}</textarea>
							{/if}
						</label>

						{#if server.withoutSecure.length > 0}
							<div class="plain-http" role="note">
								<strong>Sign-in on plain http.</strong>
								On {server.withoutSecure.join(' and ')} the sign-in cookie is sent without
								<code>Secure</code>, since a browser does not send a <code>Secure</code> cookie back over
								<code>http://</code>. Anyone who can read that network's traffic can read the cookie, and the
								password as it is typed. Use an <code>https://</code> address where there is one. Setting
								<code>HEDDOHON_COOKIE_SECURE=true</code> in the environment ends this, and sign-in on
								{server.withoutSecure.length === 1 ? 'that address' : 'those addresses'} with it.
							</div>
						{/if}

						<label class="row">
							<span class="label">Cover cache size (MB)</span>
							{#if server.fromEnvironment.coverCache}
								<span class="hh-muted control">
									{server.coverCacheMb.toLocaleString()} MB, set by HEDDOHON_COVER_CACHE_MB in the environment.
								</span>
							{:else}
								<input
									class="hh-input control"
									name="coverCacheMb"
									type="number"
									min="0"
									max={server.maxCoverCacheMb}
									step="1"
									inputmode="numeric"
									value={server.coverCacheMb}
								/>
							{/if}
						</label>

						{#if form && 'serverError' in form && form.serverError}
							<p class="hh-muted note-inline" role="alert">{form.serverError}</p>
						{:else if form && 'serverSaved' in form && form.serverSaved}
							<p class="hh-muted note-inline" role="status">Saved.</p>
						{/if}
						{#if !(server.fromEnvironment.origin && server.fromEnvironment.coverCache)}
							<button class="hh-button" type="submit">Save</button>
						{/if}
					</form>
				</section>
			{/if}

			{#if data.features}
				<section class="hh-card hh-glass group" id="features" data-settings-tab="storage" hidden={shown !== 'storage'}>
					<div class="group-head">
						<h2>Features</h2>
						<span class="scope hh-eyebrow">Server</span>
					</div>
					<form
						method="POST"
						action="?/saveFeatures"
						use:enhance={() => {
							featuresBusy = true;
							return async ({ update }) => {
								await update({ reset: false });
								await refreshAll();
								featuresBusy = false;
							};
						}}
					>
						{#each data.features as feature (feature.id)}
							<label class="row switch">
								<span class="label">
									{feature.title}
									{#if feature.fromEnvironment}
										<span class="hint hh-muted">Set by {feature.variable} in the environment.</span>
									{/if}
								</span>
								<Switch name={feature.id} checked={feature.on} disabled={feature.fromEnvironment} />
							</label>
						{/each}
						{#if form && 'featuresError' in form && form.featuresError}
							<p class="hh-muted note-inline" role="alert">{form.featuresError}</p>
						{:else if form && 'featuresSaved' in form && form.featuresSaved}
							<p class="hh-muted note-inline" role="status">Saved.</p>
						{/if}
						<button class="hh-button" type="submit" disabled={featuresBusy}>{featuresBusy ? 'Saving…' : 'Save'}</button>
					</form>
				</section>
			{/if}

			{#if data.analysis}
				<!-- What the job is doing, and its controls. Mounted while shown, since it asks the server every 5 seconds. -->
				<section class="hh-card hh-glass group" id="analysis" data-settings-tab="analysis" hidden={shown !== 'analysis'}>
					<div class="group-head">
						<h2>Sound analysis</h2>
						<span class="scope hh-eyebrow">Server</span>
					</div>
					{#if shown === 'analysis'}
						<AnalysisSettings on={data.analysis.on} fromEnvironment={data.analysis.fromEnvironment} />
					{/if}
				</section>
			{/if}

			{#if data.analysis?.on}
				<!--
					The account sound analysis reads the library as (`analysis/account.ts`).
					Its password goes to the server once and is not shown again.
				-->
				<section class="hh-card hh-glass group" id="analysis-account" data-settings-tab="analysis" hidden={shown !== 'analysis'}>
					<div class="group-head">
						<h2>Account</h2>
					</div>
					{#if data.analysis.account}
						<div class="row">
							<span class="label">Reads the library as</span>
							<span class="hh-numeric">{data.analysis.account.username}</span>
						</div>
						<div class="row">
							<span class="label">Named by</span>
							<span>{data.analysis.account.savedBy}, {new Date(data.analysis.account.savedAt).toLocaleDateString()}</span>
						</div>
						{#if data.analysis.account.extra.length > 0}
							<p class="hh-muted note-inline" role="note">
								The music server lets this account {data.analysis.account.extra.join(', ')}. The analysis needs none of it: take
								it away on the music server.
							</p>
						{/if}
						<form
							method="POST"
							action="?/removeAnalysisAccount"
							use:enhance={() => {
								analysisBusy = true;
								return async ({ update }) => {
									await update({ reset: false });
									await refreshAll();
									analysisBusy = false;
								};
							}}
						>
							<button class="hh-button" type="submit" disabled={analysisBusy}>Remove</button>
						</form>
					{:else}
						<form
							method="POST"
							action="?/saveAnalysisAccount"
							autocomplete="off"
							use:enhance={() => {
								analysisBusy = true;
								return async ({ update }) => {
									await update({ reset: true });
									await refreshAll();
									analysisBusy = false;
								};
							}}
						>
							<label class="row">
								<span class="label">Account on the music server</span>
								<input
									class="hh-input"
									name="username"
									autocomplete="off"
									spellcheck="false"
									value={form && 'analysisUsername' in form ? form.analysisUsername : ''}
									required
								/>
							</label>
							<label class="row">
								<span class="label">Password</span>
								<input class="hh-input" name="password" type="text" autocomplete="new-password" spellcheck="false" bind:value={analysisPassword} required />
							</label>
							<button class="hh-button" type="button" onclick={suggestAnalysisPassword}>Suggest a password</button>
							<button class="hh-button hh-button--primary" type="submit" disabled={analysisBusy}>{analysisBusy ? 'Checking…' : 'Save'}</button>
						</form>
						<p class="hh-muted note-inline" role="note">
							An ordinary account, made for this alone: not an administrator, and not one anyone signs in with. It can still sign in
							to the music server's own apps, which Heddohon cannot prevent, so give it a long password nobody knows.
						</p>
					{/if}
					{#if form && 'analysisError' in form && form.analysisError}
						<p class="hh-muted note-inline" role="alert">{form.analysisError}</p>
					{:else if form && 'analysisSaved' in form && form.analysisSaved}
						<p class="hh-muted note-inline" role="status">Saved.</p>
					{/if}
				</section>
			{/if}

			<section class="hh-card hh-glass group" id="history" data-settings-tab="history" hidden={shown !== 'history'}>
				<div class="group-head">
					<h2>Listening history</h2>
				</div>

				<label class="row">
					<span class="label">Keep</span>
					<Select label="Keep"
						menuWidth={320}
						align="right"
						value={String(historyDays)}
						onchange={(days) => void keepHistory(Number(days))}
						options={[
							{ value: '0', label: 'Forever' },
							{ value: '90', label: '90 days, up to 5,000 plays' },
							{ value: '365', label: 'A year, up to 50,000 plays' }
						]}
					/>
				</label>

				{#if data.plugin}
					<label class="row switch">
						<span class="label">
							Plays from other apps
							{#if !data.plugin.heard}
								<span class="hint hh-muted">Its Heddohon plugin has not been heard from in the last minute.</span>
							{/if}
						</span>
						<Switch checked={historyOtherApps} onchange={(on) => void keepOtherApps(on)} />
					</label>
				{/if}

				{#if data.newReleasesOffered}
					<label class="row switch">
						<span class="label">New releases on the home page</span>
						<Switch checked={newReleases} onchange={(on) => void showNewReleases(on)} />
					</label>
				{/if}

				<div class="history-links">
					<a class="hh-button" href="/history">
						<Icon name="history" size={16} />
						Recently played
					</a>
					<a class="hh-button" href="/stats">Your listening</a>
				</div>

				<h3 class="subhead">Export</h3>
				<label class="row">
					<span class="label">Format</span>
					<Select label="Format"
						menuWidth={320}
						align="right"
						bind:value={exportFormat}
						options={[
							{ value: 'csv', label: 'CSV' },
							{ value: 'json', label: 'JSON (ListenBrainz)' }
						]}
					/>
				</label>
				<label class="row">
					<span class="label">From</span>
					<input class="hh-input control" type="date" bind:value={exportFrom} max={exportTo || undefined} />
				</label>
				<label class="row">
					<span class="label">To</span>
					<input class="hh-input control" type="date" bind:value={exportTo} min={exportFrom || undefined} />
				</label>
				<div class="history-links">
					{#if data.historyCount === 0}
						<button class="hh-button" type="button" disabled>No listening history</button>
					{:else if exportRange.wrong}
						<button class="hh-button" type="button" disabled>The start is after the end</button>
					{:else}
						<a class="hh-button" href={exportHref} download>
							<Icon name="download" size={16} />
							Download listening history
						</a>
					{/if}
				</div>

				<h3 class="subhead">Import from {data.serverLabel || 'the music server'}</h3>
				<form
					method="POST"
					action="?/importHistory"
					use:enhance={() => {
						importingHistory = true;
						return async ({ update }) => {
							await update({ reset: false });
							await refreshAll();
							importingHistory = false;
						};
					}}
				>
					<button class="hh-button" type="submit" disabled={importingHistory}>
						<Icon name="history" size={16} />
						{importingHistory ? 'Importing…' : 'Import play history'}
					</button>
				</form>
				{#if form && 'historyImportPending' in form && form.historyImportPending}
					<p class="hh-muted note-inline" role="status">
						The import is still arriving from Navidrome. Its plays show in Recently played as they come in.
					</p>
				{:else if form && 'historyImportFull' in form && form.historyImportFull}
					<p class="hh-muted note-inline" role="status">
						{form.historyImported.imported === 0
							? `Nothing new to import. Navidrome keeps ${form.historyImported.found.toLocaleString()} play${form.historyImported.found === 1 ? '' : 's'}, each already in the history${historyDays === 0 ? '' : ', older than it keeps'} or of a track no longer in the library.`
							: `Imported ${form.historyImported.imported.toLocaleString()} of the ${form.historyImported.found.toLocaleString()} play${form.historyImported.found === 1 ? '' : 's'} Navidrome keeps.`}
					</p>
				{:else if form && 'historyImported' in form && form.historyImported}
					<p class="hh-muted note-inline" role="status">
						{form.historyImported.imported === 0
							? `Nothing new to import. ${form.historyImported.found.toLocaleString()} played track${form.historyImported.found === 1 ? ' was' : 's were'} already in the history${historyDays === 0 ? '' : ' or older than it keeps'}.`
							: `Imported ${form.historyImported.imported.toLocaleString()} play${form.historyImported.imported === 1 ? '' : 's'} of ${form.historyImported.found.toLocaleString()} played track${form.historyImported.found === 1 ? '' : 's'}.`}
					</p>
				{:else if form && 'historyImportError' in form && form.historyImportError}
					<p class="hh-muted note-inline" role="alert">{form.historyImportError}</p>
				{/if}

				<form
					method="POST"
					action="?/clearHistory"
					use:enhance={() => {
						clearingHistory = true;
						return async ({ update }) => {
							await update({ reset: false });
							await refreshAll();
							clearingHistory = false;
						};
					}}
				>
					<button class="hh-button" type="submit" disabled={clearingHistory || data.historyCount === 0}>
						<Icon name="trash" size={16} />
						{clearingHistory
							? 'Clearing…'
							: data.historyCount === 0
								? 'No listening history'
								: `Clear listening history (${data.historyCount.toLocaleString()})`}
					</button>
				</form>
			</section>

			<footer class="about">
				<span>{data.appName}</span>
				<span class="hh-numeric">v{data.appVersion}</span>
			</footer>
		</div>
	</div>
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-5);
		max-width: 60rem;
		/* The side list follows the page's own width, which the rail and a
		   docked player take from, not the window's. */
		container-type: inline-size;
	}

	.layout,
	.body {
		display: grid;
		gap: var(--space-5);
	}

	.body {
		min-width: 0;
		max-width: 46rem;
	}

	.side {
		display: grid;
		gap: var(--space-4);
		align-content: start;
	}

	/* The settings search (#413): above the tabs, on the phone and down the side. */
	.find {
		display: grid;
		gap: var(--space-2);
	}

	.find input {
		min-width: 0;
		width: 100%;
		font-size: 0.8125rem;
	}

	.find-empty {
		margin: 0;
		padding: 0.35rem 0.55rem;
		font-size: 0.8125rem;
	}

	.found {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 2px;
	}

	.found a {
		display: grid;
		gap: 0.1rem;
		padding: 0.4rem 0.55rem;
		border-radius: var(--r-md);
		color: var(--text-default);
		font-size: 0.8125rem;
		line-height: 1.25;
		transition:
			color var(--transition),
			background var(--transition);
	}

	.found a:hover,
	.found a:focus-visible {
		color: var(--text-strong);
		background: color-mix(in srgb, var(--accent) 12%, transparent);
	}

	.find-path {
		color: var(--text-faint);
		font-size: 0.6875rem;
		overflow-wrap: anywhere;
	}

	/* Under the side list only; on a narrow page the chips hold the sections. */
	.sub {
		position: relative;
		/* Over the marker, which travels past it where the open group has sections. */
		z-index: 1;
		display: none;
	}

	header {
		display: grid;
		gap: 0.2rem;
	}

	/* The same tabs as the favourites page. */
	.tabs {
		position: relative;
		display: flex;
		gap: var(--space-1);
		border-bottom: 1px solid var(--border-hairline);
		padding-bottom: var(--space-2);
		overflow-x: auto;
		/* On a narrow phone the row scrolls sideways. */
		scrollbar-width: none;
	}

	/* Five tabs across a phone: at 0.8rem a side, Server was off the edge at 390px. */
	@media (max-width: 30rem) {
		.tabs {
			justify-content: space-between;
		}

		.tabs .tab {
			padding-inline: 0.3rem;
		}
	}

	/* The sections of the chosen tab, where it has more than one. */
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.chip {
		padding: 0.2rem 0.7rem;
		border: 1px solid var(--border-strong);
		border-radius: var(--r-pill);
		color: var(--text-muted);
		font-size: 0.8125rem;
		white-space: nowrap;
		transition:
			border-color var(--transition),
			color var(--transition);
	}

	.chip:hover {
		color: var(--text-strong);
	}

	.chip.active {
		border-color: var(--accent);
		color: var(--accent);
	}

	/* Features off and not yet seen, for an administrator. */
	.tab .dot {
		display: inline-block;
		margin-left: 0.4rem;
		vertical-align: 0.1em;
		width: 0.45rem;
		height: 0.45rem;
		border-radius: 50%;
		background: var(--accent);
	}

	.tab {
		position: relative;
		/* Over the marker, which is earlier in the row. */
		z-index: 1;
		padding: 0.35rem 0.8rem;
		border-radius: var(--r-pill);
		color: var(--text-muted);
		font-size: 0.875rem;
		font-weight: 500;
		white-space: nowrap;
		transition: color var(--transition);
	}

	.tab:hover,
	.tab.active {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	/*
	 * The open tab's block. It is placed by `placeTab`: a `translate` to the
	 * tab's corner and its width and height, so it travels the same way the
	 * rail's marker does.
	 */
	.marker {
		position: absolute;
		left: 0;
		top: 0;
		width: var(--marker-w);
		height: var(--marker-h);
		translate: var(--marker-x) var(--marker-y);
		border-radius: var(--r-pill);
		background: color-mix(in srgb, var(--accent) 14%, transparent);
		pointer-events: none;
		opacity: 0;
	}

	.measured .marker:not(.gone) {
		opacity: 1;
	}

	.marker.settled {
		transition:
			translate var(--dur-travel) var(--ease-out),
			width var(--dur-travel) var(--ease-out),
			height var(--dur-travel) var(--ease-out),
			opacity var(--dur-hover) var(--ease-out);
	}

	/* Until the marker has a position, the open tab draws the block itself. */
	.tabs:not(.measured) .tab.active {
		background: color-mix(in srgb, var(--accent) 14%, transparent);
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/* Quiet section hierarchy and a soft accent for the chosen chip. */
	:global([data-theme='terminal']) .group-head h2 {
		font-size: 1rem;
		font-weight: 600;
	}

	:global([data-theme='terminal']) .label {
		color: var(--text-default);
		font-size: 0.875rem;
	}

	:global([data-theme='terminal']) .chip.active {
		border-color: color-mix(in srgb, var(--accent) 35%, transparent);
		background: color-mix(in srgb, var(--accent) 12%, transparent);
		color: var(--accent);
	}

	/* `.group` and `form` set `display`, which the `hidden` attribute alone does not win against. */
	[hidden] {
		display: none !important;
	}

	.later {
		font-size: 0.75rem;
		text-align: right;
		max-width: 16rem;
	}

	/* Fades in. Opacity only, on the notice itself: it is a pane of glass, and
	   transforms are kept off glass (see the design notes in the wiki). */
	.saved {
		margin: 0;
		padding: var(--space-3) var(--space-4);
		background: color-mix(in srgb, var(--positive) 16%, var(--field-face));
		-webkit-backdrop-filter: var(--control-blur);
		backdrop-filter: var(--control-blur);
		border: 1px solid color-mix(in srgb, var(--positive) 40%, transparent);
		border-radius: var(--r-sm);
		font-size: 0.875rem;
		color: var(--text-strong);
	}

	form {
		display: grid;
		gap: var(--space-5);
	}

	.group {
		padding: var(--space-5);
		display: grid;
		gap: var(--space-4);
	}

	.group-head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-3);
		padding-bottom: var(--space-3);
		border-bottom: 1px solid var(--border-hairline);
	}

	.group-head .scope {
		flex: none;
		color: var(--text-faint);
	}

	.save-state {
		margin: 0;
		font-size: 0.8125rem;
	}

	.row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 16rem);
		gap: var(--space-4);
		align-items: center;
	}

	.row.switch {
		grid-template-columns: minmax(0, 1fr) auto;
	}

	/* A menu's value ends at the card's right edge, where a switch ends. It
	   sat at the left of its 16rem column, a column away from the switches. */
	.row > :global(.hh-select) {
		justify-self: end;
	}

	.label {
		display: grid;
		gap: 0.15rem;
		font-weight: 500;
		color: var(--text-strong);
		font-size: 0.9375rem;
	}

	.hint {
		font-weight: 400;
		font-size: 0.8125rem;
		max-width: 48ch;
	}

	.control {
		width: 100%;
	}

	.range {
		display: flex;
		align-items: center;
		gap: var(--space-3);
	}

	.range > :global(.slider-container) {
		flex: 1;
	}

	.eq {
		display: grid;
		gap: var(--space-1);
	}

	.shelves {
		display: grid;
		gap: var(--space-3);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.shelf-keys {
		display: flex;
		align-items: center;
		gap: var(--space-1);
	}

	/* The switch stands apart from the two keys that move the row. */
	.shelf-keys > :last-child {
		margin-left: var(--space-2);
	}

	.step {
		width: 2rem;
		height: 2rem;
		padding: 0;
		justify-content: center;
		border-radius: 50%;
	}

	.step:disabled {
		opacity: 0.35;
	}

	.install-ways {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.install-ways a {
		text-decoration: none;
	}

	.correction {
		display: grid;
		gap: var(--space-3);
	}

	.chosen {
		margin: 0;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		font-size: 0.875rem;
	}

	.chosen > span {
		display: grid;
		gap: 0.15rem;
		min-width: 0;
	}

	.correction-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.correction-actions input[type='search'] {
		flex: 1 1 14rem;
		min-width: 0;
	}

	.import {
		cursor: pointer;
	}

	/* The file input is hidden, so its focus is drawn on the label. */
	.import:has(:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	/* One measurement per row: the same headphone is listed once per measurer. */
	.matches {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		max-height: 16rem;
		overflow-y: auto;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-sm);
	}

	.matches button {
		width: 100%;
		display: flex;
		/* On a phone the measurer drops under the name. */
		flex-wrap: wrap;
		justify-content: space-between;
		gap: var(--space-3);
		padding: var(--space-2) var(--space-3);
		text-align: left;
		font-size: 0.875rem;
		color: var(--text-default);
	}

	.matches button:hover,
	.matches button:focus-visible {
		background: color-mix(in srgb, var(--accent) 10%, transparent);
	}

	.matches li + li {
		border-top: 1px solid var(--border-hairline);
	}

	/* Greyed while a headphone correction is in use; the controls are disabled as well. */
	.eq.set-aside {
		opacity: 0.4;
	}

	/* A band a row, the lowest at the top: the frequency, the slider, the gain.
	   ElasticSlider reads the pointer across, so the bands are not upright. */
	.band {
		display: grid;
		grid-template-columns: 3rem minmax(0, 1fr) 2.5rem;
		align-items: center;
		gap: var(--space-3);
		font-size: 0.75rem;
		color: var(--text-muted);
		--bits-slider-pad: 0.25rem 0;
	}

	.band .gain {
		text-align: right;
	}

	.band .gain {
		color: var(--text-strong);
	}

	.facts {
		display: grid;
		gap: var(--space-3);
		margin: 0;
	}

	.facts > div {
		display: grid;
		grid-template-columns: minmax(0, 12rem) minmax(0, 1fr);
		gap: var(--space-4);
		align-items: baseline;
	}

	dt {
		color: var(--text-muted);
		font-size: 0.875rem;
	}

	dd {
		margin: 0;
		color: var(--text-strong);
		font-weight: 500;
	}

	.note {
		margin: 0;
		font-size: 0.8125rem;
		max-width: 60ch;
		padding-top: var(--space-3);
		border-top: 1px solid var(--border-hairline);
	}

	.fill {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		font-size: 0.875rem;
	}

	.fill progress {
		flex: 1;
		max-width: 24rem;
		height: 0.375rem;
		accent-color: var(--accent);
	}

	.danger:hover {
		color: var(--danger);
		border-color: var(--danger);
	}

	.about {
		display: flex;
		justify-content: center;
		gap: var(--space-2);
		padding: var(--space-2) 0 var(--space-4);
		font-size: 0.75rem;
		color: var(--text-faint);
	}

	.empty,
	.note-inline {
		margin: 0;
		font-size: 0.875rem;
	}

	/* What an administrator has to know of a saved http address: set off by an
	   edge in the accent, and said in words, not by a colour. */
	.plain-http {
		margin: var(--space-3) 0;
		padding: var(--space-3) var(--space-4);
		border: 1px solid var(--border-strong);
		border-left: 3px solid var(--accent);
		border-radius: var(--r-sm);
		background: var(--bg-sunken);
		color: var(--text-default);
		font-size: 0.875rem;
		line-height: 1.55;
	}

	.plain-http strong {
		color: var(--text-strong);
	}

	.addresses {
		font-family: var(--font-mono);
		font-size: 0.8125rem;
		resize: vertical;
	}

	.shares {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: var(--space-2);
	}

	.share {
		display: grid;
		grid-template-columns: 2.5rem minmax(0, 1fr) auto;
		align-items: center;
		gap: var(--space-3);
	}

	/* The form around the button is a grid item here, not a settings block. */
	.share form,
	.row form {
		display: block;
	}

	.token-row {
		display: flex;
		gap: var(--space-2);
	}

	.token-row .hh-input {
		flex: 1;
		min-width: 0;
	}

	.share-text {
		display: grid;
		min-width: 0;
	}

	.share-title {
		color: var(--text-strong);
		font-weight: 500;
		font-size: 0.9375rem;
	}

	.share-sub {
		font-size: 0.8125rem;
	}

	.withdraw {
		padding: 0.4rem 0.8rem;
		font-size: 0.8125rem;
	}

	.withdraw:disabled {
		opacity: 0.6;
		cursor: progress;
	}

	.report-figures {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
		gap: var(--space-3);
		margin: var(--space-4) 0;
	}

	.report-figures div {
		display: grid;
		gap: 0.15rem;
	}

	.report-figures dt {
		color: var(--text-muted);
		font-size: 0.75rem;
	}

	.report-figures dd {
		margin: 0;
		color: var(--text-strong);
		font-size: 1.125rem;
	}

	.report-tables {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-5);
		margin-bottom: var(--space-4);
	}

	.report-tables table {
		border-collapse: collapse;
		font-size: 0.8125rem;
	}

	.report-tables caption {
		text-align: left;
		padding-bottom: var(--space-2);
		color: var(--text-muted);
	}

	.report-tables th,
	.report-tables td {
		padding: 0.25rem var(--space-4) 0.25rem 0;
		text-align: left;
		border-bottom: 1px solid var(--border-hairline);
	}

	.report-tables th {
		color: var(--text-muted);
		font-weight: 500;
	}

	.report-lacks {
		margin: 0 0 var(--space-3);
		padding-left: 1.2rem;
		font-size: 0.875rem;
	}

	.report-list {
		margin: var(--space-2) 0 var(--space-3);
		padding-left: 1.2rem;
		font-size: 0.8125rem;
		max-height: 18rem;
		overflow-y: auto;
	}

	details summary {
		cursor: pointer;
		font-size: 0.875rem;
		padding: 0.25rem 0;
	}

	/* A token has no cover. */
	.share.assistant {
		grid-template-columns: minmax(0, 1fr) auto;
	}

	.made-token {
		display: grid;
		gap: var(--space-2);
		margin: var(--space-3) 0;
		padding: var(--space-3) var(--space-4);
		border: 1px solid var(--border-strong);
		border-left: 3px solid var(--accent);
		border-radius: var(--r-sm);
		background: var(--bg-sunken);
		font-size: 0.875rem;
	}

	.made-token p {
		margin: 0;
	}

	.secret {
		font-family: var(--font-mono);
		font-size: 0.8125rem;
		resize: none;
	}

	/* More specific than `.row form` above, which makes a form a block. */
	.row .profile-name,
	.profile-picture {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.profile-name .hh-input {
		flex: 1;
		min-width: 0;
	}

	.profile-picture {
		flex-wrap: wrap;
		gap: var(--space-3);
	}

	.history-links {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.subhead {
		margin: 0;
		font-size: 0.9375rem;
		font-weight: 600;
	}

	.session {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: var(--space-3);
		min-height: 2.75rem;
	}

	.session form {
		display: contents;
	}

	.this {
		margin-left: var(--space-2);
		color: var(--accent);
	}

	.session-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	@media (max-width: 40rem) {
		/* Less padding on a phone: at 1.5rem each side, inside the page's own, a
		   row had 303px of a 393px screen. */
		.group {
			padding: var(--space-4);
		}

		.row,
		.row.switch,
		.facts > div {
			grid-template-columns: minmax(0, 1fr);
			gap: var(--space-2);
		}

		.row.switch {
			grid-template-columns: minmax(0, 1fr) auto;
		}
	}

	/* After the tabs' and the chips' own rules, which it overrides. */
	/*
	 * A wide page: the tabs are a list down the side, the open group's sections
	 * indented under it, and the settings beside them. 11rem holds
	 * "Connections" and "Shared links" on one line each.
	 */
	@container (min-width: 50rem) {
		.layout {
			grid-template-columns: 11rem minmax(0, 46rem);
			gap: var(--space-7);
			align-items: start;
		}

		.side {
			position: sticky;
			top: var(--space-5);
		}

		.tabs {
			flex-direction: column;
			gap: 2px;
			padding: 0 var(--space-3) 0 0;
			border-bottom: 0;
			border-right: 1px solid var(--border-hairline);
			overflow: visible;
		}

		.tab {
			padding: 0.45rem 0.75rem;
			border-radius: var(--r-md);
		}

		.marker {
			border-radius: var(--r-md);
		}

		.sub {
			display: block;
			padding: 0.3rem 0.75rem 0.3rem 1.5rem;
			border-radius: var(--r-md);
			color: var(--text-faint);
			font-size: 0.8125rem;
			white-space: nowrap;
			transition: color var(--transition);
		}

		.sub:hover {
			color: var(--text-default);
		}

		.sub.active {
			color: var(--text-strong);
		}

		.chips {
			display: none;
		}
	}

</style>
