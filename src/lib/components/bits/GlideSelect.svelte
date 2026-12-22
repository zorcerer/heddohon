<!--
	GlideSelect, from Svelte Bits (https://sveltebits.xyz), by David Haz:
	https://github.com/DavidHDev/svelte-bits/blob/c37078c5ff7af7b090e510e0a2d0fbb472c1d286/src/lib/components/library/Micro/GlideSelect/GlideSelect.svelte
	Under the MIT + Commons Clause licence in LICENSE.md beside this file. Changes
	for Heddohon are marked "Heddohon:".
-->
<script module lang="ts">
	type CSSProperties = Record<string, string | number | undefined | null>;
	import type { Snippet } from 'svelte';
	const Tick02Icon: readonly (readonly [string, Record<string, string | number>])[] = [
		[
			'path',
			{
				d: 'M5 14L8.5 17.5L19 6.5',
				stroke: 'currentColor',
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
				'stroke-width': '1.5',
				key: '0',
			},
		],
	];
	const ArrowDown01Icon: readonly (readonly [string, Record<string, string | number>])[] = [
		[
			'path',
			{
				d: 'M18 9.00005C18 9.00005 13.5811 15 12 15C10.4188 15 6 9 6 9',
				stroke: 'currentColor',
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
				'stroke-width': '1.5',
				key: '0',
			},
		],
	];
	export interface GlideSelectOption {
		value: string;
		label: Snippet | string | number | null;
		tag?: string;
	}
	export interface GlideSelectProps {
		options?: (string | GlideSelectOption)[];
		value?: string;
		defaultValue?: string;
		onChange?: (value: string, option: GlideSelectOption) => void;
		placeholder?: string;
		showTags?: boolean;
		accentColor?: string;
		surfaceColor?: string;
		highlightColor?: string;
		textColor?: string;
		size?: 'sm' | 'md' | 'lg';
		radius?: number;
		menuWidth?: number;
		placement?: 'top' | 'bottom';
		align?: 'left' | 'right';
		popDuration?: number;
		glideDuration?: number;
		rememberPosition?: boolean;
		disabled?: boolean;
		ariaLabel?: string;
		className?: string;
	}
	type Phase = 'closed' | 'open' | 'closing';
	// Pixel figures at 100% interface scale, written to the CSS as rem below.
	const SIZES: Record<string, { chip: number; row: number; font: number }> = {
		sm: { chip: 28, row: 26, font: 12 },
		md: { chip: 32, row: 30, font: 13 },
		lg: { chip: 44, row: 40, font: 14 },
	};
	const MENU_GAP = 6;
	const MENU_MAX = 320;
	const VIEWPORT_PAD = 8;
	const DEFAULT_OPTIONS: (string | GlideSelectOption)[] = ['One', 'Two', 'Three'];
	const rem = (value: number) => `${value / 16}rem`;

	const norm = (o: string | GlideSelectOption): GlideSelectOption =>
		typeof o === 'string' ? { value: o, label: o } : o;
	const textOf = (it: GlideSelectOption) => (typeof it.label === 'string' ? it.label : it.value);
	const typeaheadIndex = (items: GlideSelectOption[], from: number, ch: string) => {
		const c = ch.toLowerCase();
		const n = items.length;
		for (let k = 1; k <= n; k++) {
			const i = (from + k) % n;
			if (textOf(items[i]).toLowerCase().startsWith(c)) return i;
		}
		return from;
	};
	function css(value: CSSProperties | undefined): string {
		const unitless =
			/^(opacity|zIndex|fontWeight|lineHeight|flex|flexGrow|flexShrink|order|scale|aspectRatio|strokeWidth|strokeDashoffset|strokeDasharray|fillOpacity|strokeOpacity|stopOpacity|pathLength)$/;
		return Object.entries(value ?? {})
			.filter(([, v]) => v !== undefined && v !== null)
			.map(([key, value]) => {
				const name = key.startsWith('--')
					? key
					: key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
				return (
					name +
					':' +
					(typeof value === 'number' && value !== 0 && !key.startsWith('--') && !unitless.test(key)
						? value + 'px'
						: value)
				);
			})
			.join(';');
	}
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	let {
		options = DEFAULT_OPTIONS,
		value,
		defaultValue,
		onChange,
		placeholder = 'Select…',
		showTags = true,
		accentColor = '#F5EFE9',
		surfaceColor = '#3A312A',
		highlightColor = '#4D4036',
		textColor = '#F5EFE9',
		size = 'md',
		radius = 10,
		menuWidth = 176,
		placement = 'bottom',
		align = 'left',
		popDuration = 180,
		glideDuration = 220,
		rememberPosition = true,
		disabled = false,
		ariaLabel = 'Select',
		className = '',
	}: GlideSelectProps = $props();
	const items = $derived(options.map(norm));
	let inner = $state(untrack(() => defaultValue ?? ''));
	function setInner(nextState: typeof inner | ((previous: typeof inner) => typeof inner)) {
		inner = typeof nextState === 'function' ? nextState(inner) : nextState;
	}
	const current = $derived(value ?? inner);
	const selected = $derived(items.findIndex((it) => it.value === current));
	let phase = $state<Phase>(untrack(() => 'closed'));
	function setPhase(nextState: typeof phase | ((previous: typeof phase) => typeof phase)) {
		phase = typeof nextState === 'function' ? nextState(phase) : nextState;
	}
	let active = $state<number | null>(untrack(() => null));
	function setActive(nextState: typeof active | ((previous: typeof active) => typeof active)) {
		active = typeof nextState === 'function' ? nextState(active) : nextState;
	}
	let side = $state<'top' | 'bottom'>(untrack(() => placement));
	function setSide(nextState: typeof side | ((previous: typeof side) => typeof side)) {
		side = typeof nextState === 'function' ? nextState(side) : nextState;
	}
	const rootRef = { current: untrack(() => null) as HTMLDivElement | null };
	const triggerRef = { current: untrack(() => null) as HTMLButtonElement | null };
	const menuRef = { current: untrack(() => null) as HTMLDivElement | null };
	const pillRef = { current: untrack(() => null) as HTMLSpanElement | null };
	const instant = { current: untrack(() => false) };
	const closeTimer = {
		current: untrack(() => undefined) as ReturnType<typeof setTimeout> | undefined,
	};
	// Heddohon: one frame settles resize, ancestor scroll and option geometry.
	const geometryFrame = { current: untrack(() => undefined) as number | undefined };
	const geometryObserver = { current: untrack(() => null) as ResizeObserver | null };
	const revealOnActive = { current: untrack(() => false) };
	const scrub = { current: untrack(() => null) as { id: number; list: HTMLDivElement } | null };
	const id = $props.id();
	const S = $derived(SIZES[size] ?? SIZES.md);
	const popOut = $derived(Math.round((popDuration * 2) / 3));
	const listElement = () => menuRef.current?.querySelector<HTMLElement>('[role="listbox"]');

	/* Heddohon: rows can grow when a name wraps, so the highlight follows the
	   row itself rather than assuming one height. `preserve` leaves a keyboard
	   glide alone when its own scroll revelation emits `scroll`. */
	const positionPill = (mode: 'animate' | 'instant' | 'preserve' = 'animate') => {
		const p = pillRef.current;
		const list = listElement();
		if (!p || !list || phase !== 'open') return;
		if (active === null) {
			p.style.opacity = '0';
			return;
		}
		const option = list.querySelector<HTMLElement>(`[data-index="${active}"]`);
		if (!option) {
			p.style.opacity = '0';
			return;
		}
		if (mode !== 'preserve') {
			const jump = mode === 'instant' || instant.current || p.style.opacity !== '1';
			p.style.transitionDuration = jump ? '0ms, 150ms' : '';
			instant.current = false;
		}
		p.style.transform = `translateY(${option.offsetTop}px)`;
		p.style.height = `${option.offsetHeight}px`;
		p.style.opacity = '1';
	};

	/* Heddohon: only opening and keyboard navigation reveal a row. Pointer
	   hover and touch panning must not pull a partial row under the finger. */
	const revealActive = () => {
		const list = listElement();
		if (!list || phase !== 'open' || active === null) return;
		const option = list.querySelector<HTMLElement>(`[data-index="${active}"]`);
		if (!option) return;
		const top = option.offsetTop;
		const bottom = top + option.offsetHeight;
		if (top < list.scrollTop) list.scrollTop = top;
		else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
	};

	/* Heddohon: keep the menu absolute to its trigger, but write the horizontal
	   offset that puts its used width inside the viewport. Vertical placement
	   stays on `data-side`; only the list's maximum height changes here. */
	const positionMenu = () => {
		const el = menuRef.current;
		const root = rootRef.current;
		const list = listElement();
		if (!el || !root || !list) return;
		const r = root.getBoundingClientRect();
		// Heddohon: the content column has its own stacking level, below the
		// phone dock. Keep the menu above the dock rather than raising the page.
		const dock = root.ownerDocument.querySelector<HTMLElement>('.phone-dock');
		const dockStyle = dock ? getComputedStyle(dock) : null;
		const dockTop =
			dock && dockStyle && dockStyle.display !== 'none' && dockStyle.visibility !== 'hidden' && !root.closest('.app')?.classList.contains('player-open')
				? dock.getBoundingClientRect().top
				: window.innerHeight;
		const bottomLimit = Math.max(0, Math.min(window.innerHeight, dockTop));
		const scale = parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;
		el.style.maxWidth = `min(calc(100vw - 2rem), ${Math.max(0, window.innerWidth - VIEWPORT_PAD * 2)}px)`;
		const style = getComputedStyle(el);
		const width = parseFloat(style.width);
		const desired = align === 'right' ? r.right - width : r.left;
		const furthest = Math.max(VIEWPORT_PAD, window.innerWidth - width - VIEWPORT_PAD);
		const left = Math.min(Math.max(desired, VIEWPORT_PAD), furthest);
		el.style.left = `${left - r.left}px`;
		el.style.right = 'auto';

		const gap = MENU_GAP * scale;
		const below = bottomLimit - r.bottom - gap - VIEWPORT_PAD;
		const above = r.top - gap - VIEWPORT_PAD;
		const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
		const viewportMax = Math.max(0, bottomLimit - 32 * scale);
		const rows = [...list.querySelectorAll<HTMLElement>('[data-index]')];
		const last = rows.at(-1);
		const content = last ? last.offsetTop + last.offsetHeight : list.scrollHeight;
		const natural = Math.min(content, MENU_MAX * scale, viewportMax) + padding;
		const next =
			placement === 'bottom' && natural > below && above > below
				? 'top'
				: placement === 'top' && natural > above && below > above
					? 'bottom'
					: placement;
		setSide(next);
		const available = (next === 'bottom' ? below : above) - padding;
		el.style.setProperty('--gs-menu-max', `${Math.max(0, Math.min(MENU_MAX * scale, viewportMax, available))}px`);
	};

	// Heddohon: list boxes can stay the same size while an option grows.
	const observeOptions = () => {
		const observer = geometryObserver.current;
		const list = listElement();
		if (!observer || !list) return;
		for (const row of list.querySelectorAll<HTMLElement>('[data-index]')) observer.observe(row);
	};

	const scheduleGeometry = () => {
		if (geometryFrame.current !== undefined) cancelAnimationFrame(geometryFrame.current);
		geometryFrame.current = requestAnimationFrame(() => {
			geometryFrame.current = undefined;
			if (phase !== 'open') return;
			positionMenu();
			positionPill('instant');
		});
	};

	$effect(() => {
		phase;
		return untrack(() => {
			if (phase !== 'open') return;
			const el = menuRef.current;
			if (!el) return;
			positionMenu();
			/* This is the only path that restarts the open transition. Resize
			   geometry below leaves both `data-state` and the transition alone. */
			el.style.transitionDuration = instant.current ? '0ms' : '';
			el.dataset.state = 'closed';
			void el.offsetHeight;
			el.dataset.state = 'open';
			const onResize = () => scheduleGeometry();
			// Heddohon: captured scroll also sees document and main.content. The
			// list's own scroll only moves the pill and must not move the menu.
			const onScroll = (event: Event) => {
				if (event.target !== listElement()) scheduleGeometry();
			};
			window.addEventListener('resize', onResize);
			window.addEventListener('scroll', onScroll, { capture: true, passive: true });
			/* Heddohon: a new scrollbar can wrap rows after the first pass, and
			   an option can grow while every box around it stays the same size. */
			const observer = new ResizeObserver(() => scheduleGeometry());
			geometryObserver.current = observer;
			observer.observe(el);
			if (rootRef.current) observer.observe(rootRef.current);
			const list = listElement();
			if (list) observer.observe(list);
			observeOptions();
			return () => {
				window.removeEventListener('resize', onResize);
				window.removeEventListener('scroll', onScroll, true);
				observer.disconnect();
				geometryObserver.current = null;
				if (geometryFrame.current !== undefined) cancelAnimationFrame(geometryFrame.current);
				geometryFrame.current = undefined;
			};
		});
	});

	$effect(() => {
		active;
		phase;
		items;
		return untrack(() => {
			observeOptions();
			if (revealOnActive.current) {
				revealOnActive.current = false;
				revealActive();
			}
			positionPill();
		});
	});
	const open = (viaKey: boolean) => {
		if (disabled) return;
		clearTimeout(closeTimer.current);
		instant.current = true;
		revealOnActive.current = true;
		setActive(selected >= 0 ? selected : viaKey ? 0 : null);
		setPhase('open');
	};
	const close = (mode: 'instant' | 'pop') => {
		setActive(null);
		clearTimeout(closeTimer.current);
		const el = menuRef.current;
		if (mode === 'instant' || !el) {
			setPhase('closed');
			return;
		}
		el.style.transitionDuration = '';
		el.dataset.state = 'closed';
		setPhase('closing');
		closeTimer.current = setTimeout(() => setPhase('closed'), popOut + 20);
	};
	const pick = (i: number, viaKey: boolean) => {
		const it = items[i];
		if (!it) {
			close('instant');
			return;
		}
		if (it.value !== current) {
			if (value === undefined) setInner(it.value);
			onChange?.(it.value, it);
			if (!viaKey && rootRef.current) rootRef.current.dataset.swap = '';
		}
		close('instant');
		triggerRef.current?.focus({ preventScroll: true });
	};
	const onTriggerKey = (e: KeyboardEvent & { currentTarget: HTMLButtonElement }) => {
		const k = e.key;
		const n = items.length;
		const cur = active ?? Math.max(0, selected);
		if (phase !== 'open') {
			if (k === 'Enter' || k === ' ' || k === 'ArrowDown' || k === 'ArrowUp') {
				e.preventDefault();
				open(true);
			}
			return;
		}
		const go = (i: number) => {
			e.preventDefault();
			instant.current = true;
			revealOnActive.current = true;
			setActive(Math.min(n - 1, Math.max(0, i)));
		};
		if (k === 'ArrowDown' || k === 'ArrowUp')
			go(active === null ? cur : cur + (k === 'ArrowDown' ? 1 : -1));
		else if (k === 'Home' || k === 'End') go(k === 'Home' ? 0 : n - 1);
		else if (k === 'Enter' || k === ' ') {
			e.preventDefault();
			pick(cur, true);
		} else if (k === 'Escape' || k === 'Tab') {
			if (k === 'Escape') e.preventDefault();
			close('instant');
		} else if (k.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey)
			go(typeaheadIndex(items, cur, k));
	};
	$effect(() => {
		phase;
		return untrack(() => {
			if (phase === 'closed') return undefined;
			const onDown = (e: PointerEvent) => {
				if (rootRef.current && !rootRef.current.contains(e.target as Node)) close('pop');
			};
			document.addEventListener('pointerdown', onDown, true);
			return () => document.removeEventListener('pointerdown', onDown, true);
		});
	});
	$effect(() => {
		disabled;
		return untrack(() => {
			if (disabled && phase !== 'closed') close('instant');
		});
	});
	$effect(() => {
		return untrack(() => () => clearTimeout(closeTimer.current));
	});
	const rowAt = (y: number) => {
		const list = scrub.current?.list;
		if (!list) return null;
		const option = [...list.querySelectorAll<HTMLElement>('[data-index]')].find((row) => {
			const rect = row.getBoundingClientRect();
			return y >= rect.top && y < rect.bottom;
		});
		return option ? Number(option.dataset.index) : null;
	};
	const onListDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
		if (scrub.current) return;
		try {
			e.currentTarget.setPointerCapture(e.pointerId);
		} catch {}
		scrub.current = { id: e.pointerId, list: e.currentTarget };
		instant.current = true;
		revealOnActive.current = false;
		setActive(rowAt(e.clientY));
	};
	const onListMove = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
		if (!scrub.current || scrub.current.id !== e.pointerId) return;
		revealOnActive.current = false;
		const i = rowAt(e.clientY);
		if (i !== active) setActive(i);
	};
	const onListUp = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
		if (!scrub.current || scrub.current.id !== e.pointerId) return;
		const i = e.type === 'pointerup' ? rowAt(e.clientY) : null;
		scrub.current = null;
		if (i !== null) pick(i, false);
		else if (!rememberPosition) setActive(null);
	};
	const onListOver = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
		if (e.pointerType === 'touch' || scrub.current) return;
		const row = (e.target as HTMLElement).closest<HTMLElement>('[data-index]');
		if (!row) return;
		revealOnActive.current = false;
		const i = Number(row.dataset.index);
		if (i !== active) setActive(i);
	};
	const origin = $derived(`${side === 'bottom' ? 'top' : 'bottom'} ${align}`);
</script>

{#snippet iconSvg(
	shapes: readonly (readonly [string, Record<string, string | number>])[],
	size: number | string,
	strokeWidth: number,
	fill: string = 'none',
)}<svg
		width={size}
		height={size}
		viewBox="0 0 24 24"
		{fill}
		stroke="currentColor"
		stroke-width={strokeWidth}
		stroke-linecap="round"
		stroke-linejoin="round"
		aria-hidden="true"
		>{#each shapes as [tag, attributes]}<svelte:element this={tag} {...attributes} />{/each}</svg
	>{/snippet}
<div
	bind:this={rootRef.current}
	class={`group relative inline-block max-w-full data-[disabled]:opacity-50 ${className ? ` ${className}` : ''}`}
	data-size={size}
	data-disabled={disabled ? '' : undefined}
	style={css({
		'--gs-accent': accentColor,
		'--gs-surface': surfaceColor,
		'--gs-highlight': highlightColor,
		'--gs-text': textColor,
		'--gs-radius': rem(radius),
		'--gs-inner-radius': rem(Math.max(3, radius - 4)),
		'--gs-chip': rem(S.chip),
		'--gs-row': rem(S.row),
		'--gs-font': rem(S.font),
		'--gs-menu-w': rem(menuWidth),
		'--gs-menu-gap': rem(MENU_GAP),
		'--gs-menu-max': 'min(20rem, calc(100dvh - 2rem))',
		'--gs-pop': `${popDuration}ms`,
		'--gs-pop-out': `${popOut}ms`,
		'--gs-glide': `${glideDuration}ms`,
		'--gs-origin': origin,
	} as CSSProperties)}
	onanimationend={(e) => {
		if (e.animationName === 'gs-swap' && rootRef.current) delete rootRef.current.dataset.swap;
	}}
>
	<button
		bind:this={triggerRef.current}
		type="button"
		role="combobox"
		aria-haspopup="listbox"
		aria-expanded={phase === 'open'}
		aria-controls={`${id}-list`}
		aria-activedescendant={active !== null ? `${id}-${active}` : undefined}
		aria-label={ariaLabel}
		{disabled}
		class="group/trigger relative m-0 inline-flex max-w-full cursor-pointer touch-manipulation items-center gap-1.5 border-0 py-1 pr-2 pl-2.5 leading-none font-medium outline-none select-none [-webkit-tap-highlight-color:transparent] [font-family:inherit] [min-height:var(--gs-chip)] [border-radius:var(--gs-inner-radius)] [background:var(--gs-surface)] [color:var(--gs-text)] [font-size:var(--gs-font)] [transition:background-color_100ms_ease,transform_160ms_cubic-bezier(0.23,1,0.32,1)] disabled:cursor-default enabled:active:scale-[0.97] motion-reduce:enabled:active:scale-100 motion-reduce:[transition:background-color_100ms_ease] aria-expanded:[background:color-mix(in_srgb,var(--gs-highlight)_60%,var(--gs-surface))] [@media(hover:hover)_and_(pointer:fine)]:enabled:hover:[background:color-mix(in_srgb,var(--gs-highlight)_60%,var(--gs-surface))]"
		onpointerdown={(e) => {
			if (e.button !== 0 || disabled) return;
			e.currentTarget.focus({ preventScroll: true });
			if (phase === 'open') close('pop');
			else open(false);
		}}
		onkeydown={onTriggerKey}
	>
		<span
			class="min-w-0 max-w-full whitespace-normal text-left leading-tight [overflow-wrap:anywhere] data-[empty]:opacity-60 group-data-[swap]:animate-[gs-swap_160ms_ease] motion-reduce:group-data-[swap]:animate-none"
			data-empty={selected < 0 ? '' : undefined}
		>
			{#if selected >= 0}{@const selectedLabel =
					items[selected]
						.label}{#if typeof selectedLabel === 'function'}{@render selectedLabel()}{:else}{selectedLabel}{/if}{:else}{placeholder}{/if}
		</span>
		<span
			class="inline-flex shrink-0 [color:color-mix(in_srgb,var(--gs-text)_55%,transparent)] [transition:transform_200ms_cubic-bezier(0.23,1,0.32,1)] group-aria-expanded/trigger:rotate-180 motion-reduce:transition-none"
			aria-hidden="true"
		>
			{@render iconSvg(ArrowDown01Icon, 12, 2.5, 'none')}
		</span>
	</button>
	{#if phase !== 'closed'}<div
			bind:this={menuRef.current}
			class="absolute z-20 min-w-full max-w-[calc(100vw_-_2rem)] scale-95 p-1 opacity-0 [width:var(--gs-menu-w)] [border-radius:var(--gs-radius)] [background:var(--gs-surface)] [box-shadow:0_4px_16px_color-mix(in_srgb,#000_22%,transparent)] [transform-origin:var(--gs-origin)] [transition:opacity_var(--gs-pop)_cubic-bezier(0.23,1,0.32,1),transform_var(--gs-pop)_cubic-bezier(0.23,1,0.32,1)] data-[state=open]:scale-100 data-[state=open]:opacity-100 data-[state=closed]:pointer-events-none data-[state=closed]:[transition-duration:var(--gs-pop-out)] data-[side=bottom]:top-[calc(100%_+_var(--gs-menu-gap))] data-[side=top]:bottom-[calc(100%_+_var(--gs-menu-gap))] data-[align=left]:left-0 data-[align=right]:right-0 motion-reduce:[transform:none]! motion-reduce:[transition:opacity_var(--gs-pop)_ease] motion-reduce:data-[state=closed]:[transition-duration:var(--gs-pop-out)]"
			data-state="open"
			data-side={side}
			data-align={align}
		>
			<!-- Heddohon: focus stays on the chip, which names the active option. -->
			<!-- Heddohon: this scroll only realigns the pill; ancestor scroll is captured on window. -->
			<div
				id={`${id}-list`}
				role="listbox"
				tabindex={-1}
				aria-label={ariaLabel}
				class="group/list relative grid touch-pan-y gap-px overflow-y-auto overscroll-contain [max-height:var(--gs-menu-max)] [scrollbar-width:thin]"
				data-live={active !== null ? '' : undefined}
				onscroll={() => positionPill('preserve')}
				onpointerover={onListOver}
				onpointerleave={() => {
					if (!scrub.current && !rememberPosition) setActive(null);
				}}
				onpointerdown={onListDown}
				onpointermove={onListMove}
				onpointerup={onListUp}
				onpointercancel={onListUp}
				onlostpointercapture={onListUp}
			>
				<span
					bind:this={pillRef.current}
					class="pointer-events-none absolute top-0 right-0 left-0 opacity-0 [height:var(--gs-row)] [border-radius:var(--gs-inner-radius)] [background:var(--gs-highlight)] [transition:transform_var(--gs-glide)_cubic-bezier(0.23,1,0.32,1),opacity_150ms_ease] motion-reduce:[transition:opacity_150ms_ease]"
					aria-hidden="true"
				></span>
				<!-- Heddohon: each option carries its value. -->
				{#each items as it, i}<div
						id={`${id}-${i}`}
						role="option"
						aria-selected={i === selected}
						data-index={i}
						data-value={it.value}
						class="relative z-[1] flex cursor-pointer items-center gap-2 py-1 pr-2 pl-2.5 leading-tight select-none [-webkit-tap-highlight-color:transparent] [min-height:var(--gs-row)] [border-radius:var(--gs-inner-radius)] [color:var(--gs-text)] [font-size:var(--gs-font)] [transition:background-color_150ms_ease] aria-selected:[background:color-mix(in_srgb,var(--gs-highlight)_60%,transparent)] group-data-[live]/list:aria-selected:bg-transparent"
					>
						<span class="min-w-0 flex-1 whitespace-normal font-medium leading-tight [overflow-wrap:anywhere]"
							>{#if typeof it.label === 'function'}{@render it.label()}{:else}{it.label}{/if}</span
						>
						{#if showTags && it.tag}<span
								class="shrink-0 [color:color-mix(in_srgb,var(--gs-text)_55%,transparent)] [font-size:calc(var(--gs-font)_-_2px)]"
							>
								{it.tag}
							</span>{:else}{/if}
						<span
							class="inline-flex shrink-0 invisible [color:var(--gs-accent)] data-[on]:visible"
							data-on={i === selected ? '' : undefined}
							aria-hidden="true"
						>
							{@render iconSvg(Tick02Icon, 13, 2.5, 'none')}
						</span>
					</div>{/each}
			</div>
		</div>{:else}{/if}
</div>

<style>
	@keyframes -global-gs-swap {
		from {
			opacity: 0.6;
			filter: blur(2px);
		}
	}
</style>
