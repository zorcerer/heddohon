<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from './Icon.svelte';

	let {
		title,
		count = null,
		href = null,
		actions,
		level = 2
	}: {
		title: string;
		count?: string | number | null;
		href?: string | null;
		actions?: Snippet;
		/** A page's own title is its one h1; section headings under it are h2. */
		level?: 1 | 2;
	} = $props();
</script>

<!--
  A rule runs from the title to the right edge, so a page of shelves reads as a
  printed index.
-->
<header class="section-header">
	<div class="titles">
		{#if href}
			<a class="link" {href}>
				{#if level === 1}
					<h1>{title}</h1>
				{:else}
					<h2>{title}</h2>
				{/if}
				<Icon name="chevron-right" size={17} />
			</a>
		{:else if level === 1}
			<h1>{title}</h1>
		{:else}
			<h2>{title}</h2>
		{/if}
		{#if count !== null && count !== undefined}
			<span class="count hh-numeric hh-muted">{count}</span>
		{/if}
	</div>

	<span class="rule" aria-hidden="true"></span>

	{#if actions}
		<div class="actions">{@render actions()}</div>
	{/if}
</header>

<style>
	.section-header {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		margin-bottom: var(--space-4);
	}

	.titles {
		display: flex;
		align-items: baseline;
		gap: var(--space-2);
		min-width: 0;
		flex: none;
	}

	.count {
		font-size: 0.8125rem;
		white-space: nowrap;
	}

	.link {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		color: var(--text-strong);
	}

	.link :global(svg) {
		color: var(--text-faint);
		transition:
			transform var(--transition),
			color var(--transition);
	}

	.link:hover :global(svg) {
		transform: translateX(3px);
		color: var(--accent);
	}

	/* Fills whatever the title leaves. */
	.rule {
		flex: 1;
		height: 1px;
		min-width: var(--space-4);
		background: var(--border-hairline);
	}

	.actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex: none;
	}

	@media (max-width: 40rem) {
		/*
		 * The actions go to a line of their own under the title where the two do
		 * not fit side by side. Neither can shrink, so on the favourites page,
		 * with a long line over its title, "Play these" ran 60px past the
		 * right-hand edge of a 393px screen.
		 */
		.section-header {
			flex-wrap: wrap;
		}

		.titles {
			flex: 0 1 auto;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	:global([data-theme='terminal']) .titles :global(h1),
	:global([data-theme='terminal']) .titles :global(h2) {
		font-size: 0.9375rem;
		letter-spacing: 0;
	}

	:global([data-theme='terminal']) .rule {
		background: var(--border-hairline);
	}

	:global([data-theme='terminal']) .link:hover :global(svg) {
		transform: none;
	}
</style>
