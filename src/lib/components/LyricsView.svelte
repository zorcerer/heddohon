<script lang="ts">
	/**
	 * Lyrics, in the player panel's stage, where they take the artwork's place
	 * as the queue does.
	 *
	 * As a floating sheet it had to be positioned clear of the player's
	 * controls at every width, and on a narrow screen, where the player is
	 * itself a sheet, it covered the transport. The tool row closes it, and the
	 * stage is a fixed area, so there is no Escape, close button or size toggle
	 * on a wide screen.
	 *
	 * The look follows Apple's lyrics page, centred: no heading or rule, large
	 * display type, the sung line lifted and scaled while the rest recede, and
	 * a soft wash of the cover's colour behind the words. The scroll box fades
	 * at its top and bottom, and a tall block of padding lets the first and last
	 * lines sit in the middle of the stage as the active one does. Synced
	 * lyrics follow playback, and clicking a timed line seeks to it.
	 */
	import { activeLineIndex, lyricsWindow } from '#lib/client/lyrics.svelte.ts';
	import { player } from '#lib/client/player.svelte.ts';
	import { formatDuration } from '#lib/client/format.ts';
	import { prefersReducedMotion } from '#lib/client/sleeve-transition.svelte.ts';
	import Icon from './Icon.svelte';

	/**
	 * Given, a close key over the top right of the words: on a phone, where the
	 * artwork opens the lyrics and a tap on a line seeks to it (2026-11-28).
	 */
	let { onclose = null }: { onclose?: (() => void) | null } = $props();

	let scroller = $state<HTMLElement | null>(null);
	/** Cleared a few seconds after the reader stops touching the lyrics. */
	let resumeTimer: ReturnType<typeof setTimeout> | null = null;

	const song = $derived(player.current);
	const active = $derived(activeLineIndex(lyricsWindow.lyrics, player.currentTime));

	// Follow the track: a new song while this is open loads its lyrics.
	$effect(() => {
		const current = player.current;
		if (lyricsWindow.open) void lyricsWindow.load(current);
	});

	/**
	 * Follows the playhead, centring the line being sung. `scrollIntoView`
	 * scrolls every scrollable ancestor, so it would also drag the library page
	 * behind the panel. This sets `scrollTop` on this container only, measured
	 * from the two boxes so the body's padding and mask do not shift the target.
	 */
	$effect(() => {
		if (active < 0 || !scroller || !lyricsWindow.following) return;
		const line = scroller.querySelector<HTMLElement>(`[data-line="${active}"]`);
		if (!line) return;
		const box = scroller.getBoundingClientRect();
		const rect = line.getBoundingClientRect();
		const top = scroller.scrollTop + rect.top - box.top - (box.height - rect.height) / 2;
		scroller.scrollTo({
			top: Math.max(0, top),
			behavior: prefersReducedMotion() ? 'auto' : 'smooth'
		});
	});

	/**
	 * Any deliberate scroll hands control to the reader. Following resumes by
	 * itself shortly after they stop.
	 */
	function onUserScroll() {
		lyricsWindow.following = false;
		if (resumeTimer) clearTimeout(resumeTimer);
		resumeTimer = setTimeout(() => {
			lyricsWindow.following = true;
			resumeTimer = null;
		}, 6000);
	}

	$effect(() => () => {
		if (resumeTimer) clearTimeout(resumeTimer);
	});

	/**
	 * Jumping to a line says where the reader wants to be, so following resumes
	 * at once: otherwise the pointerdown before the click suspends it for six
	 * seconds.
	 */
	function seekToLine(timeMs: number | null) {
		player.seek((timeMs ?? 0) / 1000);
		if (resumeTimer) clearTimeout(resumeTimer);
		resumeTimer = null;
		lyricsWindow.following = true;
	}
</script>

<div class="lyrics">
	<div class="ambient" aria-hidden="true"></div>

	{#if !lyricsWindow.following}
		<span class="paused hh-numeric">following paused</span>
	{/if}

	{#if onclose}
		<button class="close" type="button" onclick={onclose} aria-label="Close the lyrics" title="Close the lyrics">
			<Icon name="close" size={18} />
		</button>
	{/if}

	<!--
		Focusable on purpose. A plain (unsynced) sheet has no focusable children,
		so without a tab stop the scroll container is unreachable from the
		keyboard, which WCAG 2.1.1 does not allow for scrollable regions. The two
		rules below do not model scrollable regions.
	-->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<div
		class="body"
		bind:this={scroller}
		role="region"
		aria-label="Lyrics"
		tabindex="0"
		onwheel={onUserScroll}
		ontouchmove={onUserScroll}
		onkeydown={onUserScroll}
		onpointerdown={onUserScroll}
	>
		{#if lyricsWindow.loading}
			<p class="notice hh-muted">Looking for lyrics…</p>
		{:else if lyricsWindow.error}
			<p class="notice" role="alert">{lyricsWindow.error}</p>
		{:else if !song}
			<p class="notice hh-muted">Nothing playing.</p>
		{:else if !lyricsWindow.lyrics || lyricsWindow.lyrics.lines.length === 0}
			<p class="notice hh-muted">No lyrics for this track.</p>
		{:else}
			{@const lyrics = lyricsWindow.lyrics}
			<ol class="lines" class:synced={lyrics.synced}>
				{#each lyrics.lines as line, index (index)}
					<li data-line={index}>
						{#if lyrics.synced && line.timeMs !== null}
							<button
								class="line"
								class:active={index === active}
								class:past={index < active}
								aria-current={index === active ? 'true' : undefined}
								onclick={() => seekToLine(line.timeMs)}
								title="Jump to {formatDuration((line.timeMs ?? 0) / 1000)}"
							>
								<span class="text">{line.text || '♪'}</span>
							</button>
						{:else}
							<p class="line static"><span class="text">{line.text || ' '}</span></p>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
	</div>
</div>

<style>
	.lyrics {
		position: relative;
		display: flex;
		flex: 1;
		flex-direction: column;
		min-height: 0;
		height: 100%;
		overflow: hidden;
		/* The scroll box reads cqh from here: the stage's height, whatever the width. */
		container-type: size;
	}

	/* A soft wash of the cover's colour, as the blurred artwork behind Apple's
	   lyrics. It fades to nothing so the panel's own glass still shows through. */
	.ambient {
		position: absolute;
		inset: -15%;
		z-index: 0;
		pointer-events: none;
		background:
			radial-gradient(
				48% 44% at 28% 24%,
				color-mix(
					in srgb,
					hsl(var(--art-h) min(calc(var(--art-s) + 18%), 60%) calc(var(--art-l) + 8%))
						calc(var(--ambience-strength) * 0.72),
					transparent
				),
				transparent 70%
			),
			radial-gradient(
				54% 48% at 74% 78%,
				color-mix(
					in srgb,
					hsl(calc(var(--art-h) + 32) var(--art-s) calc(var(--art-l) - 6%))
						calc(var(--ambience-strength) * 0.56),
					transparent
				),
				transparent 72%
			);
		opacity: 0.9;
	}

	/* On a phone the key floats over the words, clear of the sheet's handle;
	   its 44px touch area stays inside the corner without a negative margin. */
	.close {
		position: absolute;
		top: 0.25rem;
		right: 0.25rem;
		z-index: 4;
		display: grid;
		place-items: center;
		width: 2.75rem;
		height: 2.75rem;
		padding: 0;
		border: 0;
		border-radius: var(--r-pill);
		background: color-mix(in srgb, var(--bg-raised) 42%, transparent);
		color: var(--text-default);
		cursor: pointer;
		transition:
			color var(--transition),
			background var(--transition);
	}

	.close:hover {
		color: var(--text-strong);
		background: color-mix(in srgb, var(--bg-raised) 62%, transparent);
	}

	.close:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	.paused {
		position: absolute;
		top: var(--space-2);
		left: 50%;
		z-index: 3;
		transform: translateX(-50%);
		padding: 0.2rem 0.65rem;
		border-radius: var(--r-pill);
		background: color-mix(in srgb, var(--bg-raised) 52%, transparent);
		color: var(--text-muted);
		font-size: 0.6875rem;
		white-space: nowrap;
		pointer-events: none;
	}

	.body {
		position: relative;
		z-index: 1;
		overflow-y: auto;
		overflow-x: hidden;
		min-height: 0;
		flex: 1;
		/* Half a stage over and under the list, so the first and last lines can
		   reach the middle. The half-line part is half a line box: the largest
		   type at 1.35 with 0.35rem padding, over two. */
		padding-block: calc(50cqh - 1.35rem);
		/* The words dissolve at the edges instead of clipping. */
		-webkit-mask-image: linear-gradient(
			to bottom,
			transparent 0,
			#000 12%,
			#000 88%,
			transparent 100%
		);
		mask-image: linear-gradient(to bottom, transparent 0, #000 12%, #000 88%, transparent 100%);
	}

	.notice {
		margin: 0;
		padding: var(--space-4) 0;
		text-align: center;
		font-size: 0.9375rem;
	}

	.lines {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
	}

	.line {
		display: block;
		width: 100%;
		margin: 0;
		text-align: center;
		padding: 0.35rem 0.5rem;
		border: 0;
		background: none;
		border-radius: var(--r-sm);
		font-family: var(--font-display);
		font-size: clamp(1.1875rem, 6.1cqw, 1.5rem);
		font-weight: 700;
		line-height: 1.35;
		letter-spacing: -0.015em;
		color: var(--text-default);
		transition:
			color var(--transition),
			text-shadow var(--transition);
	}

	.text {
		display: inline-block;
		max-width: 100%;
		text-wrap: balance;
		transform-origin: center;
		transition: transform var(--dur-state) var(--ease-out);
	}

	.line.static {
		color: var(--text-default);
		font-weight: 600;
	}

	/* Synced lyrics dim what has come and recede what has gone; the line being
	   sung is lifted in weight and scale, with no capsule behind it. */
	.synced .line {
		color: color-mix(in srgb, var(--text-default) 50%, transparent);
	}

	.synced .line.past {
		color: color-mix(in srgb, var(--text-default) 32%, transparent);
	}

	.synced .line.active {
		color: var(--text-strong);
		text-shadow: var(--text-shade);
	}

	.synced .line.active .text {
		transform: scale(1.045);
	}

	.synced button.line:hover {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	.synced button.line:focus-visible {
		outline-offset: -2px;
	}

	/* Terminal is an opaque matte panel: no wash of cover colour behind the
	   words, only the type. */
	:global([data-theme='terminal']) .ambient {
		display: none;
	}

	@media (prefers-reduced-motion: reduce) {
		.body {
			scroll-behavior: auto;
		}

		.text,
		.line {
			transition: none;
		}
	}
</style>
