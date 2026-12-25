<script lang="ts">
	import type { Snippet } from 'svelte';

	/**
	 * The header of a library listing: its title, a count where the page has
	 * one, an optional primary action, and the list's own toolbar (sort, tabs,
	 * filters) on a line under it. Used by Albums, Favourites, History and
	 * Search so every listing reads the same way.
	 */
	let {
		title,
		count = null,
		subtitle = null,
		level = 1,
		actions,
		toolbar
	}: {
		title: string;
		count?: string | number | null;
		subtitle?: string | null;
		level?: 1 | 2;
		actions?: Snippet;
		toolbar?: Snippet;
	} = $props();
</script>

<header class="list-header">
	<div class="heading">
		<div class="titles">
			{#if level === 1}
				<h1>{title}</h1>
			{:else}
				<h2>{title}</h2>
			{/if}
			{#if count !== null && count !== undefined}
				<span class="count hh-numeric hh-muted">{count}</span>
			{/if}
		</div>
		{#if subtitle}<p class="subtitle hh-muted">{subtitle}</p>{/if}
		{#if actions}<div class="actions">{@render actions()}</div>{/if}
	</div>
	{#if toolbar}<div class="toolbar">{@render toolbar()}</div>{/if}
</header>

<style>
	.list-header {
		display: grid;
		gap: var(--space-3);
		padding-bottom: var(--space-4);
		border-bottom: 1px solid var(--border-hairline);
	}

	.heading {
		display: flex;
		align-items: flex-end;
		justify-content: space-between;
		gap: var(--space-5);
		flex-wrap: wrap;
	}

	.titles {
		display: inline-flex;
		align-items: baseline;
		gap: var(--space-3);
		min-width: 0;
	}

	.titles h1,
	.titles h2 {
		margin: 0;
	}

	.count {
		font-size: 0.8125rem;
		white-space: nowrap;
	}

	.subtitle {
		margin: 0.2rem 0 0;
		font-size: 0.8125rem;
	}

	.actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex: none;
	}

	.toolbar {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		flex-wrap: wrap;
		justify-content: space-between;
	}

	@media (max-width: 40rem) {
		.heading {
			gap: var(--space-3);
		}

		.actions {
			flex-wrap: wrap;
		}
	}
</style>
