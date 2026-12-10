<script lang="ts">
	import { onMount } from 'svelte';
	import SoftAurora from './bits/SoftAurora.svelte';

	/**
	 * The room's aurora: Svelte Bits' SoftAurora, a WebGL band of light, in
	 * two colours of the cover playing (`--art-h`, `--art-s`, `--art-l` on the
	 * root, from `client/artwork.ts`), 40 degrees either side of its hue as
	 * the CSS aurora had them. `still` draws it once; so does a listener who
	 * asked for less motion.
	 *
	 * Three frames a second, as the CSS aurora before it moved in steps: every
	 * glass surface over it blurs again each time it changes. Slow enough that
	 * a step is small.
	 *
	 * Drawn at a quarter of the room's width and height, a sixteenth of its
	 * pixels, and scaled up: the bands are soft. Measured in headless Chromium
	 * at 1440x900, which draws WebGL in software as a machine without a GPU
	 * does, as the share of the time the page was busy: 108 percent moving at
	 * full size, 7 percent at a quarter, and 1 to 4 percent still.
	 */
	/*
	 * Since 2026-11-30 the room's light is by default the drift (`backdrop` in
	 * settings), and the aurora the other choice. The maintainer found the
	 * aurora "too much"; Svelte Bits' LightRays ("awful") and LiquidEther
	 * ("way too out there ... not be directly visible like that") were tried
	 * on 2026-11-29 and taken out.
	 *
	 * The drift is three pools of the cover's colour, its hue and 30 degrees
	 * either side, each a radial gradient with no edge, wandering across the
	 * room and swelling a little over 90 to 150 seconds. There is nothing to
	 * follow; the light is somewhere else a minute later. It is written here
	 * and not taken from Svelte Bits, which has nothing this quiet: an
	 * exception the maintainer allowed on 2026-11-30 ("slow animation is fine,
	 * as long as its subtle"), recorded in the styling notes.
	 *
	 * It moves by `transform` alone, on gradients with no filter, so a step
	 * costs the compositor a move and the glass above a fresh blur. In steps,
	 * three a second, as the aurora: every glass surface over it blurs again
	 * each time it changes. A step is under a pixel.
	 */
	let { still = false, kind = 'drift' }: { still?: boolean; kind?: 'drift' | 'aurora' } = $props();

	let colours = $state<[string, string]>(['#7a8aa8', '#6b7d9c']);
	let reduced = $state(false);

	/** An `hsl()` as `#rrggbb`, which the shader takes. */
	function hex(h: number, s: number, l: number): string {
		s = Math.min(100, Math.max(0, s)) / 100;
		l = Math.min(100, Math.max(0, l)) / 100;
		const k = (n: number) => (n + h / 30) % 12;
		const a = s * Math.min(l, 1 - l);
		const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
		return '#' + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
	}

	function read() {
		const root = getComputedStyle(document.documentElement);
		const h = parseFloat(root.getPropertyValue('--art-h')) || 218;
		const s = parseFloat(root.getPropertyValue('--art-s')) || 16;
		const l = parseFloat(root.getPropertyValue('--art-l')) || 54;
		colours = [hex(h + 40, s + 14, l + 6), hex(h - 35, s + 14, l + 4)];
	}

	onMount(() => {
		read();
		const media = window.matchMedia('(prefers-reduced-motion: reduce)');
		reduced = media.matches;
		const change = () => (reduced = media.matches);
		media.addEventListener('change', change);
		// artwork.ts writes the cover's colour onto the root's style.
		const watch = new MutationObserver(read);
		watch.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
		return () => {
			media.removeEventListener('change', change);
			watch.disconnect();
		};
	});
</script>

{#if kind === 'drift'}
	<div class="drift" class:still={still || reduced}>
		<span class="pool one"></span>
		<span class="pool two"></span>
		<span class="pool three"></span>
	</div>
{:else}
	<SoftAurora color1={colours[0]} color2={colours[1]} still={still || reduced} maxFps={3} resolution={0.25} enableMouseInteraction={false} speed={0.15} />
{/if}

<style>
	.drift {
		position: absolute;
		inset: 0;
	}

	.pool {
		position: absolute;
		width: 80vmax;
		height: 70vmax;
		border-radius: 50%;
	}

	/* The cover's hue and 30 degrees either side, at the room's saturation and
	   a touch more, each fading to nothing from its centre. */
	.one {
		left: -25vmax;
		top: 20vh;
		background: radial-gradient(closest-side, hsl(calc(var(--art-h) - 30) min(calc(var(--art-s) + 14%), 60%) var(--art-l) / 0.6), transparent);
		animation: drift-one 120s steps(120) infinite;
	}

	.two {
		right: -30vmax;
		top: -30vh;
		background: radial-gradient(closest-side, hsl(var(--art-h) min(calc(var(--art-s) + 18%), 60%) calc(var(--art-l) + 6%) / 0.5), transparent);
		animation: drift-two 150s steps(150) infinite;
	}

	.three {
		left: 25vw;
		bottom: -40vh;
		background: radial-gradient(closest-side, hsl(calc(var(--art-h) + 30) min(calc(var(--art-s) + 14%), 60%) var(--art-l) / 0.45), transparent);
		animation: drift-three 90s steps(90) infinite;
	}

	/*
	 * Each a loop through three places, `steps()` between each pair: a step
	 * is a third of a second, and a move of under a pixel on a 1440px screen.
	 */
	@keyframes drift-one {
		0%,
		100% {
			transform: translate(0, 0) scale(1);
		}
		33% {
			transform: translate(14vw, -12vh) scale(1.12);
		}
		66% {
			transform: translate(6vw, 10vh) scale(0.94);
		}
	}

	@keyframes drift-two {
		0%,
		100% {
			transform: translate(0, 0) scale(1.05);
		}
		33% {
			transform: translate(-16vw, 14vh) scale(0.92);
		}
		66% {
			transform: translate(-6vw, 4vh) scale(1.12);
		}
	}

	@keyframes drift-three {
		0%,
		100% {
			transform: translate(0, 0) scale(0.95);
		}
		33% {
			transform: translate(-18vw, -8vh) scale(1.1);
		}
		66% {
			transform: translate(12vw, -14vh) scale(1);
		}
	}

	.still .pool {
		animation: none;
	}

	@media (prefers-reduced-motion: reduce) {
		.pool {
			animation: none;
		}
	}
</style>
