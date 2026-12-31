<script lang="ts">
	/**
	 * Album art outside the player in Glitch: Svelte Bits' HalftoneReveal,
	 * printed in small black-and-white dots. The rest of the themes keep the
	 * plain Cover and Sleeve, so this mounts only where it is shown.
	 */
	import { coverUrl } from '#lib/client/format.ts';
	import HalftoneReveal from './bits/HalftoneReveal.svelte';
	import Cover from './Cover.svelte';

	let {
		coverArt,
		size = 384,
		alt = '',
		radius = 'var(--r-md)'
	}: {
		coverArt: string | null | undefined;
		size?: number;
		alt?: string;
		radius?: string;
	} = $props();

	const src = $derived(coverUrl(coverArt, size));
</script>

<div class="halftone-art" style:border-radius={radius} role={alt ? 'img' : undefined} aria-label={alt || undefined}>
	{#if src}
		<!-- The plain cover shows while the print loads, and stands in when
		     WebGL is unavailable. -->
		<Cover coverArt={coverArt} size={size} alt="" {radius} fill />
		<div class="print">
			<HalftoneReveal
				{src}
				mode="mono"
				shape="dot"
				cellSize={4}
				angle={45}
				dotScale={0.72}
				inkColor="#ffffff"
				paperColor="#000000"
				contrast={1.15}
				revealRadius={140}
				softness={0.6}
				linger={0.9}
				clickBurst={false}
				intro={false}
			/>
		</div>
	{:else}
		<Cover coverArt={null} size={size} alt="" {radius} />
	{/if}
</div>

<style>
	.halftone-art {
		position: relative;
		width: 100%;
		height: 100%;
		overflow: hidden;
		background: #000;
	}

	.halftone-art :global(.cover) {
		position: absolute;
		inset: 0;
		border: none;
		border-radius: inherit;
	}

	.print {
		position: absolute;
		inset: 0;
	}

	.halftone-art :global(canvas) {
		border-radius: inherit;
	}
</style>
