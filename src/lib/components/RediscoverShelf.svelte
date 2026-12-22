<script lang="ts">
	import { albumTitle } from '#lib/releases.ts';
	import MediaCard from './MediaCard.svelte';
	import MediaShelf from './MediaShelf.svelte';
	import { playContainer } from '#lib/client/actions.ts';
	import type { ForgottenAlbum } from '#lib/server/history.ts';

	/**
	 * The home page's "Rediscover", set as the stacks of a library: covers
	 * faded as if left on a shelf in the sun, which take their colour back
	 * under the pointer, and under each a date-due slip with when it was last
	 * played and how often.
	 */
	let { albums }: { albums: ForgottenAlbum[] } = $props();

	const MONTH_MS = 30.44 * 24 * 60 * 60 * 1000;

	/*
	 * A span, not a date. A date written in the server's locale and time zone
	 * and again in the browser's would differ between render and hydration. A
	 * count of months differs only across a month's end.
	 */
	function since(at: number): string {
		const months = Math.round((Date.now() - at) / MONTH_MS);
		if (months < 24) return `${months} months ago`;
		return `${Math.floor(months / 12)} years ago`;
	}
</script>

<div class="stacks">
	<MediaShelf title="Rediscover">
		{#each albums as album (album.id)}
			<MediaCard
				href="/albums/{album.id}"
				title={albumTitle(album)}
				subtitle={album.artist}
				coverArt={album.coverArt}
				transitionId={album.id}
				album={album}
				onplay={() => playContainer('album', album.id)}
			>
				{#snippet detail()}
					<dl class="slip hh-numeric">
						<dt>Last played</dt>
						<dd>{since(album.lastPlayed)}</dd>
						<dt>Plays</dt>
						<dd class="count">{album.plays.toLocaleString()}</dd>
					</dl>
				{/snippet}
			</MediaCard>
		{/each}
	</MediaShelf>
</div>

<style>
	.stacks {
		min-width: 0;
	}

	/*
	 * Faded: most of the colour gone and a little warmth in its place. A filter
	 * on the cover, which holds no glass, and it comes back on the colour curve
	 * as the sleeve lifts. A card on its way to the album page drops it at
	 * once, so the next page receives the sleeve in colour.
	 */
	.stacks :global(.card .cover) {
		filter: grayscale(0.85) sepia(0.2) contrast(0.92);
		transition: filter var(--dur-colour) var(--ease-colour);
	}

	.stacks :global(.card:hover .cover),
	.stacks :global(.card:focus-visible .cover),
	.stacks :global(.card:has(:focus-visible) .cover),
	.stacks :global(.card.launching .cover) {
		filter: none;
	}

	.stacks :global(.card.launching .cover) {
		transition: none;
	}

	/* Nothing lifts under a finger, so the fade is half as deep there. */
	@media (hover: none) {
		.stacks :global(.card .cover) {
			filter: grayscale(0.45) sepia(0.12);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.stacks :global(.card .cover) {
			transition: none;
		}
	}

	/* Cards of one height in the line keep their text at the top. */
	.stacks :global(.card) {
		align-content: start;
	}

	/*
	 * The date-due slip: a dashed rule like the top of a library card, the
	 * two headings in small capitals, and under them the values, ruled off.
	 */
	.slip {
		display: grid;
		grid-template-columns: 1fr auto;
		grid-template-rows: auto auto;
		grid-auto-flow: column;
		column-gap: var(--space-2);
		margin: var(--space-2) 0 0;
		padding: 0.35rem 0 0.3rem;
		border-top: 1px dashed var(--border-strong);
		border-bottom: 1px solid var(--border-hairline);
	}

	.slip dt {
		color: var(--text-faint);
		text-transform: uppercase;
		letter-spacing: 0.1em;
		font-size: 0.5625rem;
	}

	.slip dd {
		margin: 0.1rem 0 0;
		color: var(--text-muted);
		font-size: 0.75rem;
		white-space: nowrap;
	}

	.slip dt:nth-of-type(2),
	.count {
		text-align: right;
	}

	@media (max-width: 36rem) {
		.slip {
			margin-top: var(--space-1);
		}

		.slip dt {
			letter-spacing: 0.04em;
		}

		.slip dd {
			font-size: 0.6875rem;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/* Terminal keeps the cover's colour and uses a plain ruled slip. */
	:global([data-theme='terminal']) .stacks :global(.card .cover),
	:global([data-theme='terminal']) .stacks :global(.card:hover .cover),
	:global([data-theme='terminal']) .stacks :global(.card:focus-visible .cover),
	:global([data-theme='terminal']) .stacks :global(.card:has(:focus-visible) .cover),
	:global([data-theme='terminal']) .stacks :global(.card.launching .cover) {
		filter: none;
	}

	:global([data-theme='terminal']) .slip {
		border-top: 1px solid var(--border-hairline);
		border-bottom: 1px solid var(--border-hairline);
	}

	:global([data-theme='terminal']) .slip dt {
		color: var(--text-muted-raised);
		font-family: var(--font-ui);
		font-size: 0.75rem;
		letter-spacing: 0;
		text-transform: none;
	}

	:global([data-theme='terminal']) .slip dd {
		color: var(--text-default-raised);
		font-size: 0.75rem;
	}

	@media (max-width: 36rem) {
		:global([data-theme='terminal']) .slip {
			grid-template-columns: minmax(0, 1fr) auto;
			column-gap: var(--space-1);
		}

		:global([data-theme='terminal']) .slip dt {
			font-size: 0.6875rem;
			letter-spacing: 0;
		}

		:global([data-theme='terminal']) .slip dd {
			font-size: 0.6875rem;
		}
	}
</style>
