<script lang="ts">
	/**
	 * A subtle CRT Warp laid over the whole Glitch interface. It takes no
	 * pointer events and only adds light, so the TUI beneath stays readable.
	 * Its field is flat (`waveAmplitude={0}`, `speed={0}`) and its colour,
	 * background and mask are neutral, so only the tube's scanlines,
	 * curvature, corners and vignette remain, in black and white.
	 */
	import { onMount } from 'svelte';
	import CRTWarp from './bits/CRTWarp.svelte';

	let reduced = $state(false);

	onMount(() => {
		const media = window.matchMedia('(prefers-reduced-motion: reduce)');
		reduced = media.matches;
		const change = () => (reduced = media.matches);
		media.addEventListener('change', change);
		return () => media.removeEventListener('change', change);
	});
</script>

<div class="glitch-overlay" aria-hidden="true">
	<CRTWarp
		color="#ffffff"
		backgroundColor="#000000"
		mask="none"
		speed={0}
		waveAmplitude={0}
		levels={5}
		columns={96}
		persistence={0.25}
		curvature={0.5}
		scanlineStrength={0.55}
		scanlineFrequency={240}
		bloom={1.3}
		rgbShift={0}
		vignette={0.5}
		corners={0.7}
		maskStrength={0.55}
		paused={reduced}
		mouseReact={false}
		changeOnClick={false}
		intro={false}
	/>
</div>

<style>
	.glitch-overlay {
		position: fixed;
		inset: 0;
		z-index: 2147483647;
		pointer-events: none;
		opacity: 0.16;
		mix-blend-mode: screen;
	}
</style>
