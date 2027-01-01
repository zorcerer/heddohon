<script lang="ts">
	import { page } from '$app/state';
	import { quickOpen } from '#lib/client/quick-open.svelte.ts';
	import BackLink from './BackLink.svelte';

	/*
	 * The line along the top of the page: where this is, written as a path
	 * under the library, and whose library it is. `~/albums/kind-of-blue`
	 * on an album, `miles@navidrome` at the other end.
	 *
	 * It is shown in every theme. Terminal and Glitch style it as a display;
	 * Liquid and Paper use the same path line in the interface face.
	 */
	let shortcut = $state('Ctrl K');
	$effect(() => {
		quickOpen.readKnown();
		if (/Mac|iPhone|iPad/.test(navigator.userAgent)) shortcut = '⌘K';
	});

	/** The name of what a detail page shows, from whichever loader ran. */
	const named = $derived.by(() => {
		const data = page.data as Record<string, { name?: unknown } | undefined>;
		for (const key of ['album', 'artist', 'playlist', 'genre', 'folder', 'mix']) {
			const name = data[key]?.name;
			if (typeof name === 'string' && name) return name;
		}
		return null;
	});

	/** A name as a path segment: lower case, with a hyphen for each run of anything but letters and digits. */
	function slug(name: string): string {
		return name
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, '-')
			.replace(/^-|-$/g, '');
	}

	/*
	 * The section from the address, then the name of the thing shown. The id in
	 * the address is the music server's and is not written; a page of the app's
	 * own under a section is (`PAGES`). Settings shows its tab, which is in the
	 * query.
	 */
	const PAGES = new Set(['import', 'recap']);
	const segments = $derived.by(() => {
		const [section, sub] = page.url.pathname.split('/').filter(Boolean);
		if (!section) return [];
		const out = [{ label: section, href: `/${section}` }];
		const last = named
			? slug(named)
			: section === 'settings'
				? page.url.searchParams.get('tab')
				: sub && PAGES.has(sub)
					? sub
					: null;
		if (last) out.push({ label: last, href: '' });
		return out;
	});

	const whose = $derived.by(() => {
		const account = page.data.account as { username?: string } | null;
		if (!account?.username) return '';
		const server = slug(String(page.data.serverLabel ?? ''));
		return server ? `${account.username}@${server}` : account.username;
	});
</script>

<nav class="strip" aria-label="Where this page is">
	<BackLink bar />
	<!--
		The last part is the page itself and is text, not a link. As a link to
		the page it is on, it navigated without loading anything, and a heart
		pressed since the page loaded went back to what the page had loaded.
	-->
	<span class="path hh-truncate">
		{#if segments.length === 0}<span class="here" aria-current="page">~</span>{:else}<a href="/">~</a>{/if}{#each segments as segment, index (index)}<span
				class="slash"
				aria-hidden="true">/</span
			>{#if index === segments.length - 1}<span class="here" aria-current="page">{segment.label}</span>{:else}<a href={segment.href}>{segment.label}</a>{/if}{/each}
	</span>
	<span class="whose">{whose}</span>
	<span class="command">
		<button
			class="command-open"
			class:fresh={!quickOpen.known}
			type="button"
			onclick={() => quickOpen.show()}
			aria-keyshortcuts=": ; / Control+K Meta+K"
		>
			<span class="mark">:</span>
			<span class="word">command</span>
			<kbd>{shortcut}</kbd>
			<span class="hh-visually-hidden">Command line</span>
		</button>
	</span>
</nav>

<style>
	.strip {
		position: sticky;
		top: calc(var(--space-5) * -1);
		z-index: 4;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-4);
		margin: calc(var(--space-5) * -1) calc(var(--space-5) * -1) var(--space-5);
		padding: 0.45rem var(--space-4);
		background: var(--bg-surface);
		border-radius: var(--r-xl) var(--r-xl) 0 0;
		font-size: 0.75rem;
		color: var(--text-muted);
	}

	/*
	 * A scroll edge instead of a hard rule: the strip is opaque so the page can
	 * scroll under it, and a short fade below it carries the surface into the
	 * page as the content passes. No blur, so Terminal stays matte.
	 */
	.strip::after {
		content: '';
		position: absolute;
		inset-inline: 0;
		top: 100%;
		height: 0.75rem;
		background: linear-gradient(to bottom, var(--bg-surface), transparent);
		pointer-events: none;
	}

	/*
	 * Stuck to the top of the content pane, which scrolls under it, so it is
	 * opaque. The negative margins take it out to the pane's edges through the
	 * pane's own padding, and the negative `top` likewise: a sticky element is
	 * held inside the scroller's padding, which at `top: 0` left it 24px down.
	 * Above a hovered card (3, later in the page), or its lifted cover rides
	 * over the strip as the pane scrolls.
	 */
	:global([data-theme='terminal']) .strip {
		font-family: var(--font-mono);
	}

	:global(.content.rising) > .strip {
		animation: none;
	}

	.path {
		flex: 1;
		min-width: 0;
	}

	.here {
		color: var(--text-strong);
	}

	.path a {
		color: var(--text-default);
		text-decoration: underline;
		text-decoration-thickness: 1px;
		text-underline-offset: 2px;
	}

	.path a:hover {
		color: var(--accent);
	}

	.slash {
		color: var(--text-faint);
	}

	.command {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		min-width: 0;
	}

	.command-open {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 0.6ch;
		padding: 0.15rem 0.55rem 0.15rem 0.65ch;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-pill);
		background: var(--bg-raised);
		color: var(--text-muted);
		font: inherit;
		cursor: pointer;
		transition:
			color var(--transition),
			border-color var(--transition),
			background-color var(--transition);
	}

	.command-open .mark {
		color: var(--accent);
		font-weight: 600;
	}

	.command-open kbd {
		padding: 0 0.5ch;
		border: 1px solid var(--border-hairline);
		border-radius: calc(var(--r-sm) - 2px);
		background: var(--bg-base);
		color: var(--text-faint);
		font: inherit;
		font-size: 0.6875rem;
	}

	.command-open:hover,
	.command-open.fresh {
		color: var(--text-strong);
		border-color: var(--border-strong);
		background: var(--bg-hover);
	}

	.command-open:hover kbd,
	.command-open.fresh kbd {
		color: var(--text-muted);
	}

	.whose {
		flex: none;
		margin-left: auto;
	}

	/* A phone has no pane to head: the document scrolls, under the status bar. */
	@media (max-width: 60rem) {
		.strip,
		:global([data-theme='terminal']) .strip {
			display: none;
		}
	}
</style>
