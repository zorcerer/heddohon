<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { player } from '#lib/client/player.svelte.ts';
	import { quickOpen, shortcutSheet } from '#lib/client/quick-open.svelte.ts';
	import {
		COMMANDS,
		EQ_WORDS,
		PLACES,
		SETTINGS_SECTIONS,
		SCHEMES,
		THEMES,
		commandNamed,
		label,
		parse,
		ranked,
		run,
		scoped,
		type Found
	} from '#lib/client/commands.ts';
	import type { SearchResults } from '#lib/types.ts';

	/*
	 * The global quick search and command surface: Ctrl/Cmd+K, `/`, `:`, `;`
	 * or the button in the path strip opens it on any page, in every theme.
	 * The commands are in `commands.ts`; plain words search the library through
	 * `/api/search` and open the best match.
	 */
	const schemes = $derived([
		...SCHEMES,
		...(page.data.customSchemes ?? []).filter((scheme) => scheme.base === 'terminal').map((scheme) => scheme.id)
	]);

	const shortcut = $derived(/Mac|iPhone|iPad/.test(typeof navigator === 'undefined' ? '' : navigator.userAgent) ? '⌘K' : 'Ctrl K');

	interface Suggestion {
		/** What the line becomes when it is taken with Tab. */
		line: string;
		text: string;
		detail: string;
		found: Found | null;
		/** A plain search result: taken on Enter to open or play it, not run as a command. */
		free?: boolean;
	}

	let line = $state('');
	let field = $state<HTMLInputElement | null>(null);
	let dialog = $state<HTMLDialogElement | null>(null);
	let suggestions = $state<Suggestion[]>([]);
	let selected = $state(-1);
	let busy = $state(false);
	/** What the last command did, shown in the panel for a few seconds, or what went wrong. */
	let said = $state<{ ok: boolean; text: string } | null>(null);
	let saidTimer: ReturnType<typeof setTimeout> | null = null;
	let opener: HTMLElement | null = null;

	/** Lines run, newest last, kept in this browser. */
	const HISTORY_KEY = 'hh-command-history';
	const HISTORY_KEPT = 50;
	let history: string[] = [];
	let back = -1;

	function readHistory(): string[] {
		try {
			const kept = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
			return Array.isArray(kept) ? kept.filter((entry): entry is string => typeof entry === 'string') : [];
		} catch {
			return [];
		}
	}

	function remember(entry: string) {
		history = [...history.filter((kept) => kept !== entry), entry].slice(-HISTORY_KEPT);
		try {
			localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
		} catch {
			// Private browsing: the history lasts the page.
		}
	}

	function show(seed = '') {
		if (quickOpen.open) return field?.focus();
		opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		history = readHistory();
		back = -1;
		line = seed;
		said = null;
		suggestions = [];
		selected = -1;
		quickOpen.show(seed);
		if (seed.trim()) suggest();
	}

	function hide() {
		quickOpen.hide();
		suggestions = [];
		selected = -1;
		const back = opener;
		opener = null;
		if (back?.isConnected) requestAnimationFrame(() => back.focus({ preventScroll: true }));
	}

	$effect(() => {
		if (!quickOpen.open) return;
		quickOpen.readKnown();
		const start = quickOpen.seed;
		if (!field) {
			line = start;
			said = null;
			suggestions = [];
			selected = -1;
			if (start.trim()) suggest();
		}
		field?.focus();
	});

	$effect(() => {
		if (!quickOpen.open || !dialog || dialog.open) return;
		dialog.showModal();
		field?.focus();
	});

	$effect(() => {
		if (quickOpen.open) return;
		if (dialog?.open) dialog.close();
	});

	function onWindowKeydown(event: KeyboardEvent) {
		const target = event.target as HTMLElement | null;
		if (target?.matches('input, textarea, select, [contenteditable="true"]')) return;
		// Another dialog holds the page.
		if (!quickOpen.open && document.querySelector('dialog[open]')) return;
		if (quickOpen.open) return;
		const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
		const opener =
			(plain && (event.key === ':' || event.key === ';' || event.key === '/')) ||
			((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k');
		if (!opener) return;
		event.preventDefault();
		show();
	}

	/*
	 * What the line suggests: the commands while the first word is typed, then
	 * what the command takes. Anything that is not a command searches the
	 * library, 150ms after the last key. An answer to an older line is dropped.
	 */
	let asked = 0;
	let searchTimer: ReturnType<typeof setTimeout> | null = null;

	async function search(words: string): Promise<SearchResults> {
		const response = await fetch(`/api/search?q=${encodeURIComponent(scoped(words).query)}`);
		if (!response.ok) return { songs: [], albums: [], artists: [] };
		const body = (await response.json()) as Partial<SearchResults>;
		return { songs: body.songs ?? [], albums: body.albums ?? [], artists: body.artists ?? [] };
	}

	function searchFree(words: string) {
		const ask = ++asked;
		const query = words.trim();
		if (query.length < 2) {
			suggestions = [];
			return;
		}
		searchTimer = setTimeout(async () => {
			const results = await search(words).catch(() => null);
			if (ask !== asked || !results) return;
			suggestions = ranked(results, words)
				.slice(0, 8)
				.map((found) => ({ line: label(found), text: label(found), detail: found.kind, found, free: true }));
		}, 150);
	}

	function suggest() {
		const ask = ++asked;
		if (searchTimer) clearTimeout(searchTimer);
		said = null;
		selected = -1;
		const { name, arg } = parse(line);
		const typedName = !/\s/.test(line.replace(/^\s*:?\s*/, ''));
		if (typedName) {
			const lower = name.toLowerCase();
			const matches = COMMANDS.filter((command) => command.name.startsWith(lower) || command.aliases?.some((alias) => alias.startsWith(lower))).map((command) => ({
				line: `${command.name} `,
				text: command.usage,
				detail: command.help,
				found: null
			}));
			if (matches.length > 0) {
				suggestions = matches;
				return;
			}
			searchFree(line);
			return;
		}
		const command = commandNamed(name);
		if (!command) {
			searchFree(line);
			return;
		}
		const options = (list: readonly string[]) =>
			list
				.filter((option) => option.startsWith(arg.trim().toLowerCase()))
				.map((option) => ({ line: `${command.name} ${option}`, text: option, detail: '', found: null }));
		// The sections of Settings once a slash is typed after it, so `cd s` lists places and not nine of them.
		if (command.takes === 'place') {
			suggestions = options(arg.includes('/') ? SETTINGS_SECTIONS.map((section) => `settings/${section}`) : ['~', '..', ...PLACES]);
		} else if (command.takes === 'eq') suggestions = options(EQ_WORDS);
		else if (command.takes === 'theme') suggestions = options(THEMES);
		else if (command.takes === 'scheme') suggestions = options(schemes);
		else if (command.takes === 'search' && scoped(arg).query.length >= 2) {
			searchTimer = setTimeout(async () => {
				const results = await search(arg).catch(() => null);
				if (ask !== asked || !results) return;
				suggestions = ranked(results, arg)
					.slice(0, 8)
					.map((found) => ({ line: `${command.name} ${label(found)}`, text: label(found), detail: found.kind, found }));
			}, 150);
		} else suggestions = [];
	}

	function say(ok: boolean, text: string) {
		said = { ok, text };
		if (saidTimer) clearTimeout(saidTimer);
		// A result fades; a refusal stays under the line until the next key.
		if (ok) saidTimer = setTimeout(() => (said = null), 3000);
	}

	async function openFound(found: Found) {
		if (found.kind === 'song') {
			await player.playNow([found.item]);
			return `playing ${label(found)}`;
		}
		await goto(found.kind === 'album' ? `/albums/${found.item.id}` : `/artists/${found.item.id}`);
		return found.kind === 'album' ? `opening ${label(found)}` : `opening ${found.item.name}`;
	}

	async function submit() {
		if (busy) return;
		const chosen = selected >= 0 ? suggestions[selected] : null;
		// A command chosen from the list that takes an argument is put on the
		// line for it; one that takes none is run.
		if (chosen && !chosen.found && chosen.line.endsWith(' ') && commandNamed(chosen.line.trim())?.usage.includes('<')) {
			line = chosen.line;
			suggest();
			return;
		}
		const typed = chosen && !chosen.found ? chosen.line : line;
		if (!typed.trim()) return hide();
		busy = true;

		// A plain search result opens or plays what it names.
		const free = chosen?.free ? chosen : !parse(typed).name || !commandNamed(parse(typed).name) ? suggestions.find((item) => item.free) : null;
		if (free?.found) {
			const text = await openFound(free.found);
			busy = false;
			remember(label(free.found));
			say(true, text);
			hide();
			return;
		}

		const command = commandNamed(parse(typed).name);
		if (!command) {
			// Enter before the debounced results arrived: ask once more and open the best.
			const results = await search(typed).catch(() => null);
			const found = results ? ranked(results, typed)[0] : null;
			busy = false;
			if (found) {
				const text = await openFound(found);
				remember(label(found));
				say(true, text);
				hide();
			} else {
				say(false, `Nothing in the library matches "${typed.trim()}".`);
				suggestions = [];
			}
			return;
		}

		const result = await run(typed, {
			search,
			chosen: chosen?.found ?? null,
			path: page.url.pathname,
			schemes
		});
		busy = false;
		remember(chosen?.found ? chosen.line : typed.trim());
		say(result.ok, result.message);
		if (result.ok) hide();
	}

	function onKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			hide();
		} else if (event.key === 'Enter') {
			event.preventDefault();
			void submit();
		} else if (event.key === 'Tab' && suggestions.length > 0) {
			event.preventDefault();
			line = suggestions[Math.max(0, selected)].line;
			suggest();
		} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			const step = event.key === 'ArrowDown' ? 1 : -1;
			if (suggestions.length > 0) {
				selected = (selected + step + suggestions.length + 1) % (suggestions.length + 1);
				if (selected === suggestions.length) selected = -1;
			} else if (history.length > 0) {
				// Up walks back through the lines run, down forward again.
				back = Math.min(history.length - 1, Math.max(-1, back - step));
				line = back < 0 ? '' : history[history.length - 1 - back];
			}
		}
	}

	function onDialogClose() {
		if (quickOpen.open) hide();
	}
</script>

<svelte:window onkeydown={onWindowKeydown} />

{#if quickOpen.open}
	<dialog
		bind:this={dialog}
		class="quick"
		aria-label="Search and commands"
		onclose={onDialogClose}
		oncancel={(event) => {
			event.preventDefault();
			hide();
		}}
	>
		<div class="box">
			<div class="line">
				<span class="prompt" aria-hidden="true">:</span>
				<input
					bind:this={field}
					bind:value={line}
					oninput={suggest}
					onkeydown={onKeydown}
					class="field"
					type="text"
					spellcheck="false"
					autocomplete="off"
					autocapitalize="off"
					role="combobox"
					aria-label="Command"
					aria-expanded={suggestions.length > 0}
					aria-controls="command-suggestions"
					aria-activedescendant={selected >= 0 ? `command-suggestion-${selected}` : undefined}
					placeholder="Search the library, or type a command"
				/>
				{#if busy}<span class="busy" aria-hidden="true">…</span>{/if}
				<kbd class="key" aria-hidden="true">{shortcut}</kbd>
			</div>
			{#if suggestions.length > 0 || (said && !said.ok)}
				<div class="panel">
					{#if said && !said.ok}
						<p class="refused" role="alert">{said.text}</p>
					{/if}
					{#if suggestions.length > 0}
						<ul id="command-suggestions" role="listbox" aria-label="Suggestions">
							{#each suggestions as suggestion, index (suggestion.line + index)}
								<li
									id="command-suggestion-{index}"
									role="option"
									aria-selected={index === selected}
									class:selected={index === selected}
									onmousedown={(event) => {
										// Before the field's blur, which closes the line.
										event.preventDefault();
										selected = index;
										void submit();
									}}
								>
									<span class="text hh-truncate">{suggestion.text}</span>
									<span class="detail hh-truncate">{suggestion.detail}</span>
								</li>
							{/each}
						</ul>
					{/if}
				</div>
			{/if}
			<div class="foot">
				<button
					type="button"
					class="shortcuts"
					onclick={() => {
						hide();
						shortcutSheet.show();
					}}
				>
					Keyboard shortcuts
					<kbd aria-hidden="true">?</kbd>
				</button>
				<span class="hint hh-muted"><kbd>Esc</kbd> closes</span>
			</div>
		</div>
	</dialog>
{/if}

{#if said?.ok}
	<p class="said" role="status">{said.text}</p>
{/if}

<style>
	.quick {
		width: min(42rem, calc(100vw - 2rem));
		max-width: none;
		margin: 12vh auto auto;
		padding: 0;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-xl);
		background: var(--bg-surface);
		color: var(--text-default);
		box-shadow: var(--float-shadow);
		overflow: hidden;
	}

	.quick::backdrop {
		background: rgb(0 0 0 / 0.42);
	}

	.box {
		display: grid;
		min-width: 0;
	}

	.line {
		display: flex;
		align-items: center;
		gap: 0.65ch;
		padding: 0.85rem var(--space-4);
		border-bottom: 1px solid var(--border-hairline);
	}

	.prompt {
		color: var(--accent);
		font-weight: 600;
	}

	.field {
		flex: 1;
		min-width: 0;
		padding: 0;
		border: 0;
		background: none;
		color: var(--text-strong);
		font: inherit;
		font-size: 1rem;
		outline: none;
		caret-color: var(--accent);
	}

	.field::placeholder {
		color: var(--text-faint);
	}

	.busy {
		color: var(--text-faint);
	}

	.key,
	.hint kbd {
		padding: 0 0.5ch;
		border: 1px solid var(--border-hairline);
		border-radius: calc(var(--r-sm) - 2px);
		background: var(--bg-base);
		color: var(--text-faint);
		font-family: var(--font-mono);
		font-size: 0.6875rem;
	}

	.panel {
		overflow: hidden;
		border-bottom: 1px solid var(--border-hairline);
	}

	.refused {
		margin: 0;
		padding: 0.5rem var(--space-4);
		color: var(--danger);
	}

	ul {
		list-style: none;
		margin: 0;
		padding: 0.25rem 0;
		max-height: min(50vh, 20rem);
		overflow-y: auto;
	}

	li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: var(--space-4);
		padding: 0.5rem var(--space-4);
		cursor: pointer;
	}

	li.selected,
	li:hover {
		background: color-mix(in srgb, var(--accent) 16%, transparent);
		color: var(--text-strong);
	}

	.text {
		color: inherit;
	}

	.detail {
		color: var(--text-faint);
		font-size: 0.8125rem;
	}

	li.selected .detail,
	li:hover .detail {
		color: inherit;
		opacity: 0.8;
	}

	.foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		padding: 0.45rem var(--space-4);
		font-size: 0.75rem;
	}

	.shortcuts {
		display: inline-flex;
		align-items: center;
		gap: 0.5ch;
		padding: 0;
		color: var(--text-muted);
		font: inherit;
		cursor: pointer;
	}

	.shortcuts:hover {
		color: var(--text-strong);
	}

	.hint {
		margin-left: auto;
		font-size: 0.75rem;
	}

	.said {
		position: fixed;
		top: calc(var(--edge-top) + var(--space-4));
		left: 50%;
		translate: -50% 0;
		z-index: 70;
		margin: 0;
		padding: 0.45rem 0.85rem;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-pill);
		background: var(--bg-raised);
		color: var(--text-strong);
		box-shadow: var(--shadow-mid);
		font-size: 0.8125rem;
		pointer-events: none;
	}
</style>
