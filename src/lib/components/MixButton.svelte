<script lang="ts">
	/**
	 * Starts an instant mix: the queue replaced with what the music server
	 * finds like a song, an album or an artist.
	 *
	 * The button reports the outcome itself: the interface has no other place
	 * for a passing message. On Navidrome without an external agent every mix
	 * is empty, and the button says so for four seconds, with the queue left as
	 * it was. The label is a live region, for a screen reader.
	 */
	import { playInstantMix } from '#lib/client/actions.ts';
	import type { MixSeed } from '#lib/types.ts';
	import Icon from './Icon.svelte';

	let {
		of,
		id,
		label = 'Instant mix',
		title,
		variant = 'button'
	}: {
		/** `sound` is a song's "Sounds like this" mix, from sound analysis (#323). */
		of: MixSeed | 'sound';
		id: string;
		label?: string;
		/** The tooltip, where the label alone does not say what the mix is made from; the label otherwise. */
		title?: string;
		/** A glass button among the page's actions, or a line of text at the head of the player's queue. */
		variant?: 'button' | 'inline';
	} = $props();

	let status = $state<'idle' | 'busy' | 'empty' | 'failed'>('idle');
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function start() {
		if (status === 'busy') return;
		clearTimeout(timer);
		status = 'busy';
		try {
			status = (await playInstantMix(of, id)) ? 'idle' : 'empty';
		} catch {
			status = 'failed';
		}
		if (status !== 'idle') timer = setTimeout(() => (status = 'idle'), 4000);
	}

	$effect(() => () => clearTimeout(timer));

	const text = $derived(
		status === 'busy'
			? 'Finding similar music…'
			: status === 'empty'
				? of === 'sound'
					? 'Nothing measured sounds like it'
					: 'Nothing similar on your music server'
				: status === 'failed'
					? 'The music server did not answer'
					: label
	);

	// A sound-analysis mix is built from the measured audio, so it takes the
	// level meter; a server mix takes the radio waves.
	const icon = $derived(of === 'sound' ? 'wave' : 'radio');
</script>

<button
	class={variant === 'button' ? 'hh-button mix' : 'mix inline'}
	class:quiet={status === 'empty' || status === 'failed'}
	class:talking={status !== 'idle'}
	type="button"
	onclick={start}
	aria-busy={status === 'busy'}
	title={variant === 'button' ? (title ?? label) : undefined}
>
	<Icon name={icon} size={16} />
	<span class="label" aria-live="polite">{text}</span>
</button>

<style>
	.mix {
		white-space: nowrap;
	}

	/* The same size and corners as the actions it sits among on the album and
	   artist pages, which size theirs in their own scoped styles. */
	.hh-button.mix {
		padding: 0.55rem 1.05rem;
		border-radius: var(--r-md);
	}

	/* An icon among icons on a phone, as the album page's other actions are,
	   until it has something to say: then the words show for their four
	   seconds, and the row makes room. */
	@media (max-width: 36rem) {
		.hh-button.mix:not(.talking) {
			width: 2.75rem;
			height: 2.75rem;
			padding: 0;
			justify-content: center;
		}

		.hh-button.mix:not(.talking) .label {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip-path: inset(50%);
			white-space: nowrap;
		}

		.hh-button.mix :global(svg) {
			width: 1.25rem !important;
			height: 1.25rem !important;
		}
	}

	.mix[aria-busy='true'] {
		cursor: progress;
	}

	.mix.quiet {
		color: var(--text-muted);
	}

	/* An icon among the queue's actions: the label stays for a screen reader
	   and the tooltip, and shows for the four seconds a mix has something to
	   say, as the page button does on a phone. */
	.inline {
		position: relative;
		display: inline-grid;
		place-items: center;
		width: 1.75rem;
		height: 1.75rem;
		padding: 0;
		border-radius: var(--r-pill);
		font-size: 0.75rem;
		color: var(--text-muted);
		transition:
			color var(--transition),
			background-color var(--transition),
			text-shadow var(--transition);
	}

	.inline:hover,
	.inline:focus-visible {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
		background: color-mix(in srgb, var(--bg-raised) 55%, transparent);
	}

	.inline .label {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}

	.inline.talking {
		display: inline-flex;
		width: auto;
		height: auto;
		align-items: center;
		gap: var(--space-1);
		padding: 0.2rem 0.55rem;
		background: color-mix(in srgb, var(--bg-raised) 55%, transparent);
	}

	.inline.talking .label {
		position: static;
		width: auto;
		height: auto;
		overflow: visible;
		clip-path: none;
		white-space: nowrap;
	}
</style>
