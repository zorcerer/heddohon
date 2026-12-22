<script lang="ts">
	import { isPending, isStarred, setStarred } from '#lib/client/favourites.svelte.ts';
	import type { StarKind } from '#lib/types.ts';
	import PulseHeart from './bits/PulseHeart.svelte';

	let {
		id,
		kind,
		starred = false,
		size = 18,
		labelled = false
	}: {
		id: string;
		kind: StarKind;
		starred?: boolean;
		size?: number;
		/**
		 * Among a page's actions, where Terminal draws a labelled matte key and
		 * a heart alone was the one that was not. The word is drawn in Terminal
		 * only; the other themes keep the glyph.
		 */
		labelled?: boolean;
	} = $props();

	// Optimistic: the heart flips at once and reverts if the server refuses. The
	// state is kept per item in favourites.svelte.ts, since the player passes
	// this one instance a new `id` at each track change.
	const active = $derived(isStarred(kind, id, starred));
	const name = $derived(active ? 'Remove from favourites' : 'Add to favourites');
</script>

<!-- Svelte Bits' PulseHeart: the heart contracts to a dot and pulses back in its new state. -->
<PulseHeart
	liked={active}
	onChange={(liked) => void setStarred(kind, id, liked)}
	disabled={isPending(kind, id)}
	showCount={false}
	// PulseHeart's heart fills its box where the icon set's leaves a margin;
	// beside a word, as the glyphs of the other actions are, a little larger.
	size={Math.round(size * (labelled ? 0.85 : 0.7))}
	corner={6}
	// A place that colours what it holds (the player's rounds) sets these.
	idleColor="var(--fav-idle, var(--text-faint))"
	likedColor="var(--fav-liked, var(--favourite, var(--danger)))"
	pillColor="transparent"
	textColor="currentColor"
	label={name}
	title={name}
	contained
	className={`fav${labelled ? ' labelled' : ''}${active ? ' active' : ''}`}
>
	{#if labelled}<span class="label" aria-hidden="true">{active ? 'favourited' : 'favourite'}</span>{/if}
</PulseHeart>

<style>
	/* The heart's colours, its press and its swell are PulseHeart's own. */
	:global(.fav) {
		border-radius: var(--r-sm);
	}

	:global(.fav .label) {
		display: none;
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/* In Terminal the labelled heart is a normal matte key, matching the album's
	   buttons: neutral raised face, hairline frame, neutral hover. */
	:global([data-theme='terminal'] .fav.labelled) {
		--fav-idle: var(--text-faint-raised);
		--fav-liked: var(--favourite-raised);
		gap: 0.4rem;
		padding: 0.5rem 0.8rem;
		border: 1px solid var(--border-strong);
		border-radius: var(--r-sm);
		background: var(--bg-raised);
		color: var(--text-default-raised);
		font-size: 0.8125rem;
		font-weight: 500;
		text-transform: capitalize;
		white-space: nowrap;
		transition:
			background-color var(--transition),
			border-color var(--transition),
			color var(--transition);
	}

	:global([data-theme='terminal'] .fav.labelled .label) {
		display: inline;
	}

	:global([data-theme='terminal'] .fav.labelled > span:first-child) {
		padding: 0;
	}

	:global([data-theme='terminal'] .fav.labelled::before),
	:global([data-theme='terminal'] .fav.labelled::after) {
		content: none;
	}

	:global([data-theme='terminal'] .fav.labelled:hover),
	:global([data-theme='terminal'] .fav.labelled:focus-visible) {
		border-color: var(--text-faint-raised);
		background: var(--bg-hover);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal'] .fav.labelled:active) {
		background: var(--bg-active);
		color: var(--text-strong-raised);
	}

	/* On a phone the actions are glyphs in keys, and so is this one. */
	@media (max-width: 36rem) {
		:global([data-theme='terminal'] .fav.labelled) {
			justify-content: center;
			width: 2.75rem;
			height: 2.75rem;
			padding: 0;
		}

		:global([data-theme='terminal'] .fav.labelled .label) {
			display: none;
		}
	}
</style>
