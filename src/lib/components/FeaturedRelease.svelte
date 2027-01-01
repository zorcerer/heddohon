<script lang="ts">
	import { albumTitle } from '#lib/releases.ts';
	import { contextMenu } from '#lib/client/context-menu.svelte.ts';
	/**
	 * One release given a panel of its own: its artwork fills the panel, cropped
	 * and zoomed in past its edges, with the details over the darker lower
	 * corner. The page's only poster-scale element.
	 */
	import type { Album } from '#lib/types.ts';
	import { page } from '$app/state';
	import Cover from './Cover.svelte';
	import HalftoneArt from './HalftoneArt.svelte';
	import Icon from './Icon.svelte';

	let {
		album,
		onplay
	}: { album: Album; onplay: () => void } = $props();
	const glitch = $derived(page.data.settings?.theme === 'glitch' && Boolean(album.coverArt));

	const facts = $derived(
		[album.genre, album.songCount ? `${album.songCount} tracks` : null].filter(Boolean) as string[]
	);
</script>

<!-- Measured by the space it is given: the home page may set it beside a
     column instead of across the page. -->
<div class="frame">
	<!-- The menu is a second way to what the panel's own link and button do. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<section class="featured" oncontextmenu={(event) => contextMenu.open(event, { kind: 'album', album })}>
		<!-- 640px at twice the density: the panel is up to about 900px wide, and
		     the zoom crops a fifth of the picture away. -->
		<div class="art" aria-hidden="true">
			{#if glitch}
				<HalftoneArt coverArt={album.coverArt} size={640} radius="0" />
			{:else}
				<Cover coverArt={album.coverArt} size={640} hidpi fill radius="0" alt="" />
			{/if}
		</div>
		<div class="scrim" aria-hidden="true"></div>

		<!-- The whole panel opens the album. The links and the button in the
		     details sit above this and keep their own clicks. -->
		<a class="open" href="/albums/{album.id}" aria-label="Open {albumTitle(album)}"></a>

		<div class="body">
			<a href="/albums/{album.id}" tabindex="-1">
				<h2 class="hh-display title">{albumTitle(album)}</h2>
			</a>

			{#if album.artist}
				<p class="artist">
					{#if album.artistId}
						<a href="/artists/{album.artistId}">{album.artist}</a>
					{:else}
						{album.artist}
					{/if}
				</p>
			{/if}

			{#if facts.length > 0}
				<p class="facts hh-numeric">
					{#each facts as fact, i (fact)}
						{#if i > 0}<span class="dot" aria-hidden="true">·</span>{/if}{fact}
					{/each}
				</p>
			{/if}

			<button class="hh-button hh-button--primary play" onclick={onplay}>
				<Icon name="play" size={16} />
				Play release
			</button>
		</div>
	</section>
</div>

<style>
	.frame {
		container-type: inline-size;
		/* Beside a taller column, the panel takes that height. */
		height: 100%;
	}

	/*
	 * Not glass: the artwork is the surface. The text over it is light in both
	 * themes, since what it sits on is the darkened picture, not the room.
	 */
	.featured {
		position: relative;
		isolation: isolate;
		overflow: hidden;
		display: grid;
		align-items: end;
		height: 100%;
		min-height: 18rem;
		box-sizing: border-box;
		padding: var(--space-5);
		border-radius: var(--r-xl);
		border: 1px solid var(--border-hairline);
		background: var(--bg-surface);
		box-shadow: var(--shadow-mid);
	}

	/*
	 * Zoomed in past the panel's edges and settling a little on arrival, then
	 * drifting in further under the pointer. A transform on a layer of its own,
	 * so neither step repaints the picture. It holds no glass, and the only
	 * glass over it is the play button, whose solid fill hides it.
	 *
	 * The arrival fills backwards only. Filled forwards too, the finished
	 * animation kept hold of `scale` with an end keyframe that follows the
	 * hover value, so a hover jumped to 1.2 and the transition never ran.
	 */
	.art {
		position: absolute;
		inset: 0;
		z-index: -2;
		scale: 1.14;
		animation: featured-settle calc(var(--dur-colour) * 2) var(--ease-out) backwards;
		transition: scale calc(var(--dur-colour) * 1.5) var(--ease-colour);
		will-change: scale;
	}

	.art :global(.cover),
	.art :global(.halftone-art) {
		width: 100%;
		height: 100%;
		border-radius: 0;
	}

	@keyframes featured-settle {
		from {
			scale: 1.26;
		}
	}

	/* Pressed, the panel answers at once: a hand on the artwork, before the
	   album opens. Matches the hover values' direction, in reverse. */
	.featured:active .art {
		scale: 1.18;
		transition-duration: var(--dur-state);
	}

	.featured:active .scrim {
		opacity: 0.9;
		transition-duration: var(--dur-state);
	}

	@media (hover: hover) {
		.featured:hover .art {
			scale: 1.2;
		}

		/* The shade lifts as the picture comes closer. At 0.8 the details keep
		   the darkest corner behind them. */
		.featured:hover .scrim {
			opacity: 0.8;
		}
	}

	/*
	 * Darkest in the lower left, where the details are, and clear in the upper
	 * right. A touch of the accent in the dark, so the shade is the room's and
	 * not plain black.
	 */
	.scrim {
		position: absolute;
		inset: 0;
		z-index: -1;
		background:
			linear-gradient(
				to top,
				color-mix(in srgb, var(--accent) 8%, rgb(6 8 10 / 0.9)) 0%,
				rgb(6 8 10 / 0.5) 42%,
				rgb(6 8 10 / 0.08) 78%
			),
			linear-gradient(to right, rgb(6 8 10 / 0.45), transparent 65%);
		transition: opacity calc(var(--dur-colour) * 1.5) var(--ease-colour);
	}

	.open {
		position: absolute;
		inset: 0;
		z-index: 0;
		border-radius: inherit;
	}

	.open:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -4px;
	}

	/* Above the panel's link; only its own links and button take the pointer. */
	.body {
		position: relative;
		z-index: 1;
		display: grid;
		gap: var(--space-2);
		justify-items: start;
		min-width: 0;
		max-width: 38rem;
		pointer-events: none;
		color: rgb(255 255 255 / 0.92);
		text-shadow: 0 1px 14px rgb(0 0 0 / 0.35);
	}

	.body a,
	.body button {
		pointer-events: auto;
	}

	.title {
		/* Poster scale: this is the largest type anywhere in the app. */
		font-size: clamp(2rem, 1rem + 5cqw, 4.25rem);
		line-height: 1.02;
		letter-spacing: -0.035em;
		margin: 0.1rem 0 0;
		color: #fff;
	}

	.artist {
		margin: 0;
		font-size: 1.0625rem;
		line-height: 1.35;
		font-weight: 500;
	}

	.artist a:hover {
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.facts {
		margin: 0;
		font-size: 0.75rem;
		color: rgb(255 255 255 / 0.66);
	}

	.dot {
		margin: 0 0.4rem;
	}

	.play {
		margin-top: var(--space-3);
		padding: 0.625rem 1.25rem;
		border-radius: var(--r-md);
		text-shadow: none;
	}

	@container (max-width: 30rem) {
		.featured {
			min-height: 15rem;
			padding: var(--space-4);
		}

		.title {
			font-size: clamp(1.75rem, 0.9rem + 6cqw, 2.5rem);
		}

		.play {
			margin-top: var(--space-2);
			padding: 0.5rem 1rem;
		}
	}

	@media (pointer: coarse) {
		.play {
			min-height: 2.75rem;
			padding-inline: 1.25rem;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.art,
		.scrim {
			animation: none;
			transition: none;
		}
	}
</style>
