<script lang="ts">
	import type { Snippet } from 'svelte';
	import { goto } from '$app/navigation';
	import Cover from './Cover.svelte';
	import Icon from './Icon.svelte';
	import Sleeve from './Sleeve.svelte';
	import { LAUNCH_MS, sleeveToken, sleeveTransition } from '#lib/client/sleeve-transition.svelte.ts';
	import { ambience } from '#lib/client/ambience.svelte.ts';
	import { warmAlbumCover } from '#lib/client/format.ts';
	import { contextMenu, type MenuAlbum } from '#lib/client/context-menu.svelte.ts';
	import Busy from './Busy.svelte';

	let {
		href,
		title,
		subtitle = null,
		coverArt,
		/** An artist's photo: square at the cards' corner like a cover, with no sleeve and no tilt. */
		portrait = false,
		transitionId = null,
		onplay = null,
		album = null,
		detail
	}: {
		href: string;
		title: string;
		subtitle?: string | null;
		/** Under the title and subtitle, for what a shelf of its own says of each album. */
		detail?: Snippet;
		coverArt: string | null | undefined;
		portrait?: boolean;
		/** Album id, if this card should carry its sleeve into the next page. */
		transitionId?: string | null;
		/** May return a promise; the button shows it is busy until it settles. */
		onplay?: (() => unknown) | null;
		/** The album the card is of, for the menu a right click opens on it. */
		album?: MenuAlbum | null;
	} = $props();

	let launching = $state(false);

	/*
	 * Play resolves the album or artist to its tracks before anything sounds:
	 * one upstream call for an album, one per album for an artist. A second
	 * click during that started a second fetch and a second `playNow`. While it
	 * is out the button stays up, ignores clicks and, past 150ms, turns its icon
	 * into a spinner (the delay is in the CSS, so a fast answer shows none).
	 */
	let pending = $state(false);

	async function play() {
		if (pending || !onplay) return;
		pending = true;
		try {
			await onplay();
		} finally {
			pending = false;
		}
	}
	/*
	 * The sleeve tilts a few degrees toward the pointer while it is lifted, and
	 * settles flat when the pointer leaves. Written as two numbers on the art.
	 * The transform is in CSS, so a card in flight (`launching`) can drop it
	 * before the sleeve is captured.
	 */
	let art = $state<HTMLDivElement | null>(null);
	let card = $state<HTMLAnchorElement | null>(null);

	/*
	 * A finger held on a card opens its menu, as the row's `...` button does on
	 * a phone. The browser's callout and the click that may follow are dropped.
	 */
	let press: { id: number; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null = null;
	let swallowClick = false;
	const LONG_PRESS_MS = 450;

	function pressDown(event: PointerEvent) {
		if (event.pointerType === 'mouse' || !album || !card) return;
		pressUp();
		swallowClick = false;
		press = {
			id: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			timer: setTimeout(() => {
				if (!press || !card || !album) return;
				press = null;
				swallowClick = true;
				contextMenu.openFrom(card, { kind: 'album', album });
			}, LONG_PRESS_MS)
		};
	}

	function pressMove(event: PointerEvent) {
		if (!press || event.pointerId !== press.id) return;
		if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) pressUp();
	}

	function pressUp() {
		if (press) clearTimeout(press.timer);
		press = null;
	}

	function tilt(event: PointerEvent) {
		if (!art || event.pointerType !== 'mouse' || portrait) return;
		const box = art.getBoundingClientRect();
		const x = (event.clientX - box.left) / box.width - 0.5;
		const y = (event.clientY - box.top) / box.height - 0.5;
		art.style.setProperty('--tilt-x', (x * 10).toFixed(2));
		art.style.setProperty('--tilt-y', (y * -10).toFixed(2));
	}
	function untilt() {
		art?.style.removeProperty('--tilt-x');
		art?.style.removeProperty('--tilt-y');
	}

	/** Only for a card that opens an album page, which is one carrying a sleeve. */
	function warm() {
		if (transitionId) warmAlbumCover(coverArt);
	}

	// Stable for this card's lifetime, so a duplicate album in another shelf
	// cannot claim the same view-transition-name.
	const token = sleeveToken();

	/**
	 * Takes over the anchor's navigation, so the record has time to leave the
	 * sleeve before the page changes. Modified clicks are left alone, so
	 * opening in a new tab keeps working.
	 */
	function open(event: MouseEvent) {
		if (swallowClick) {
			swallowClick = false;
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (!transitionId) return;
		if (event.defaultPrevented) return;
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

		event.preventDefault();
		launching = true;
		sleeveTransition.begin(transitionId, token, location.pathname + location.search);
		// This cover is on screen and decoded, so the room starts moving to its
		// colour now and not when its page has loaded.
		ambience.arriving(coverArt, href);
		setTimeout(() => void goto(href), LAUNCH_MS);
	}
</script>

<!-- Album cards fetch the album page's cover size on the way in; see
     `warmAlbumCover`. -->
<a
	bind:this={card}
	class="card hh-media-card"
	class:portrait
	class:launching
	{href}
	onclick={open}
	onpointerenter={warm}
	onfocusin={warm}
	onpointerdown={(event) => {
		warm();
		pressDown(event);
	}}
	onpointermove={(event) => {
		pressMove(event);
		tilt(event);
	}}
	onpointerup={pressUp}
	onpointercancel={pressUp}
	onpointerleave={untilt}
	oncontextmenu={album ? (event) => contextMenu.open(event, { kind: 'album', album }) : undefined}
>
	<div class="art" bind:this={art}>
		{#if portrait}
			<Cover {coverArt} size={384} alt="" radius="var(--r-md)" />
		{:else}
			<Sleeve
				{coverArt}
				size={384}
				alt=""
				{transitionId}
				transitionToken={token}
				{launching}
				radius="var(--r-md)"
			/>
		{/if}
		{#if onplay}
			<button
				class="play"
				class:pending
				onclick={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void play();
				}}
				aria-label="Play {title}"
				aria-busy={pending}
			>
				<span class="glyph"><Icon name="play" size={16} /></span>
				{#if pending}<span class="spinner"><Busy cell={3} /></span>{/if}
			</button>
		{/if}
	</div>
	<div class="text">
		<span class="title hh-clamp-2">{title}</span>
		{#if subtitle}
			<span class="subtitle hh-truncate hh-muted">{subtitle}</span>
		{/if}
		{@render detail?.()}
	</div>
</a>

<style>
	.card {
		display: grid;
		gap: var(--space-3);
		padding: var(--space-2) var(--space-2) var(--space-3);
		border-radius: var(--r-md);
	}

	@media (pointer: coarse) {
		.card {
			-webkit-touch-callout: none;
			-webkit-user-select: none;
			user-select: none;
		}
	}

	/* The record slides out past the card's box, so hovering raises the whole
	   card above its neighbours, or the next one clips the disc. Stacking only. */
	.card:hover,
	.card.launching {
		position: relative;
		z-index: 3;
	}

	/* The lift and the settle back are on the spring. */
	.art {
		position: relative;
		transition:
			transform var(--dur-state) var(--ease-spring),
			scale var(--dur-state) var(--ease-spring);
	}

	/*
	 * The glow under a lifted cover: a shadow of its own, faded by opacity,
	 * under the cover, which is positioned and comes after it.
	 *
	 * As a `drop-shadow` filter on `.art` transitioned from `none`, in Chromium
	 * on 29 September 2026 it drew no shadow for the 340ms transition and then
	 * all of it (brightness under the cover 42, then 65 in one frame). The same
	 * filter at zero at rest did fade, but settled at 81 where the shadow drawn
	 * without a transition is 65. The filter also shaded the sleeve's own drop
	 * below it. 57% here, against its 38%, settles at 64.
	 */
	.art::before {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--r-md);
		box-shadow: 0 0.75rem 1.5rem color-mix(in srgb, var(--accent) 57%, transparent);
		opacity: 0;
		transition: opacity var(--dur-state) var(--ease-out);
		pointer-events: none;
	}

	.portrait .art::before {
		border-radius: var(--r-md);
	}

	.card:hover .art::before {
		opacity: 1;
	}

	/* Pressed, the sleeve gives a little under the pointer before the launch
	   takes it. Touch screens get the opacity cue in `app.css`. */
	@media (hover: hover) {
		.card:active:not(.launching) .art {
			scale: 0.97;
			transition-duration: var(--dur-press);
		}
	}

	/*
	 * The hover cue is the sleeve lifting a couple of pixels, not a wash behind
	 * the card: a tinted panel under one card competes with the single coloured
	 * field the interface is lit by.
	 */
	.card:hover .art {
		transform: perspective(40rem) rotateY(calc(var(--tilt-x, 0) * 1deg)) rotateX(calc(var(--tilt-y, 0) * 1deg))
			translateY(-0.25rem);
	}

	/*
	 * Paper (the light theme): a ring of the pale accent around the cover and
	 * a shade in the brown of the ink below it, in place of the coloured glow,
	 * which on a pale ground read as a stain. See "Paper finish" in app.css.
	 */
	:global([data-theme='light']) .art::before {
		box-shadow: 0 0.6rem 0.9rem rgb(74 52 30 / 0.22);
	}

	:global([data-theme='light']) .card:hover .art :global(.cover) {
		box-shadow:
			0 0 0 3px color-mix(in srgb, var(--accent-quiet) 85%, transparent),
			0 0 14px 2px color-mix(in srgb, var(--accent-quiet) 60%, transparent);
	}

	/*
	 * A band of light crosses the cover as it lifts, from off its left edge to
	 * off its right, once per hover. At rest it waits off the left edge with no
	 * transition, so leaving and coming back sweeps again. The cover clips it.
	 */
	.art :global(.cover::after) {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: inherit;
		background: linear-gradient(
			105deg,
			transparent 30%,
			rgb(255 255 255 / 0.2) 48%,
			rgb(255 255 255 / 0.06) 55%,
			transparent 70%
		);
		translate: -130% 0;
		pointer-events: none;
	}

	.card:hover .art :global(.cover::after) {
		translate: 130% 0;
		/* Steady across, on the colour curve: on the out curve the band crossed
		   most of the cover in the first 130ms. */
		transition: translate 1.1s var(--ease-colour);
	}

	/* A card in flight hands its sleeve to the next page, and an offset on the
	   ancestor would shift the geometry the morph is captured from. */
	.card.launching .art {
		transform: none;
	}

	/* The offset stays: three pixels is a position. The travel between the two
	   positions goes. */
	@media (prefers-reduced-motion: reduce) {
		.art {
			transition: none;
		}
	}

	.play {
		position: absolute;
		left: 0.55rem;
		bottom: 0.55rem;
		z-index: 2;
		display: grid;
		place-items: center;
		width: 2.25rem;
		height: 2.25rem;
		border-radius: 50%;
		background: var(--text-strong);
		color: var(--bg-base);
		box-shadow: var(--shadow-mid);
		opacity: 0;
		transform: translateY(0.3rem);
		transition:
			opacity var(--dur-hover) var(--ease-out),
			transform var(--dur-state) var(--ease-spring);
		padding-left: 2px;
	}

	/*
	 * The quick-play button shows for the keyboard and while it is busy, and
	 * not under the pointer: the cover's light and lift are the hover, and a
	 * click on the card opens the album, whose own Play is one press away.
	 * Hidden, it takes no clicks, so that corner of the cover opens the album
	 * too.
	 */
	.play {
		pointer-events: none;
	}

	.play:focus-visible,
	.play.pending {
		opacity: 1;
		transform: translateY(0);
		pointer-events: auto;
	}

	.glyph,
	.spinner {
		grid-area: 1 / 1;
	}

	.glyph {
		display: grid;
	}

	/* Both halves wait 150ms before they move, so an answer inside that shows
	   the play icon throughout. The spinner is the now-playing panel's, at the
	   button's scale. */
	.pending .glyph {
		animation: pending-hide 0s 150ms forwards;
	}

	/* Shown after 150ms, so a play that starts at once never shows it. */
	.spinner {
		display: grid;
		place-items: center;
		margin-left: -2px;
		opacity: 0;
		animation: pending-show 0s 150ms forwards;
	}

	@keyframes pending-hide {
		to {
			opacity: 0;
		}
	}

	@keyframes pending-show {
		to {
			opacity: 1;
		}
	}

	.text {
		display: grid;
		gap: 0.1rem;
		min-width: 0;
	}

	.portrait .text {
		text-align: center;
	}

	.title {
		color: var(--text-strong);
		font-weight: 500;
		font-size: 0.9375rem;
		line-height: 1.25;
	}

	.subtitle {
		font-size: 0.8125rem;
	}

	/* Three to a row on a phone leaves each card about 110px, and the desktop
	   padding and type took a third of that. */
	@media (max-width: 36rem) {
		.card {
			gap: var(--space-2);
			padding: var(--space-1) var(--space-1) var(--space-2);
		}

		.title {
			font-size: 0.8125rem;
		}

		.subtitle {
			font-size: 0.75rem;
		}

		/* No hover on a phone, and at this size the button covered a third of the
		   sleeve. Tapping the card opens the album. */
		.play {
			display: none;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/*
	 * A card under the pointer is outlined in the accent. The cover stays flat
	 * and in place: the lift, the tilt, the glow under it and the light crossing
	 * it are not drawn.
	 */
	:global([data-theme='terminal']) .art::before,
	:global([data-theme='terminal']) .art :global(.cover::after) {
		display: none;
	}

	:global([data-theme='terminal']) .card:hover .art,
	:global([data-theme='terminal']) .card:active:not(.launching) .art {
		transform: none;
		scale: none;
	}

	:global([data-theme='terminal']) .card:hover .art :global(.cover),
	:global([data-theme='terminal']) .card:focus-visible .art :global(.cover) {
		box-shadow:
			0 0 0 1px var(--border-strong),
			var(--shadow-mid);
	}

	:global([data-theme='terminal']) .card:hover .title {
		color: var(--accent);
	}

	:global([data-theme='terminal']) .play {
		border-radius: 50%;
		background: var(--accent);
		color: var(--accent-contrast);
		padding-left: 2px;
		box-shadow: var(--shadow-mid);
		transform: none;
	}

	:global([data-theme='terminal']) .title {
		font-weight: 500;
		letter-spacing: 0;
	}
</style>
