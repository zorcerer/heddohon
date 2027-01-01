<script lang="ts">
	import { page } from '$app/state';
	import { albumTitle } from '#lib/releases.ts';
	import type { Album } from '#lib/types.ts';
	import Cover from './Cover.svelte';
	import HalftoneArt from './HalftoneArt.svelte';
	import { ambience } from '#lib/client/ambience.svelte.ts';
	import { warmAlbumCover } from '#lib/client/format.ts';
	import { contextMenu } from '#lib/client/context-menu.svelte.ts';

	/**
	 * An album at list size: a small cover beside its title and artist, for a
	 * column of places to go back to, where six full cards would take a screen.
	 * It opens the album. Playing is on the album page, as on the cards.
	 */
	let { album }: { album: Album } = $props();
	const glitch = $derived(page.data.settings?.theme === 'glitch' && Boolean(album.coverArt));

	/** Same as a card: the room starts on this cover's colour at the click. */
	function open(event: MouseEvent) {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		ambience.arriving(album.coverArt, `/albums/${album.id}`);
	}
</script>

<a
	class="tile"
	href="/albums/{album.id}"
	onclick={open}
	onpointerenter={() => warmAlbumCover(album.coverArt)}
	onfocusin={() => warmAlbumCover(album.coverArt)}
	oncontextmenu={(event) => contextMenu.open(event, { kind: 'album', album })}
>
	<div class="thumb">
		{#if glitch}
			<HalftoneArt coverArt={album.coverArt} size={96} radius="var(--r-sm)" />
		{:else}
			<Cover coverArt={album.coverArt} size={96} alt="" radius="var(--r-sm)" />
		{/if}
	</div>
	<span class="text">
		<span class="title hh-truncate">{albumTitle(album)}</span>
		{#if album.artist}
			<span class="artist hh-truncate hh-muted">{album.artist}</span>
		{/if}
	</span>
</a>

<style>
	.tile {
		position: relative;
		isolation: isolate;
		display: grid;
		grid-template-columns: 3rem minmax(0, 1fr);
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-1);
		padding-right: var(--space-3);
		/* Concentric with the 4px padding and the cover's 9px radius. */
		border-radius: var(--r-md);
		text-decoration: none;
	}

	/* The track rows' hover: a wash in the accent that opens from the left. */
	.tile::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: -1;
		border-radius: inherit;
		background: linear-gradient(
			90deg,
			color-mix(in srgb, var(--accent) 13%, transparent),
			color-mix(in srgb, var(--accent) 4%, transparent) 55%,
			transparent
		);
		transform-origin: left center;
		opacity: 0;
		scale: 0.97 1;
		pointer-events: none;
		transition:
			opacity var(--dur-state) var(--ease-out),
			scale var(--dur-state) var(--ease-out);
	}

	.tile:hover::before,
	.tile:focus-visible::before {
		opacity: 1;
		scale: 1;
	}

	.thumb {
		position: relative;
		display: block;
		aspect-ratio: 1;
		transition:
			translate var(--dur-state) var(--ease-spring),
			scale var(--dur-state) var(--ease-spring);
	}

	/* The glow under the lifted cover, faded by opacity: a `drop-shadow` filter
	   transitioned from `none` snapped on in Chromium (see MediaCard). */
	.thumb::before {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--r-sm);
		box-shadow: 0 0.4rem 0.8rem color-mix(in srgb, var(--accent) 38%, transparent);
		opacity: 0;
		transition: opacity var(--dur-state) var(--ease-out);
		pointer-events: none;
	}

	.tile:hover .thumb {
		translate: 0 -2px;
	}

	.tile:active .thumb {
		scale: 0.96;
		transition-duration: var(--dur-press);
	}

	.tile:hover .thumb::before {
		opacity: 1;
	}

	.text {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}

	.title {
		color: var(--text-strong);
		font-weight: 500;
		font-size: 0.9375rem;
		line-height: 1.25;
		transition:
			color var(--transition),
			text-shadow var(--transition);
	}

	.tile:hover .title,
	.tile:focus-visible .title {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	.artist {
		font-size: 0.8125rem;
		line-height: 1.3;
	}

	@media (prefers-reduced-motion: reduce) {
		.thumb {
			transition: none;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/* A line of a listing, as a track row is in this theme: hover is a flat step
	   of the ground, and the cover stays where it is and casts nothing. */
	:global([data-theme='terminal']) .tile::before {
		background: var(--bg-hover);
		scale: none;
		transition: opacity var(--dur-hover) var(--ease-out);
	}

	:global([data-theme='terminal']) .tile:hover .thumb {
		translate: none;
	}

	:global([data-theme='terminal']) .thumb::before {
		display: none;
	}
</style>
