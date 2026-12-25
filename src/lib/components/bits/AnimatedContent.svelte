<!--
	AnimatedContent, from Svelte Bits (https://sveltebits.xyz), by David Haz:
	https://github.com/DavidHDev/svelte-bits/blob/c37078c5ff7af7b090e510e0a2d0fbb472c1d286/src/lib/components/library/Animations/AnimatedContent/AnimatedContent.svelte
	Under the MIT + Commons Clause licence in LICENSE.md beside this file. Changes
	for Heddohon are marked "Heddohon:".
-->
<!-- @svelte-bits
{
  "title": "Animated Content",
  "description": "Scroll-triggered entrance animation with distance, direction, scale and opacity controls. Powered by GSAP + ScrollTrigger.",
  "dependencies": ["gsap"]
}
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { Snippet } from 'svelte';

	type Props = {
		children: Snippet;
		container?: Element | string | null;
		distance?: number;
		direction?: 'vertical' | 'horizontal';
		reverse?: boolean;
		duration?: number;
		ease?: string;
		initialOpacity?: number;
		animateOpacity?: boolean;
		scale?: number;
		threshold?: number;
		delay?: number;
		disappearAfter?: number;
		disappearDuration?: number;
		disappearEase?: string;
		onComplete?: () => void;
		onDisappearanceComplete?: () => void;
		class?: string;
	};

	let {
		children,
		container = null,
		distance = 100,
		direction = 'vertical',
		reverse = false,
		duration = 0.8,
		ease = 'power3.out',
		initialOpacity = 0,
		animateOpacity = true,
		scale = 1,
		threshold = 0.1,
		delay = 0,
		disappearAfter = 0,
		disappearDuration = 0.5,
		disappearEase = 'power3.in',
		onComplete,
		onDisappearanceComplete,
		class: className = ''
	}: Props = $props();

	let el: HTMLDivElement;

	onMount(() => {
		let cancelled = false;
		let dispose: (() => void) | undefined;
		// Heddohon: GSAP and ScrollTrigger load only when the entrance mounts.
		// Static imports put both in the layout's initial chunk graph, where
		// Rise uses them only after an in-app navigation.
		void Promise.all([import('gsap'), import('gsap/ScrollTrigger')]).then(
			([{ gsap }, { ScrollTrigger }]) => {
				if (cancelled) return;
				gsap.registerPlugin(ScrollTrigger);
				let scrollerTarget: Element | string | null =
					container || document.getElementById('snap-main-container') || null;
				if (typeof scrollerTarget === 'string') {
					scrollerTarget = document.querySelector(scrollerTarget);
				}

				const axis = direction === 'horizontal' ? 'x' : 'y';
				const offset = reverse ? -distance : distance;
				const startPct = (1 - threshold) * 100;

				gsap.set(el, {
					[axis]: offset,
					scale,
					opacity: animateOpacity ? initialOpacity : 1,
					visibility: 'visible'
				});

				const tl = gsap.timeline({
					paused: true,
					delay,
					onComplete: () => {
						onComplete?.();
						if (disappearAfter > 0) {
							gsap.to(el, {
								[axis]: reverse ? distance : -distance,
								scale: 0.8,
								opacity: animateOpacity ? initialOpacity : 0,
								delay: disappearAfter,
								duration: disappearDuration,
								ease: disappearEase,
								onComplete: () => onDisappearanceComplete?.()
							});
						}
					}
				});

				tl.to(el, {
					[axis]: 0,
					scale: 1,
					opacity: 1,
					duration,
					ease,
					// Heddohon: nothing left on the element once it has landed. A transform
					// or an opacity kept there makes it a backdrop root, and the glass
					// inside it would blur nothing.
					clearProps: 'transform,opacity'
				});

				const st = ScrollTrigger.create({
					trigger: el,
					scroller: (scrollerTarget as Element) || window,
					start: `top ${startPct}%`,
					once: true,
					onEnter: () => tl.play()
				});

				dispose = () => {
					st.kill();
					tl.kill();
				};
			},
			() => {
				// The module did not load: show the content without its entrance.
				if (!cancelled) el.style.visibility = 'visible';
			}
		);
		return () => {
			cancelled = true;
			dispose?.();
		};
	});
</script>

<div bind:this={el} class="invisible {className}">
	{@render children()}
</div>
