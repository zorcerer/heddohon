<script lang="ts">
	/**
	 * Lyrics, in the player panel's stage, where they take the artwork's place
	 * as the queue does.
	 *
	 * As a floating sheet it had to be positioned clear of the player's
	 * controls at every width, and on a narrow screen, where the player is
	 * itself a sheet, it covered the transport. The tool row closes it, and the
	 * stage is a fixed area, so there is no Escape, close button or size toggle.
	 *
	 * Synced lyrics follow playback, and clicking a timed line seeks to it.
	 */
	import { activeLineIndex, lyricsWindow } from '#lib/client/lyrics.svelte.ts';
	import { player } from '#lib/client/player.svelte.ts';
	import { formatDuration } from '#lib/client/format.ts';
	import { prefersReducedMotion } from '#lib/client/sleeve-transition.svelte.ts';
	import Icon from './Icon.svelte';

	/**
	 * Given, a close key at the end of the heading's row: on a phone, where the
	 * artwork opens the lyrics and a tap on a line seeks to it (2026-11-28). In
	 * the row, above its rule, so the rule does not run into the key.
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
	 * behind the panel. This sets `scrollTop` on this container only.
	 */
	$effect(() => {
		if (active < 0 || !scroller || !lyricsWindow.following) return;
		const line = scroller.querySelector<HTMLElement>(`[data-line="${active}"]`);
		if (!line) return;
		const top = line.offsetTop - (scroller.clientHeight - line.offsetHeight) / 2;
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
	<div class="head">
		<span class="hh-eyebrow">Lyrics</span>
		{#if !lyricsWindow.following}
			<span class="hh-numeric hh-muted paused">following paused</span>
		{/if}
		{#if onclose}
			<button class="close" type="button" onclick={onclose} aria-label="Close the lyrics" title="Close the lyrics">
				<Icon name="close" size={18} />
			</button>
		{/if}
	</div>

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
								onclick={() => seekToLine(line.timeMs)}
								title="Jump to {formatDuration((line.timeMs ?? 0) / 1000)}"
							>
								{line.text || '♪'}
							</button>
						{:else}
							<p class="line static">{line.text || ' '}</p>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
	</div>
</div>

<style>
	.lyrics {
		display: flex;
		flex-direction: column;
		min-height: 0;
		gap: var(--space-2);
		/* The artwork bleeds to the panel's edges; text must not. */
		padding: var(--space-4) var(--space-4) 0;
	}

	.head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-3);
		padding-bottom: var(--space-2);
		border-bottom: 1px solid var(--border-hairline);
	}

	/* The close key ends the row: centred on the heading's line, its 44px touch
	   area kept by a negative margin so the row, and its rule, stay where they were. */
	.close {
		/* Over the sheet's handle (`.grabber`, z-index 3), which its touch area
		   reaches under: a tap on its top edge closes the lyrics, not the sheet. */
		position: relative;
		z-index: 4;
		align-self: center;
		margin: -0.75rem -0.625rem -0.75rem auto;
		width: 2.75rem;
		height: 2.75rem;
		display: grid;
		place-items: center;
		padding: 0;
		border: 0;
		background: none;
		color: var(--text-muted);
		border-radius: var(--r-sm);
		cursor: pointer;
	}

	.close:hover {
		color: var(--text-strong);
	}

	.close:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}

	.paused {
		font-size: 0.6875rem;
	}

	.body {
		overflow-y: auto;
		min-height: 0;
		flex: 1;
	}

	.notice {
		margin: 0;
		padding: var(--space-5) 0;
		text-align: center;
		font-size: 0.875rem;
	}

	.lines {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.1rem;
	}

	.line {
		display: block;
		width: 100%;
		/* Centred in the column, and a line that wraps is broken into parts of
		   about one length, where the browser can (`balance`). */
		text-align: center;
		text-wrap: balance;
		padding: 0.25rem 0.4rem;
		border-radius: var(--r-sm);
		/* A column this narrow wants shorter lines than the old sheet's did. */
		font-size: 0.9375rem;
		line-height: 1.5;
		color: var(--text-muted);
		transition:
			color var(--transition),
			background var(--transition);
	}

	.line.static {
		margin: 0;
		color: var(--text-default);
	}

	/* Synced lyrics dim what has gone by and lift what is being sung. */
	.synced .line.past {
		color: var(--text-faint);
	}

	.synced .line.active {
		color: var(--text-strong);
		font-weight: 600;
		background: color-mix(in srgb, hsl(var(--art-h) var(--art-s) var(--art-l)) 16%, transparent);
	}

	.synced button.line:hover {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	@media (prefers-reduced-motion: reduce) {
		.body {
			scroll-behavior: auto;
		}
	}
</style>
