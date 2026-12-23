<script lang="ts">
	/**
	 * The player, as a panel down the right-hand side.
	 *
	 * It replaced a bottom bar, where the artwork was a 48px thumbnail and the
	 * title had a third of the screen's width. A tall panel gives the cover its
	 * whole width and stacks the metadata under it.
	 *
	 * It is open by default: the bar was always visible, and a player that
	 * hides would leave no play/pause on screen while browsing. The rail
	 * carries a toggle to close it.
	 *
	 * The queue is inside it, swapped in where the artwork is, and not a pane
	 * of its own: both wanted the right edge. The footer row switches them.
	 */
	import { untrack } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { SLEEP_MINUTES, player } from '#lib/client/player.svelte.ts';
	import { processing } from '#lib/client/processing.svelte.ts';
	import { audioOutputs } from '#lib/client/output.svelte.ts';
	import { handOff } from '#lib/client/handoff.ts';
	import { artworkColor } from '#lib/client/artwork.ts';
	import { contextMenu } from '#lib/client/context-menu.svelte.ts';
	import { playContainer } from '#lib/client/actions.ts';
	import { SelectableList } from '#lib/client/selection.svelte.ts';
	import { occurrenceKeys } from '#lib/client/keys.ts';
	import { formatBytes, formatDuration } from '#lib/client/format.ts';
	import { lyricsWindow } from '#lib/client/lyrics.svelte.ts';
	import { playlistPicker } from '#lib/client/playlists.svelte.ts';
	import { prefersReducedMotion } from '#lib/client/sleeve-transition.svelte.ts';
	import { shareComposer } from '#lib/client/share.svelte.ts';
	import { pullHandlers } from '#lib/client/sheet.svelte.ts';
	import { page } from '$app/state';
	import {
		DUR,
		EASE_OUT_CSS,
		easeExit,
		easeOut,
		flipGlyph,
		motion,
		popGlyph,
		skipGlyph,
		turnGlyph
	} from '#lib/client/motion.ts';
	import { scramble } from '#lib/client/scramble.ts';
	import { flip } from 'svelte/animate';
	import Cover from './Cover.svelte';
	import FavouriteButton from './FavouriteButton.svelte';
	import Icon from './Icon.svelte';
	import LyricsView from './LyricsView.svelte';
	import MixButton from './MixButton.svelte';
	import QualityBadge from './QualityBadge.svelte';
	import RatingStars from './RatingStars.svelte';
	import Tip from './Tip.svelte';
	import Busy from './Busy.svelte';
	import SwipeRow from './bits/SwipeRow.svelte';
	import { remote } from '#lib/client/remote.svelte.ts';
	import { together } from '#lib/client/together.svelte.ts';
	import Seekbar from './Seekbar.svelte';
	import Visualiser from './Visualiser.svelte';

	let { showQualityBadge = true }: { showQualityBadge?: boolean } = $props();

	/**
	 * The lyrics arriving in the stage, and the artwork leaving under them.
	 *
	 * Opacity and a small vertical travel only. A blur or a scale costs a
	 * repaint of the whole stage per frame on a tablet, and compositing layers
	 * around this panel's `backdrop-filter` have caused artefacts on iOS.
	 *
	 * `distance` is in pixels and signed: the words come up from below and go
	 * back down.
	 */
	function lift(
		node: Element,
		{ duration = DUR.state, distance = 14, leaving = false }: { duration?: number; distance?: number; leaving?: boolean } = {}
	) {
		if (prefersReducedMotion()) return { duration: 0 };
		return {
			duration,
			easing: leaving ? easeExit : easeOut,
			css: (t: number, u: number) => `opacity: ${t}; transform: translate3d(0, ${u * distance}px, 0)`
		};
	}

	const song = $derived(player.current);

	/*
	 * Duotone's second tone (Terminal, `data-art="duotone"`): the colour of the
	 * cover in the player, whatever the accent is and whatever page is open.
	 * The room's tint is held to 18 to 38 percent saturation so the interface
	 * reads over it. Laid over a picture in grey that range gave every album
	 * nearly one tan, so it is spread over 40 to 75 percent here. A cover with
	 * no hue of its own gets a light grey, and stays a picture in grey.
	 *
	 * Read only where it is drawn. Read in every theme, it fetched the cover of
	 * the track the queue was restored with on every page, for nothing.
	 */
	let duotone = $state<string | null>(null);
	$effect(() => {
		const coverArt = song?.offline?.cover ?? song?.coverArt ?? null;
		const drawn = page.data.settings?.theme === 'terminal' && page.data.settings?.playerArt === 'duotone';
		if (!drawn) return;
		let current = true;
		void artworkColor(coverArt).then((color) => {
			if (!current) return;
			duotone = color
				? `hsl(${color.hue.toFixed(1)} ${(40 + (color.saturation - 18) * 1.75).toFixed(1)}% 64%)`
				: 'hsl(0 0% 78%)';
		});
		return () => {
			current = false;
		};
	});

	/*
	 * The title, artist and album slide in from the side the queue moved to
	 * when the track changes, as the artwork above them crossfades: from the
	 * right for the next track, from the left for the previous one
	 * (`player.direction`), with a slight blur clearing as they land. The same
	 * elements are animated, not a keyed block crossfading two copies, which
	 * would put two headings with two titles on the page at once for a screen
	 * reader. Opacity and filter go on the text block, which holds no glass.
	 *
	 * Not on the first render, so a page that arrives with a track loaded does
	 * not animate one in.
	 */
	let arrivedFor: string | null | undefined = undefined;
	function arrive(key: string | null) {
		return (node: HTMLElement) => {
			const first = arrivedFor === undefined;
			const changed = arrivedFor !== key;
			const direction = untrack(() => player.direction);
			arrivedFor = key;
			if (first || !changed || prefersReducedMotion()) return;
			// Terminal's fixed-width title resolves in place. A proportional face
			// uses the ordinary slide below: `scramble.ts` requires fixed width.
			const root = document.documentElement.dataset;
			if (root.theme === 'terminal') {
				const title = node.querySelector<HTMLElement>('.title');
				if (title && getComputedStyle(title).fontFamily.includes('Heddohon Terminal')) {
					return scramble(title, DUR.state);
				}
			}
			const animation = node.animate(
				[
					{ opacity: 0, translate: `${direction * 1.25}rem 0`, filter: 'blur(3px)' },
					{ opacity: 1, translate: '0 0', filter: 'blur(0px)' }
				],
				{ duration: DUR.travel, easing: EASE_OUT_CSS }
			);
			return () => animation.cancel();
		};
	}

	let details = $state(false);
	// Open by default: the panel is wide enough for the slider beside the
	// artwork.
	let volumeOpen = $state(true);
	/*
	 * Folded on a phone, where the sheet is the whole screen and the side
	 * buttons set the level. iOS does not let a page set the volume, so there
	 * the slider moved and the sound did not.
	 */
	$effect(() => {
		if (player.sheetLayout) untrack(() => (volumeOpen = false));
	});
	let sleepOpen = $state(false);
	/** On a phone, the fold that holds the tools the sheet's row leaves out; see `.tools`. */
	let moreOpen = $state(false);
	/** The list of outputs under the volume row, where the browser has no picker of its own. */
	let outputOpen = $state(false);

	// The clock the sleep timer's countdown is read against. It ticks only while
	// a timed sleep is set, and each tick re-renders the badge.
	let now = $state(Date.now());
	$effect(() => {
		if (player.sleep?.kind !== 'at') return;
		now = Date.now();
		const tick = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(tick);
	});
	const sleepMinutesLeft = $derived(
		player.sleep?.kind === 'at' ? Math.max(0, Math.ceil((player.sleep.at - now) / 60_000)) : null
	);

	function chooseSleep(choice: number | 'track' | null) {
		player.setSleep(choice);
		sleepOpen = false;
	}

	/*
	 * The stage shows one thing at a time, so the two views that can take the
	 * artwork's place exclude each other. Without this the tool row could light
	 * both buttons while only one view was on screen.
	 */
	function showQueue() {
		if (lyricsWindow.open) lyricsWindow.close();
		player.toggleQueuePanel();
	}

	function hidePanel() {
		player.togglePanel();
		// The sliver left on the right-hand edge reopens it, so the keyboard goes
		// there once this button is inert.
		void handOff('player-grip');
		// On a phone there is no sliver: the dock at the foot of the screen reopens it.
		void handOff('dock-open');
	}

	function showLyrics() {
		if (player.queueOpen) player.toggleQueuePanel();
		lyricsWindow.toggle(player.current);
	}

	/*
	 * On a phone the artwork opens the lyrics in its place, and the Lyrics tool
	 * closes them, as a tap on a line seeks to it. The album is a tap on its
	 * name. Beside the page the artwork opens the album, as it did. A pull of the
	 * sheet by the artwork is not a tap (`pullHandlers` cancels it).
	 */
	function artTapped(event: MouseEvent) {
		if (event.defaultPrevented || !player.sheetLayout || !song || song.live) return;
		event.preventDefault();
		showLyrics();
	}

	// From the whole second played, so it ticks in the same frame as the elapsed
	// time and the seek bar. From the exact time it ticked at the fraction of a
	// second the duration carries: a second repaint of the panel, and of its
	// blur, every second.
	const remaining = $derived(Math.max(0, player.duration - Math.floor(player.currentTime)));
	const volumeIcon = $derived(
		player.muted || player.volume === 0 ? 'mute' : player.volume < 0.5 ? 'volume-low' : 'volume'
	);
	const queueTotal = $derived(player.queue.reduce((sum, track) => sum + track.duration, 0));

	/*
	 * Reordering the queue.
	 *
	 * Rows are keyed by song id and how many times that id has come before, not
	 * by position. A position key gave every row a new identity whenever
	 * anything moved, so nothing could animate to its new place and the
	 * keyboard lost the row it was moving.
	 */
	const queueKeys = $derived.by(() => occurrenceKeys(player.queue));

	/*
	 * Several entries picked at once; see `selection.svelte.ts`. Positions, so
	 * any change to the queue ends the selection, and so does putting the queue
	 * away.
	 */
	const queueSelect = new SelectableList(() => ({
		songs: () => player.queue,
		remove: { label: 'Remove from the queue', run: (indexes) => player.removeMany(indexes) },
		inPlayer: true
	}));

	$effect(() => {
		void player.queue;
		return () => queueSelect.drop();
	});

	$effect(() => {
		if (!player.queueOpen) untrack(() => queueSelect.drop());
	});

	let queueList = $state<HTMLOListElement | null>(null);

	/*
	 * A long queue renders only the rows near its scroll viewport, with
	 * spacer rows keeping its full height. Every row is 60px on both layouts
	 * (`row` min-height, and the phone SwipeRow's height). While a drag is in
	 * progress every row is mounted, so the row being carried past the edge
	 * stays in the DOM and keeps its pointer capture.
	 */
	const QUEUE_ROW_HEIGHT = 60;
	const QUEUE_OVERSCAN = 6;
	const QUEUE_WINDOW = 60;
	let queueScroll = $state(0);
	let queueViewport = $state(0);

	$effect(() => {
		const list = queueList;
		if (!player.queueOpen || !list) return;
		queueScroll = list.scrollTop;
		const measure = () => (queueViewport = list.clientHeight);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(list);
		return () => observer.disconnect();
	});

	/*
	 * A drag is followed with transforms and applied once, on release. The row
	 * under the pointer moves with it and the rows it passes step aside by one
	 * row height. The queue is not touched until the drop, so the player never
	 * sees a half-made order. `animate:flip` then settles the dropped row from
	 * where it was let go.
	 */
	let drag = $state<{ from: number; to: number; offset: number; startY: number; rowHeight: number } | null>(
		null
	);

	const queueWindowed = $derived(player.queue.length > QUEUE_WINDOW && !drag);
	const queueStart = $derived(
		queueWindowed ? Math.min(Math.max(0, Math.floor(queueScroll / QUEUE_ROW_HEIGHT) - QUEUE_OVERSCAN), Math.max(0, player.queue.length - 1)) : 0
	);
	const queueEnd = $derived(
		queueWindowed
			? Math.min(
					player.queue.length,
					Math.max(queueStart, Math.ceil((queueScroll + Math.max(queueViewport, 600)) / QUEUE_ROW_HEIGHT) + QUEUE_OVERSCAN)
				)
			: player.queue.length
	);
	const queueRows = $derived(
		Array.from({ length: Math.max(0, queueEnd - queueStart) }, (_, offset) => {
			const index = queueStart + offset;
			return { track: player.queue[index], index };
		})
	);

	function rowShift(index: number): string | undefined {
		if (!drag) return undefined;
		if (index === drag.from) return `0 ${drag.offset}px`;
		if (drag.from < index && index <= drag.to) return `0 ${-drag.rowHeight}px`;
		if (drag.to <= index && index < drag.from) return `0 ${drag.rowHeight}px`;
		return undefined;
	}

	function startDrag(event: PointerEvent, index: number) {
		if (event.button !== 0) return;
		const row = (event.currentTarget as HTMLElement).closest('li');
		if (!row) return;
		event.preventDefault();
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		drag = { from: index, to: index, offset: 0, startY: event.clientY, rowHeight: row.offsetHeight };
	}

	function moveDrag(event: PointerEvent) {
		if (!drag) return;
		const offset = event.clientY - drag.startY;
		const steps = Math.round(offset / drag.rowHeight);
		const to = Math.min(player.queue.length - 1, Math.max(0, drag.from + steps));
		drag = { ...drag, offset, to };

		// Near either end of the list, scroll it, so a row can be carried past
		// what is on screen.
		if (queueList) {
			const box = queueList.getBoundingClientRect();
			if (event.clientY < box.top + 36) queueList.scrollTop -= 8;
			else if (event.clientY > box.bottom - 36) queueList.scrollTop += 8;
		}
	}

	function endDrag() {
		if (!drag) return;
		const { from, to } = drag;
		drag = null;
		player.move(from, to);
	}

	function cancelDrag() {
		drag = null;
	}

	/** One place up or down from the keyboard, keeping focus on the moved row. */
	function nudge(event: KeyboardEvent, index: number) {
		const to = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1 : null;
		if (to === null) return;
		event.preventDefault();
		if (to < 0 || to >= player.queue.length) return;
		player.move(index, to);
		const list = queueList;
		if (list) {
			const top = to * QUEUE_ROW_HEIGHT;
			const bottom = top + QUEUE_ROW_HEIGHT;
			if (top < list.scrollTop) list.scrollTop = top;
			else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
			queueScroll = list.scrollTop;
			// Let the moved row and any window change render, then focus it.
			requestAnimationFrame(() => {
				requestAnimationFrame(() => {
					list.querySelector<HTMLButtonElement>(`li[data-queue-index="${to}"] .row-grip`)?.focus();
				});
			});
		}
	}

	/*
	 * What sound analysis measured of the song (`/api/sound/[id]`), asked for
	 * while Track details is open and the server analyses. Kept by id, so
	 * opening the details again for a song asks once.
	 */
	interface Sound {
		tempo: number | null;
		key: { tonic: number; minor: boolean } | null;
		loudness: number;
	}
	const sounds = new SvelteMap<string, Sound | null>();
	$effect(() => {
		const id = song && !song.live && details && page.data.analysis ? song.id : null;
		if (!id || sounds.has(id)) return;
		const controller = new AbortController();
		fetch(`/api/sound/${encodeURIComponent(id)}`, { signal: controller.signal })
			.then((response) => (response.ok ? (response.json() as Promise<{ sound: Sound | null }>) : null))
			.then((body) => {
				if (body) sounds.set(id, body.sound);
			})
			// Left out when it cannot be read.
			.catch(() => {});
		return () => controller.abort();
	});
	const NOTES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
	const sound = $derived(song ? (sounds.get(song.id) ?? null) : null);

	const facts = $derived(
		song
			? [
					['Format', song.quality.format?.toUpperCase() ?? '—'],
					[
						'Depth and rate',
						song.quality.bitDepth && song.quality.sampleRateHz
							? `${song.quality.bitDepth}-bit · ${(song.quality.sampleRateHz / 1000).toFixed(1)} kHz`
							: '—'
					],
					['Bitrate', song.quality.bitrateKbps ? `${song.quality.bitrateKbps} kbps` : '—'],
					...(sound
						? [
								['Tempo', sound.tempo === null ? '—' : `${sound.tempo} BPM`],
								['Key', sound.key ? `${NOTES[sound.key.tonic]} ${sound.key.minor ? 'minor' : 'major'}` : '—'],
								['Loudness', `${sound.loudness.toFixed(1)} LUFS`]
							]
						: []),
					['Album', song.album ?? '—'],
					['Track', song.track ? String(song.track) : '—']
				]
			: []
	);
</script>

<aside class="panel hh-glass hh-glass--deep hh-tint-morph hh-float" aria-label="Now playing">
	<!--
		The handle a phone pulls the sheet down by, over the top of the artwork. A
		tap on it closes the sheet too, and on a phone it is the button that does:
		the tool row's place for one holds the volume there (2026-11-28).
	-->
	<button
		class="grabber"
		id={player.sheetLayout ? 'player-hide' : undefined}
		type="button"
		aria-label="Hide the player"
		tabindex={player.sheetLayout ? 0 : -1}
		onclick={hidePanel}
		{...pullHandlers}
	><span></span></button>

	<!-- The stage: artwork, or the queue in its place. -->
	<div class="stage">
		<!--
			The cover behind the lyrics and queue: the same art, softened and
			under a smooth veil of the pane's own surface, instead of the pane's
			flat tint. It stays mounted only while one of them is open, and fades
			with them.
		-->
		{#if song && (song.coverArt || song.offline?.cover) && (lyricsWindow.open || player.queueOpen)}
			<div
				class="stage-art layer"
				aria-hidden="true"
				in:lift={{ duration: DUR.state, distance: 0 }}
				out:lift={{ duration: DUR.hover, distance: 0, leaving: true }}
			>
				<Cover
					coverArt={song.coverArt ?? null}
					offlineSrc={song.offline?.cover ?? null}
					size={768}
					alt=""
					radius="0"
					hidpi
					fill
				/>
			</div>
		{/if}
		{#if lyricsWindow.open}
			<div
				class="layer lyrics-layer"
				in:lift={{ duration: DUR.state, distance: 14 }}
				out:lift={{ duration: DUR.hover, distance: 10, leaving: true }}
			>
				<LyricsView />
			</div>
		{:else if player.queueOpen}
			<div class="queue" aria-label="Play queue">
				<div class="queue-head">
					<span class="queue-title">Queue</span>
					<span class="queue-count hh-numeric">{player.queue.length} · {formatDuration(queueTotal)}</span>
					<!-- A new queue from the playing track, where the queue is. -->
					{#if player.current && !player.current.live}
						<Tip group>
							<div class="queue-actions">
								<Tip label="Instant mix from the playing track">
									<MixButton of="song" id={player.current.id} label="Instant mix" variant="inline" />
								</Tip>
								{#if player.current.analysed}
									<Tip label="Songs that sound like the playing track">
										<MixButton of="sound" id={player.current.id} label="Sounds like this" variant="inline" />
									</Tip>
								{/if}
							</div>
						</Tip>
					{/if}
				</div>
				<!-- Focusable, as the library and the lyrics are: with no scrollbar,
				     the keyboard scrolls a long queue. -->
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<ol
					class="queue-list"
					tabindex="0"
					bind:this={queueList}
					onscroll={(event) => (queueScroll = (event.currentTarget as HTMLOListElement).scrollTop)}
				>
					{#if queueWindowed && queueStart > 0}
						<li class="queue-spacer" aria-hidden="true" style:height={`${queueStart * QUEUE_ROW_HEIGHT}px`}></li>
					{/if}
					{#each queueRows as { track, index } (queueKeys[index])}
						<li
							data-queue-index={index}
							animate:flip={{ duration: motion(DUR.state), easing: easeOut }}
							class:dragged={drag?.from === index}
							style:translate={rowShift(index)}
						>
							{#snippet queueRow()}
								<!-- The menu is a second way to what the row's buttons do. -->
								<!-- svelte-ignore a11y_no_static_element_interactions -->
								<div class="row" class:current={index === player.index} class:past={index < player.index}
									class:selected={queueSelect.has(index)}
									onclickcapture={(event) => queueSelect.click(event, index)}
									onmousedown={(event) => queueSelect.mousedown(event)}
									onpointerdown={(event) => queueSelect.pointerdown(event, index)}
									onpointermove={(event) => queueSelect.pointermove(event)}
									onpointerup={() => queueSelect.pointerend()}
									onpointercancel={() => queueSelect.pointerend()}
									oncontextmenu={(event) => {
										if (queueSelect.contextmenu(event, index)) return;
										if (queueSelect.has(index)) {
											contextMenu.open(event, { kind: 'selection' });
											return;
										}
										contextMenu.open(event, {
											kind: 'song',
											song: track,
											play: () => void player.jumpTo(index),
											remove: { label: 'Remove from the queue', run: () => player.removeAt(index) }
										});
									}}
								>
									<button class="row-art" onclick={() => player.jumpTo(index)} aria-label="Play {track.title}">
										<Cover coverArt={track.coverArt} offlineSrc={track.offline?.cover ?? null} size={96} alt="" radius="var(--r-sm)" />
										<span class="row-play"><Icon name="play" size={14} /></span>
									</button>
									<span class="row-text">
										<span class="row-title hh-truncate">{track.title}</span>
										<span class="row-sub hh-truncate hh-muted">
											{track.artist ?? 'Unknown artist'}{#if track.addedBy}<span class="row-by">{` · Added by ${track.addedBy.name}`}</span>{/if}
										</span>
									</span>
									<!-- Dragged by pointer or finger, or moved one place at a time
									     with the arrow keys while it has focus. -->
									<button
										class="row-grip"
										data-select-skip
										type="button"
										aria-label="Move {track.title}. Use the up and down arrow keys."
										title="Drag to reorder"
										onpointerdown={(event) => startDrag(event, index)}
										onpointermove={moveDrag}
										onpointerup={endDrag}
										onpointercancel={cancelDrag}
										onkeydown={(event) => nudge(event, index)}
									>
										<Icon name="grip" size={16} />
									</button>
									<button
										class="row-remove"
										onclick={() => player.removeAt(index)}
										aria-label="Remove {track.title} from the queue"
										title="Remove"
									>
										<Icon name="close" size={15} />
									</button>
								</div>
							{/snippet}
							<!-- On a phone, Svelte Bits' SwipeRow: a swipe to the left shows Remove,
							     and a long one removes the track. -->
							{#if player.sheetLayout}
								<SwipeRow
									actions={[{ id: 'remove', label: 'Remove', color: 'var(--danger-raised, var(--danger))', dismiss: true }]}
									onAction={() => player.removeAt(index)}
									onCommit={() => player.removeAt(index)}
									height={60}
									radius={8}
									rowColor="var(--bg-surface)"
									textColor="var(--text-default)"
									label={track.title}
									className="hh-swipe"
								>
									{@render queueRow()}
								</SwipeRow>
							{:else}
								{@render queueRow()}
							{/if}
						</li>
					{/each}
					{#if queueWindowed && queueEnd < player.queue.length}
						<li class="queue-spacer" aria-hidden="true" style:height={`${(player.queue.length - queueEnd) * QUEUE_ROW_HEIGHT}px`}></li>
					{/if}
				</ol>
				{#if player.queue.length === 0}
					<p class="queue-empty hh-muted">The queue is empty.</p>
				{:else}
					<button class="queue-clear" onclick={() => player.clearQueue()}>
						<Icon name="trash" size={14} />
						Clear queue
					</button>
				{/if}
			</div>
		{:else}
			<a
				class="art layer"
				style:--duotone={duotone}
				{...pullHandlers}
				onclick={artTapped}
				draggable="false"
				ondragstart={(event) => event.preventDefault()}
				in:lift={{ duration: DUR.state, distance: 0 }}
				out:lift={{ duration: DUR.hover, distance: 0, leaving: true }}
				href={song?.albumId ? `/albums/${song.albumId}` : '#'}
				aria-label={song ? (player.sheetLayout && !song.live ? 'Show the lyrics' : 'Open album') : 'Nothing playing'}
				aria-disabled={song?.albumId || (player.sheetLayout && song && !song.live) ? undefined : 'true'}
			>
				<!--
					The artwork runs into the panel's own top corners, so it carries
					their radius itself. See the note on `img` in Cover.
				-->
				<Cover
					coverArt={song?.coverArt ?? null}
					offlineSrc={song?.offline?.cover ?? null}
					size={768}
					alt=""
					radius="var(--r-xl) var(--r-xl) 0 0"
					hidpi
					fill
				/>
			</a>
			<!-- Over the artwork's fade, outside its mask, which would take the bars with it. -->
			<Visualiser place="player" />
		{/if}
	</div>

	<div class="chrome">
		<!-- Title block: the text, and the two round actions beside it. -->
		<div class="head">
			<div class="text" {@attach arrive(song?.id ?? null)}>
				{#if song}
					<h2 class="title hh-clamp-2" data-text={song.title}>{song.title}</h2>
					<p class="artist hh-truncate">
						{#if song.artistId}
							<a href="/artists/{song.artistId}">{song.artist ?? 'Unknown artist'}</a>
						{:else}
							{song.artist ?? 'Unknown artist'}
						{/if}
					</p>
					<p class="album hh-clamp-2 hh-muted">
						{#if song.albumId}
							<a href="/albums/{song.albumId}">{song.album ?? ''}</a>
						{:else}
							{song.album ?? ''}
						{/if}
					</p>
				{:else}
					<h2 class="title">Nothing playing</h2>
					<!-- An empty queue: a way to start something from the panel itself. -->
					<button class="hh-button start" onclick={() => playContainer('random')}>
						<Icon name="shuffle" size={16} />
						Shuffle library
					</button>
				{/if}
				<!-- While this browser hosts listening together: who is with it, and
				     the way back to the link. -->
				{#if together.party}
					<button class="live" onclick={() => (together.open = true)} title="Listening together">
						<span class="dot" aria-hidden="true"></span>
						Live · {together.listeners === 0 ? 'nobody yet' : `${together.listeners} listening`}
					</button>
				{/if}
			</div>

			<!-- A station is not a track of the library: nothing to favour, list, rate, read or share. -->
			{#if song && !song.live}
				<div class="rounds">
					<span class="round">
						<FavouriteButton id={song.id} kind="song" starred={song.starred} size={19} />
					</span>
					<button
						class="round"
						onclick={() => playlistPicker.open([song.id], song.title)}
						aria-label="Add to playlist"
						title="Add to playlist"
					>
						<Icon name="plus" size={19} />
					</button>
				</div>
			{/if}
		</div>

		{#if song && !song.live}
			<div class="fold" class:open={details} inert={!details}>
				<div>
					<dl class="facts">
						{#each facts as [term, value] (term)}
							<div>
								<dt class="hh-muted">{term}</dt>
								<dd class="hh-numeric hh-truncate">{value}</dd>
							</div>
						{/each}
						{#if page.data.ratings}
							<div class="rating">
								<dt class="hh-muted">Rating</dt>
								<dd><RatingStars id={song.id} kind="song" rating={song.rating} size={14} /></dd>
							</div>
						{/if}
					</dl>
					{#if page.data.downloads}
						<!-- With the file's other facts, where its format and size are
						     written, and not as a seventh tool. -->
						<a class="download" href="/api/download/{encodeURIComponent(song.id)}" download>
							<Icon name="download" size={14} />
							Download original{song.quality.format ? ` ${song.quality.format.toUpperCase()}` : ''}{song
								.quality.sizeBytes
								? ` · ${formatBytes(song.quality.sizeBytes)}`
								: ''}
						</a>
					{/if}
				</div>
			</div>
		{/if}

		<!-- Scrubber, with the times and the quality badge on the line below it. -->
		<div class="scrub">
			<Seekbar
				value={player.currentTime}
				max={player.duration}
				buffered={player.buffered}
				onseek={(seconds) => player.seek(seconds)}
				ariaLabel="Seek within track"
				formatValue={(value) => formatDuration(value)}
				unit={1}
			/>
			<div class="times">
				<span class="hh-numeric">{formatDuration(player.currentTime)}</span>
				<span class="middle">
					{#if player.karaoke && song && !song.live && !song.offline}
						<!--
							Playing as karaoke, the vocals turned down by the server. It
							stands in for the quality badge, which would name the file's
							format over a WAV the server made. Pressed, the song plays as
							it is.
						-->
						<button class="karaoke" type="button" aria-pressed="true" title="Karaoke" onclick={() => void player.setKaraoke(false)}>
							<Icon name="mic" size={12} />
							Karaoke
						</button>
					{:else if song && !song.live && showQualityBadge}
						<!--
							The badge says what reaches the speakers, and pressing it opens
							the path there: the file, the music server, this browser. The
							switch that asks the server to convert, or to send the file
							again, is in it, and flips without interrupting playback. The
							codec and the bitrate are in Settings.
						-->
						<QualityBadge
							quality={song.quality}
							transcode={player.settings?.transcode && !song.offline
								? {
										codec: player.settings.transcodeCodec,
										bitrateKbps: player.settings.transcodeBitrateKbps
									}
								: null}
							processed={player.outputRate
								? { rateHz: player.outputRate, by: processing.correction ? 'correction' : 'equaliser' }
								: null}
							level={player.levelOf(song)}
							volume={(player.muted ? 0 : player.volume) * player.volumeLimit}
							ontoggle={(next) => void player.setTranscoding(next)}
						/>
					{/if}
				</span>
				<span class="hh-numeric right">{song?.live ? 'Live' : `−${formatDuration(remaining)}`}</span>
			</div>
		</div>

		<!-- Transport. Plain glyphs at poster size, the way the reference has them. -->
		<div class="transport">
			<button
				class="edge"
				class:on={player.shuffle}
				onclick={(event) => {
					flipGlyph(event.currentTarget);
					player.toggleShuffle();
				}}
				aria-pressed={player.shuffle}
				aria-label="Shuffle"
				title="Shuffle"
			>
				<Icon name="shuffle" size={19} />
			</button>

			<button
				class="step"
				onclick={(event) => {
					skipGlyph(event.currentTarget, -1);
					void player.previous();
				}}
				disabled={!player.hasQueue}
				aria-label="Previous track"
				title="Previous"
			>
				<Icon name="previous" size={30} />
			</button>

			<button
				class="play"
				onclick={() => player.toggle()}
				disabled={!song}
				aria-label={player.running ? 'Pause' : 'Play'}
				aria-busy={player.buffering}
				title={player.running ? 'Pause' : 'Play'}
			>
				{#if player.buffering}
					<span class="spinner"><Busy cell={5} /></span>
				{:else}
					<!-- Both glyphs are drawn, one over the other, and the one not wanted
					     shrinks away as the other grows in. Heavier than the set's
					     default: at 34px the standard 2px stroke reads as a hairline
					     beside the artwork. -->
					<span class="glyph" class:on={!player.running}><Icon name="play" size={34} strokeWidth={3.4} /></span>
					<span class="glyph" class:on={player.running}><Icon name="pause" size={34} strokeWidth={3.4} /></span>
				{/if}
			</button>

			<button
				class="step"
				onclick={(event) => {
					skipGlyph(event.currentTarget, 1);
					void player.next();
				}}
				disabled={!player.canNext}
				aria-label="Next track"
				title="Next"
			>
				<Icon name="next" size={30} />
			</button>

			<button
				class="edge"
				class:on={player.repeat !== 'off'}
				onclick={(event) => {
					turnGlyph(event.currentTarget);
					player.cycleRepeat();
				}}
				aria-label="Repeat: {player.repeat}"
				title="Repeat: {player.repeat}"
			>
				<Icon name={player.repeat === 'one' ? 'repeat-one' : 'repeat'} size={19} />
			</button>
		</div>

		<div class="fold" class:open={volumeOpen} inert={!volumeOpen}>
			<div>
				<div class="volume">
					<button
						class="tool"
						onclick={(event) => {
							popGlyph(event.currentTarget);
							player.toggleMute();
						}}
						aria-label={player.muted ? 'Unmute' : 'Mute'}
						title={player.muted ? 'Unmute' : 'Mute'}
					>
						<Icon name={volumeIcon} size={17} />
					</button>
					<span class="volume-slider">
						<Seekbar
							value={player.muted ? 0 : player.volume}
							max={1}
							onseek={(value) => player.setVolume(value)}
							ariaLabel="Volume"
							formatValue={(value) => `${Math.round(value * 100)} percent`}
						/>
					</span>
					{#if audioOutputs.supported}
						<!-- Firefox opens its own picker; elsewhere the choices fold out below. -->
						<button
							class="tool"
							class:on={outputOpen || audioOutputs.current.id !== ''}
							onclick={() => (audioOutputs.picker ? void audioOutputs.pick() : (outputOpen = !outputOpen))}
							aria-expanded={audioOutputs.picker ? undefined : outputOpen}
							aria-label="Audio output: {audioOutputs.current.label}"
							title="Output: {audioOutputs.current.label}"
						>
							<Icon name="output" size={17} />
						</button>
					{/if}
					<!-- A speaker or a TV on the network. Where the browser lists its
					     outputs it is the last of them ("Cast…" below), so this button
					     is for Safari and iOS, which list none. -->
					{#if (player.castAvailable || player.casting) && !song?.offline && (!audioOutputs.supported || audioOutputs.picker)}
						<button
							class="tool"
							class:on={player.casting}
							onclick={() => void player.cast()}
							disabled={!song}
							aria-pressed={player.casting}
							aria-label={player.casting ? 'Casting; choose where to play' : 'Cast to a speaker or a TV'}
							title={player.casting ? 'Casting' : 'Cast'}
						>
							<Icon name="cast" size={17} />
						</button>
					{/if}
				</div>
				{#if audioOutputs.problem && (audioOutputs.picker || !outputOpen)}
					<p class="output-note hh-muted" role="status">{audioOutputs.problem}</p>
				{/if}
			</div>
		</div>

		<div class="fold" class:open={volumeOpen && outputOpen} inert={!(volumeOpen && outputOpen)}>
			<div>
				<div class="outputs" role="group" aria-label="Audio output">
					<div class="sleep">
						<button
							class="chip"
							class:active={audioOutputs.current.id === ''}
							onclick={() => void audioOutputs.choose({ id: '', label: 'System default' })}
						>
							System default
						</button>
						{#each audioOutputs.outputs as output (output.id)}
							<button
								class="chip"
								class:active={audioOutputs.current.id === output.id}
								onclick={() => void audioOutputs.choose(output)}
							>
								{output.label}
							</button>
						{/each}
						<!-- A speaker or a TV on the network: the same picker as the cast
						     button beside the volume. -->
						{#if (player.castAvailable || player.casting) && !song?.offline}
							<button
								class="chip cast"
								class:active={player.casting}
								onclick={() => void player.cast()}
								disabled={!song}
								aria-pressed={player.casting}
							>
								<Icon name="cast" size={13} />
								{player.casting ? 'Casting' : 'Cast…'}
							</button>
						{/if}
					</div>
					{#if !audioOutputs.named}
						<div>
							<button
								class="chip"
								disabled={audioOutputs.listing}
								onclick={() => void audioOutputs.nameOutputs()}
							>
								{audioOutputs.listing ? 'Listing…' : 'List outputs'}
							</button>
						</div>
					{/if}
					{#if audioOutputs.problem}
						<p class="output-note hh-muted" role="status">{audioOutputs.problem}</p>
					{/if}
				</div>
			</div>
		</div>

		<div class="fold" class:open={sleepOpen} inert={!sleepOpen}>
			<div>
				<div class="sleep" role="group" aria-label="Sleep timer">
					{#each SLEEP_MINUTES as minutes (minutes)}
						<button
							class="chip"
							class:active={player.sleep?.kind === 'at' && player.sleep.minutes === minutes}
							onclick={() => chooseSleep(minutes)}
						>
							{minutes} min
						</button>
					{/each}
					<button
						class="chip"
						class:active={player.sleep?.kind === 'track'}
						onclick={() => chooseSleep('track')}
					>
						End of track
					</button>
					{#if player.sleep}
						<button class="chip" onclick={() => chooseSleep(null)}>Off</button>
					{/if}
				</div>
			</div>
		</div>

		{#if player.sheetLayout}
			<div class="fold" class:open={moreOpen} inert={!moreOpen}>
				<div>
					<div class="more" role="group" aria-label="More">
						<button
							class="chip"
							class:active={details}
							disabled={!song || song.live}
							onclick={() => {
								details = !details;
								moreOpen = false;
							}}
						>
							<Icon name="info" size={14} />
							Track details
						</button>
						{#if page.data.sharing}
							<button
								class="chip"
								disabled={!song || song.live}
								onclick={() => {
									moreOpen = false;
									if (song) shareComposer.open(song);
								}}
							>
								<Icon name="share" size={14} />
								Share
							</button>
						{/if}
						<button
							class="chip"
							class:active={volumeOpen}
							onclick={() => {
								volumeOpen = !volumeOpen;
								moreOpen = false;
							}}
						>
							<Icon name={volumeIcon} size={14} />
							Volume
						</button>
						<button
							class="chip"
							class:active={sleepOpen || player.sleep !== null}
							onclick={() => {
								sleepOpen = !sleepOpen;
								moreOpen = false;
							}}
						>
							<Icon name="moon" size={14} />
							{sleepMinutesLeft !== null ? `Sleep in ${sleepMinutesLeft} min` : 'Sleep timer'}
						</button>
						{#if remote.peers.length + remote.apps.length > 0}
							<button
								class="chip"
								onclick={() => {
									moreOpen = false;
									remote.open = true;
								}}
							>
								<Icon name="devices" size={14} />
								Devices ({remote.peers.length + remote.apps.length})
							</button>
						{/if}
					</div>
				</div>
			</div>
		{/if}

		<!-- The footer row, which is what switches the stage. -->
		<Tip group>
			<div class="tools">
				<Tip label="Lyrics">
					<button
						class="tool"
						class:on={lyricsWindow.open}
						onclick={showLyrics}
						disabled={!song || song.live}
						aria-pressed={lyricsWindow.open}
						aria-label="Lyrics"
					>
						<Icon name="lyrics" size={18} />
					</button>
				</Tip>

				{#if player.sheetLayout}
					<!-- A phone's row: lyrics, the queue and the way down, with the rest
					     in a fold, labelled. Seven unlabelled glyphs in a row read as one. -->
					<Tip label="More">
						<button
							class="tool"
							class:on={moreOpen || player.sleep !== null}
							onclick={() => (moreOpen = !moreOpen)}
							aria-expanded={moreOpen}
							aria-label={sleepMinutesLeft !== null ? `More, sleep timer ${sleepMinutesLeft} minutes left` : 'More'}
						>
							<Icon name="more" size={18} />
							{#if sleepMinutesLeft !== null}
								<span class="count hh-numeric">{sleepMinutesLeft}</span>
							{/if}
						</button>
					</Tip>
				{:else}
					<Tip label="Track details">
						<button
							class="tool"
							class:on={details}
							onclick={() => (details = !details)}
							disabled={!song || song.live}
							aria-pressed={details}
							aria-label="Track details"
						>
							<Icon name="info" size={18} />
						</button>
					</Tip>
					<!-- Here and not beside the favourite and playlist buttons: a third 44px
					     round there leaves the title about 160px on a docked panel. -->
					{#if page.data.sharing}
						<Tip label="Share">
							<button
								class="tool"
								onclick={() => song && shareComposer.open(song)}
								disabled={!song || song.live}
								aria-label="Share a link to this song"
							>
								<Icon name="share" size={18} />
							</button>
						</Tip>
					{/if}

					<Tip label="Volume">
						<button
							class="tool"
							class:on={volumeOpen}
							onclick={() => (volumeOpen = !volumeOpen)}
							aria-pressed={volumeOpen}
							aria-label="Volume"
						>
							<Icon name={volumeIcon} size={18} />
						</button>
					</Tip>

					<Tip label="Sleep timer">
						<button
							class="tool"
							class:on={sleepOpen || player.sleep !== null}
							onclick={() => (sleepOpen = !sleepOpen)}
							aria-expanded={sleepOpen}
							aria-label={sleepMinutesLeft !== null
								? `Sleep timer, pausing in ${sleepMinutesLeft} minutes`
								: player.sleep
									? 'Sleep timer, pausing at the end of this track'
									: 'Sleep timer'}
						>
							<Icon name="moon" size={18} />
							{#if sleepMinutesLeft !== null}
								<span class="count hh-numeric">{sleepMinutesLeft}</span>
							{/if}
						</button>
					</Tip>

					<!-- Only while another browser of the account has the player open, or
					     another app of it is playing, so the row is otherwise its usual
					     seven. -->
					{#if remote.peers.length + remote.apps.length > 0}
						<Tip label="Devices">
							<button
								class="tool"
								class:on={remote.open}
								onclick={() => (remote.open = true)}
								aria-label="Devices ({remote.peers.length + remote.apps.length} other)"
							>
								<Icon name="devices" size={18} />
								<span class="count hh-numeric">{remote.peers.length + remote.apps.length}</span>
							</button>
						</Tip>
					{/if}
				{/if}

				<Tip label="Queue ({player.queue.length})">
					<button
						class="tool"
						class:on={player.queueOpen}
						onclick={showQueue}
						aria-pressed={player.queueOpen}
						aria-label={player.queue.length > 0
							? `Queue, ${player.queue.length} ${player.queue.length === 1 ? 'track' : 'tracks'}`
							: 'Queue'}
					>
						<Icon name="queue" size={18} />
						<!-- Keyed, so a track added from anywhere pops the count as it changes. -->
						{#key player.queue.length}
							{#if player.queue.length > 0}
								<span class="count hh-numeric">{player.queue.length}</span>
							{/if}
						{/key}
					</button>
				</Tip>

				{#if player.sheetLayout}
					<!-- On a phone the volume, in the place the way down had: the sheet
					     goes down by its handle or a pull (2026-11-28). -->
					<Tip label="Volume">
						<button
							class="tool"
							class:on={volumeOpen}
							onclick={() => (volumeOpen = !volumeOpen)}
							aria-pressed={volumeOpen}
							aria-label="Volume"
						>
							<Icon name={volumeIcon} size={18} />
						</button>
					</Tip>
				{:else}
					<Tip label="Hide the player">
						<button
							id="player-hide"
							class="tool"
							onclick={hidePanel}
							aria-label="Hide the player"
						>
							<Icon name="chevron-right" size={18} />
						</button>
					</Tip>
				{/if}
			</div>
		</Tip>

		{#if player.error}
			<p class="error" role="alert">{player.error}</p>
		{/if}
	</div>
</aside>

<style>
	.panel {
		--fold: var(--dur-state) var(--ease-out);
		height: 100%;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		/* The artwork's height is capped against the panel's width (see `.art`),
		   which needs a container to measure. */
		container-type: inline-size;
		/*
		 * No top or side padding: the artwork runs to the panel's edges and
		 * carries the top corners' radius itself, with this clip as the
		 * backstop. The controls carry their own padding; on a phone the panel
		 * adds the foot's safe area below them.
		 */
	}

	/* Everything below the stage, as one block. */
	.chrome {
		--chrome-gap: var(--space-4);
		flex: none;
		display: flex;
		flex-direction: column;
		gap: var(--chrome-gap);
		padding: var(--space-4);
	}

	/*
	 * Anything in the chrome that opens and closes folds.
	 *
	 * The row goes from `0fr` to `1fr`, which interpolates to the content's
	 * height without measuring it. On a tall panel the artwork takes up the
	 * difference on the same frames: the chrome is fixed-size and the stage
	 * gives height away, so opening this shrinks the cover and its crop closes
	 * in. A short sheet scrolls the chrome instead, below.
	 *
	 * The negative margin is the gap. A flex gap is paid for a child that is
	 * present whatever its height, so a closed fold would hold an empty gap
	 * between the title and the scrubber. This cancels that one, and animates
	 * with the rest.
	 *
	 * Longer than `--transition`: this moves the artwork too, and at 160ms a
	 * 60px fold reads as a jump.
	 */
	.fold {
		flex: none;
		display: grid;
		grid-template-rows: 0fr;
		opacity: 0;
		margin-block-start: calc(var(--chrome-gap) * -1);
		transition:
			grid-template-rows var(--fold),
			opacity var(--fold),
			margin-block-start var(--fold);
	}

	.more {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
		padding-block: var(--space-2);
	}

	.more .chip {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
	}

	.fold.open {
		grid-template-rows: 1fr;
		opacity: 1;
		margin-block-start: 0;
	}

	/* The clipped row. `min-height: 0` lets a grid item be shorter than its
	   content, so the row can reach zero. */
	.fold > * {
		overflow: hidden;
		min-height: 0;
	}

	/* ── Stage ────────────────────────────────────────────────────────── */

	/*
	 * On a tall panel, the one part that gives up its height. Everything below
	 * is fixed-size chrome that must stay reachable, so a short panel shrinks
	 * the artwork. The short-sheet rules below give the chrome its own scroller
	 * instead of letting it clip the transport.
	 */
	.stage {
		/*
		 * Takes the room the controls do not. The artwork caps its own height,
		 * so any slack ends up below the artwork's fade, where it reads as the
		 * tail of the fade.
		 */
		flex: 1 1 auto;
		/* Both text views fill the stage and scroll inside themselves. */
		overflow: hidden;
		min-height: 0;
		/*
		 * One cell, and every view placed in it. A flex column put the outgoing
		 * view above the incoming one and gave each half the height during a
		 * swap, so the artwork jumped as the lyrics arrived. In one grid cell
		 * they cross over each other in place.
		 */
		display: grid;
		grid-template: 'stage' 1fr / 1fr;
	}

	/* Every view in the one cell, animating or not: auto-placement would give a
	   second, outgoing view a row of its own. */
	.stage > :global(*) {
		grid-area: stage;
		min-height: 0;
	}

	/*
	 * The artwork behind the lyrics and queue. It is the cover itself, blurred
	 * so it reads as light and shapes rather than a picture under the words,
	 * with a veil of the pane's surface over it so the text keeps its contrast
	 * on a bright cover. Like `.art`, it dissolves at the foot into the
	 * controls instead of ending on a line.
	 *
	 * The blur is on the image and never animated: a filter moving per frame
	 * repaints the stage and has caused artefacts around the panel's own
	 * backdrop-filter on iOS. Only the layer's opacity fades.
	 */
	.stage-art {
		position: relative;
		z-index: 0;
		overflow: hidden;
		pointer-events: none;
		-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 62%, transparent 100%);
		mask-image: linear-gradient(to bottom, #000 0%, #000 62%, transparent 100%);
	}

	.stage-art :global(.cover) {
		width: 100%;
		height: 100%;
		border: none;
		border-radius: 0;
		background: none;
	}

	.stage-art :global(img) {
		filter: blur(9px) saturate(1.3) brightness(0.52);
		transform: scale(1.18);
		transform-origin: center;
	}

	/* No placeholder glyph behind the words when a cover has failed. */
	.stage-art :global(.placeholder) {
		display: none;
	}

	/* A smooth veil of the pane's ground over the blurred cover. */
	.stage-art::after {
		content: '';
		position: absolute;
		inset: 0;
		background: linear-gradient(
			to bottom,
			color-mix(in srgb, var(--bg-surface) 52%, transparent) 0%,
			color-mix(in srgb, var(--bg-surface) 63%, transparent) 55%,
			color-mix(in srgb, var(--bg-surface) 94%, transparent) 100%
		);
		pointer-events: none;
	}

	:global([data-theme='light']) .stage-art :global(.cover) {
		opacity: 0.58;
	}

	:global([data-theme='light']) .stage-art :global(img) {
		filter: blur(9px) saturate(1.15) brightness(1.12);
	}

	:global([data-theme='light']) .stage-art::after {
		background: linear-gradient(
			to bottom,
			color-mix(in srgb, var(--bg-surface) 52%, transparent) 0%,
			color-mix(in srgb, var(--bg-surface) 64%, transparent) 55%,
			color-mix(in srgb, var(--bg-surface) 94%, transparent) 100%
		);
	}

	@media (prefers-reduced-transparency: reduce) {
		.stage-art {
			display: none;
		}
	}

	/* The words move and the artwork under them only fades. */
	.lyrics-layer {
		position: relative;
		z-index: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
		overflow: hidden;
	}


	/*
	 * The arriving view fades up, so the stage does not cut between a cover and
	 * a page of lyrics.
	 *
	 * The queue arrives this way and leaves at once: holding it for a fade
	 * means holding a list that can be a thousand rows. The lyrics and the
	 * artwork are bounded, so they transition both ways and cross over each
	 * other in the stage's cell.
	 */
	.stage > :global(*:not(.layer)) {
		animation: stage-in var(--dur-state) var(--ease-out) both;
	}

	@keyframes stage-in {
		from {
			opacity: 0;
		}
	}

	/*
	 * Full width, all the height the controls do not want, and cropped to fit:
	 * the cover is square, so a box half again as tall as it is wide shows its
	 * middle, larger.
	 *
	 * A cap at 125cqw once held the crop down, and left a band of bare panel
	 * between the end of the artwork's fade and the title. Filling the stage
	 * crops about eight percent more off each side of the cover.
	 */
	.art {
		display: block;
		width: 100%;
		height: 100%;
		/*
		 * It dissolves into the controls. The mask is on the artwork, not a
		 * gradient laid over it: an overlay would have to match the panel's
		 * translucent ground, which changes with the cover behind it, and would
		 * show as a band on some artwork.
		 */
		-webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 68%, transparent 100%);
		mask-image: linear-gradient(to bottom, #000 0%, #000 68%, transparent 100%);
	}

	.art[aria-disabled='true'] {
		pointer-events: none;
	}

	/* Dither over the artwork, so its fade into the controls does not step. See
	   `--grain` in app.css. Inside the mask, so it fades out with it. */
	.art {
		position: relative;
	}

	.art::after {
		content: '';
		position: absolute;
		inset: 0;
		background: var(--grain) 0 0 / var(--grain-size) var(--grain-size) repeat;
		border-radius: inherit;
		pointer-events: none;
	}

	/* ── Queue, in the stage's place ──────────────────────────────────── */

	/*
	 * A phone's queue rows (SwipeRow) at rest: clear, as the lyrics are, on the
	 * pane's own ground and its grid. The row's face and the Remove drawer
	 * under it are drawn only while a row is swiped, open, or going: at rest
	 * the face hid the grid in a card per song, and see-through, the drawer
	 * showed red. The face is set on the row's own style, so this needs the
	 * `!important` to win (2026-11-29).
	 */
	:global(.hh-swipe[data-phase='idle']:not([data-dragging]):not([data-open])) {
		--sr-row: transparent !important;
	}

	:global(.hh-swipe[data-phase='idle']:not([data-dragging]):not([data-open]) > div > div:first-child) {
		visibility: hidden;
	}

	.queue {
		position: relative;
		z-index: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
		gap: var(--space-2);
		/* The artwork bleeds to the panel's edges; a list must not. */
		padding: var(--space-4) var(--space-4) 0;
	}

	/* The heading and the count, and at the far end the queue's actions. */
	.queue-head {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		min-height: 2rem;
	}

	.queue-title {
		font-size: 1.0625rem;
		font-weight: 700;
		letter-spacing: -0.01em;
		color: var(--text-strong);
	}

	.queue-count {
		font-size: 0.8125rem;
		color: var(--text-muted);
	}

	.queue-actions {
		display: flex;
		align-items: center;
		gap: var(--space-1);
		margin-left: auto;
	}

	.queue-list {
		list-style: none;
		margin: 0;
		padding: 0;
		overflow-y: auto;
		/* The window replaces rows above the viewport; scroll anchoring would
		   put that change back and carry the list to the end. */
		overflow-anchor: none;
		min-height: 0;
		flex: 0 1 auto;
	}

	/* Rows the dragged one passes step aside smoothly. The dragged row follows
	   the pointer with no lag. */
	.queue-list > li {
		position: relative;
		transition: translate var(--dur-hover) var(--ease-out);
	}

	.queue-list > li.queue-spacer {
		pointer-events: none;
		transition: none;
	}

	.queue-list > li.dragged {
		z-index: 2;
		transition: none;
		background: var(--bg-raised);
		border-radius: var(--r-sm);
		box-shadow: var(--shadow-mid);
	}

	.row-grip,
	.row-remove {
		display: grid;
		place-items: center;
		width: 1.75rem;
		height: 2.75rem;
		border-radius: var(--r-sm);
		color: var(--text-faint);
		opacity: 0;
		transition:
			opacity var(--transition),
			color var(--transition);
	}

	.row-grip {
		cursor: grab;
		/* The handle takes the gesture; without this a finger scrolls the list. */
		touch-action: none;
	}

	.row-grip:hover,
	.row-grip:focus-visible,
	.dragged .row-grip {
		color: var(--glow-color);
	}

	.dragged .row-grip {
		cursor: grabbing;
	}

	.row {
		display: grid;
		flex: 1;
		min-width: 0;
		grid-template-columns: 2.75rem minmax(0, 1fr) auto auto;
		align-items: center;
		gap: var(--space-3);
		min-height: 3.75rem;
		padding: 0.4rem 0;
		border-radius: var(--r-sm);
		transition: background-color var(--transition);
	}

	.row:hover {
		background: color-mix(in srgb, var(--bg-raised) 42%, transparent);
	}

	.row:hover .row-grip,
	.row:hover .row-remove,
	.row:focus-within .row-grip,
	.row:focus-within .row-remove,
	.row-grip:focus-visible,
	.row-remove:focus-visible,
	.dragged .row-grip {
		opacity: 1;
	}

	@media (pointer: coarse) {
		.row-grip {
			opacity: 1;
		}
	}

	.row.past {
		opacity: 0.55;
	}

	/* A picked entry: the accent's ground, faint, with an edge where it starts. */
	.row.selected {
		border-radius: var(--r-sm);
		background: var(--accent-wash, color-mix(in srgb, var(--accent) 16%, transparent));
		box-shadow: inset 2px 0 0 var(--accent);
	}

	/* A long press picks an entry (`selection.svelte.ts`); iOS would select its text instead. */
	@media (pointer: coarse) {
		.row {
			-webkit-touch-callout: none;
			-webkit-user-select: none;
			user-select: none;
		}
	}

	.row.current .row-title {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	.row-art {
		position: relative;
		width: 2.75rem;
		border-radius: var(--r-sm);
		overflow: hidden;
	}

	.row-play {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		background: rgb(0 0 0 / 0.5);
		color: #fff;
		opacity: 0;
		transition: opacity var(--transition);
	}

	.row-art:hover .row-play,
	.row-art:focus-visible .row-play {
		opacity: 1;
	}

	.row-text {
		display: grid;
		gap: 0.15rem;
		min-width: 0;
	}

	.row-title {
		font-size: 0.9375rem;
		font-weight: 500;
		line-height: 1.3;
		color: var(--text-strong);
	}

	.row-sub {
		font-size: 0.8125rem;
		line-height: 1.35;
	}

	/* Who added a track, while listening together. */
	.row-by {
		color: var(--text-default);
	}

	.row-remove:hover {
		color: var(--glow-color);
		filter: var(--glow-icon);
	}

	.queue-empty,
	.queue-clear {
		font-size: 0.875rem;
		padding: 0.2rem 0;
	}

	.queue-empty {
		padding-top: var(--space-3);
	}

	.queue-clear {
		display: flex;
		align-items: center;
		align-self: flex-start;
		gap: var(--space-2);
		color: var(--text-muted);
	}

	.queue-clear:hover {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	/* ── Title block ──────────────────────────────────────────────────── */

	.head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-3);
		flex: none;
	}

	.text {
		min-width: 0;
	}

	.title {
		margin: 0;
		font-size: 1.375rem;
		line-height: 1.15;
	}

	.artist,
	.album {
		margin: 0.15rem 0 0;
		font-size: 0.9375rem;
	}

	.artist {
		color: var(--text-default);
	}

	/* Underlined: this one links to the artist, and the line under it to the
	   album. */
	.artist a {
		text-decoration: underline;
		text-underline-offset: 3px;
		text-decoration-thickness: 1px;
		text-decoration-color: color-mix(in srgb, currentColor 45%, transparent);
	}

	.artist a:hover,
	.album a:hover {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	.rounds {
		display: flex;
		gap: var(--space-2);
		flex: none;
	}

	/* Circular, translucent, 44px: the size a finger needs, and a shape apart
	   from the transport row's. */
	.round,
	.round :global(button) {
		width: 2.75rem;
		height: 2.75rem;
		border-radius: 50%;
		display: grid;
		place-items: center;
		background: var(--control-face);
		-webkit-backdrop-filter: var(--control-blur);
		backdrop-filter: var(--control-blur);
		border: 1px solid var(--border-strong);
		color: var(--text-muted);
	}

	/* FavouriteButton draws its own button, so the wrapper adds no second face
	   behind it. */
	/* The heart takes the round's colour, as the glyphs beside it do. */
	.round {
		--fav-idle: currentColor;
		--fav-liked: currentColor;
	}

	.round:has(:global(button)) {
		background: none;
		border: none;
		-webkit-backdrop-filter: none;
		backdrop-filter: none;
	}

	.round:hover,
	.round :global(button:hover) {
		color: var(--glow-color);
		filter: var(--glow-icon);
	}

	/* Liquid's rounds are small glass, edged by a hairline of light, as the
	   buttons over Apple's players are. */
	:global([data-theme='dark']) .round,
	:global([data-theme='dark']) .round :global(button) {
		border-color: var(--glass-edge);
		box-shadow: inset 0 1px 0 var(--glass-sheen);
		color: var(--text-strong);
	}

	:global([data-theme='dark']) .round:has(:global(button)) {
		box-shadow: none;
	}

	/* ── Listening together ──────────────────────────────────────────── */

	.start {
		margin-top: var(--space-3);
	}

	.live {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		margin-top: var(--space-2);
		padding: 0.2rem 0.6rem;
		border-radius: var(--r-pill);
		border: 1px solid var(--border-strong);
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--text-strong);
	}

	.live:hover {
		color: var(--glow-color);
	}

	.live .dot {
		width: 0.45rem;
		height: 0.45rem;
		border-radius: 50%;
		background: var(--live-raised, var(--live, var(--danger)));
	}

	/* ── Track details ───────────────────────────────────────────────── */

	.facts {
		flex: none;
		margin: 0;
		display: grid;
		gap: 0.15rem;
		font-size: 0.75rem;
	}

	.facts > div {
		display: grid;
		grid-template-columns: 7.5rem minmax(0, 1fr);
		gap: var(--space-3);
	}

	.facts dt,
	.facts dd {
		margin: 0;
	}

	.facts dd {
		color: var(--text-default);
	}

	/* The stars' own padding would push the row taller than the text rows. */
	.facts .rating {
		align-items: center;
	}

	.facts .rating dd {
		margin-left: -0.15rem;
	}

	.download {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-2);
		font-size: 0.75rem;
		color: var(--text-muted);
		text-decoration: none;
		transition:
			color var(--transition),
			text-shadow var(--transition);
	}

	.download:hover {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	/* ── Scrubber ────────────────────────────────────────────────────── */

	.scrub {
		flex: none;
		display: grid;
		gap: var(--space-2);
	}

	.times {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
		align-items: center;
		gap: var(--space-2);
		font-size: 0.75rem;
		color: var(--text-faint);
	}

	.times .right {
		text-align: right;
	}

	.times .middle {
		display: inline-flex;
		align-items: center;
		gap: var(--space-1);
	}

	/* The quality badge's shape, in the accent: a mode the listener chose. */
	.karaoke {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.1rem 0.45rem;
		border-radius: var(--r-sm);
		border: 1px solid var(--accent);
		color: var(--accent);
		font-size: 0.6875rem;
		font-weight: 500;
		line-height: 1.5;
		white-space: nowrap;
	}

	/* ── Transport ───────────────────────────────────────────────────── */

	.transport {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
		padding: var(--space-1) 0;
	}

	.edge,
	.step,
	.play {
		display: grid;
		place-items: center;
		border-radius: var(--r-md);
		color: var(--text-strong);
		transition:
			color var(--transition),
			filter var(--transition),
			opacity var(--transition),
			scale var(--dur-state) var(--ease-spring);
	}

	/*
	 * Pressed, the transport gives under the pointer and springs back on
	 * release. `scale` on the buttons themselves, which carry no glass. Touch
	 * screens get the opacity cue in `app.css`.
	 */
	@media (hover: hover) {
		.edge:active:not(:disabled),
		.step:active:not(:disabled),
		.play:active:not(:disabled),
		.tool:active:not(:disabled) {
			scale: 0.88;
			transition-duration: var(--dur-press);
		}
	}

	.play {
		position: relative;
	}

	/* Play and pause, one over the other. The one not wanted shrinks to 60
	   percent and fades, and the wanted one springs back to full size. */
	.glyph {
		grid-area: 1 / 1;
		display: grid;
		opacity: 0;
		scale: 0.6;
		transition:
			opacity var(--dur-hover) var(--ease-out),
			scale var(--dur-state) var(--ease-spring);
	}

	.glyph.on {
		opacity: 1;
		scale: 1;
	}

	.edge {
		color: var(--text-faint);
		padding: 0.4rem;
	}

	.step,
	.play {
		padding: 0.25rem 0.4rem;
	}

	.edge:hover,
	.step:hover,
	.play:hover {
		color: var(--glow-color);
		filter: var(--glow-icon);
	}

	.edge.on {
		color: var(--accent);
	}

	.edge:disabled,
	.step:disabled,
	.play:disabled {
		opacity: 0.35;
		cursor: not-allowed;
		filter: none;
	}

	.spinner {
		display: grid;
		place-items: center;
	}


	@media (prefers-reduced-motion: reduce) {
		/* Both states are correct without the movement. */
		.fold {
			transition: none;
		}

		.stage > :global(*:not(.layer)) {
			animation: none;
		}
	}

	/* ── Volume and tools ────────────────────────────────────────────── */

	.volume {
		flex: none;
		display: flex;
		align-items: center;
		gap: var(--space-3);
	}

	/*
	 * The slider takes the rest of the row. Seekbar's rail is `width: 100%`,
	 * which as a bare flex child resolved against a zero-width box: a volume
	 * control with no length to drag along.
	 */
	.volume-slider {
		flex: 1;
		min-width: 0;
	}

	.chip.cast {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
	}

	.outputs {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.output-note {
		margin: 0;
		font-size: 0.75rem;
		line-height: 1.4;
	}

	/* The chip look of `SortChips`, as buttons: a timer is not a URL. */
	.sleep {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-1);
	}

	.chip {
		padding: 0.3rem 0.75rem;
		border-radius: var(--r-pill);
		border: 1px solid var(--border-hairline);
		background: var(--control-face);
		color: var(--text-muted-through);
		font-size: 0.8125rem;
		font-weight: 500;
		white-space: nowrap;
		transition:
			text-shadow var(--transition),
			color var(--transition),
			border-color var(--transition),
			background var(--transition);
	}

	.chip:hover {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
		border-color: var(--border-strong);
	}

	.chip.active {
		background: var(--accent-selected, var(--accent));
		border-color: var(--accent);
		color: var(--accent-text-raised, var(--accent-contrast));
		text-shadow: none;
	}

	.tools {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding-top: var(--space-2);
		border-top: 1px solid var(--border-hairline);
	}

	.tool {
		position: relative;
		display: grid;
		place-items: center;
		width: 2.75rem;
		height: 2.75rem;
		border-radius: var(--r-md);
		color: var(--text-faint);
		transition:
			color var(--transition),
			filter var(--transition),
			scale var(--dur-state) var(--ease-spring);
	}

	.tool:hover,
	.tool.on {
		color: var(--glow-color);
		filter: var(--glow-icon);
	}

	.tool:disabled {
		opacity: 0.4;
		cursor: not-allowed;
		filter: none;
	}

	/* A change of count, from here or from an "Add to queue" anywhere else. */
	@keyframes count-pop {
		from {
			scale: 0.4;
		}
	}

	.count {
		animation: count-pop var(--dur-state) var(--ease-spring);
		position: absolute;
		top: 0.3rem;
		right: 0.25rem;
		min-width: 1.05rem;
		padding: 0 0.2rem;
		border-radius: 999px;
		background: var(--accent);
		color: var(--accent-contrast);
		font-size: 0.6875rem;
		line-height: 1.05rem;
		text-align: center;
	}

	.error {
		flex: none;
		margin: 0;
		font-size: 0.75rem;
		color: var(--danger);
	}

	/* The phone's handle and its downward chevron; see the narrow rules below. */
	.grabber {
		display: none;
	}

	/* ── Narrow ──────────────────────────────────────────────────────── */

	/*
	 * As a sheet the panel is as wide as the screen, so the artwork would fill
	 * the viewport. Capped, the transport stays above the fold.
	 */
	@media (max-width: 60rem) {
		/*
		 * A sheet covers the page, so it is much less see-through than a column:
		 * at the docked opacity the album behind it read through the metadata.
		 * The blur stays, so the cover's colour still comes through as a wash.
		 */
		.panel {
			--glass-base: 92%;
			/* Full width to the foot of the screen, rounded at the top like a
			   music app's now-playing sheet. */
			border-radius: var(--r-xl) var(--r-xl) 0 0;
			border-bottom: none;
			padding-bottom: env(safe-area-inset-bottom, 0px);
		}

		/*
		 * The handle, a short pill across the top of the artwork. The strip it
		 * sits in is the whole width and 28px tall, so the thumb does not have
		 * to find the pill itself, but only the pill is drawn: no bar behind
		 * it. A thin ring keeps the pill readable on a pale cover.
		 */
		.grabber {
			display: block;
			position: absolute;
			inset: 0 0 auto;
			height: 1.75rem;
			z-index: 3;
			touch-action: none;
			/* A button now, for the keyboard and a screen reader: none of a button's face. */
			padding: 0;
			border: 0;
			background: none;
			-webkit-tap-highlight-color: transparent;
		}

		.grabber:focus-visible span {
			outline: 2px solid var(--accent);
			outline-offset: 3px;
		}

		.grabber span {
			position: absolute;
			top: 0.5rem;
			left: 50%;
			width: 2.5rem;
			height: 5px;
			margin-left: -1.25rem;
			border-radius: var(--r-pill);
			background: rgb(255 255 255 / 0.72);
			box-shadow:
				0 0 0 1px rgb(0 0 0 / 0.18),
				0 1px 3px rgb(0 0 0 / 0.35);
		}

		/* Pulled down by, as well as the handle: it is most of the top of the
		   sheet. It is a link, so the press that starts a pull must not drag the
		   link or its picture (which cancels the pull) or bring up iOS's link
		   preview. */
		.art {
			touch-action: none;
			-webkit-touch-callout: none;
			-webkit-user-drag: none;
		}

		.art :global(img) {
			-webkit-user-drag: none;
		}

		/* Clear the sheet's 28px handle strip; the heading sits under it. */
		.queue {
			padding-top: 2.25rem;
		}
	}

	/* A short sheet gives the controls a scroller of their own. The stage keeps
	   a useful crop rather than collapsing to zero when details are open, and
	   the transport and tools remain reachable by scrolling the chrome. Queue
	   and lyrics keep 12rem: at 16px that leaves a complete 52px queue row after
	   the heading, padding and Clear queue. The folds keep their existing grid
	   animation; only their shared gap changes. */
	@media (max-width: 60rem) and (max-height: 46rem) {
		.stage {
			flex: 1 1 12rem;
			min-height: 6rem;
		}

		.stage:has(.queue),
		.stage:has(.lyrics-layer) {
			min-height: 12rem;
		}

		.chrome {
			--chrome-gap: var(--space-2);
			flex: 0 1 auto;
			min-height: 0;
			padding: var(--space-3);
			overflow-y: auto;
			overscroll-behavior: contain;
		}

		.head {
			gap: var(--space-2);
		}

		/* The theme blocks below are more specific than a bare class. Include
		   the panel and the links so these compact sizes still win there. */
		.panel .head .title {
			display: -webkit-box;
			-webkit-box-orient: vertical;
			-webkit-line-clamp: 2;
			line-clamp: 2;
			overflow: hidden;
			font-size: 1.125rem;
		}

		.panel .head .artist,
		.panel .head .artist a,
		.panel .head .album,
		.panel .head .album a {
			font-size: 0.8125rem;
		}

		.panel .head .album {
			-webkit-line-clamp: 1;
			line-clamp: 1;
		}

		.rounds {
			gap: var(--space-1);
		}

		.scrub {
			gap: var(--space-1);
		}

		.transport {
			padding-block: 0;
		}

		.more {
			padding-block: 0;
		}

		.tools {
			padding-top: var(--space-1);
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/*
	 * How the artwork meets the panel, by the account's choice (`playerArt` in
	 * Settings, on the root as `data-art`). Each is drawn by the layer that
	 * carries the grain in the other themes, inside the mask on `.art` that ends
	 * the picture.
	 *
	 * Dots: the artwork dissolves into the dot grid. The layer is a sheet of the
	 * pane's colour with a hole every 7px, faded in over the last third of its
	 * height, so the picture is whole at the top, then seen through the holes,
	 * then gone. The colours of the cover are untouched. Plain is the default.
	 */
	:global([data-theme='terminal']) .art::after {
		background: radial-gradient(circle, transparent 2px, var(--bg-surface) 2.7px) 0 0 / 7px 7px;
		-webkit-mask-image: linear-gradient(to bottom, transparent 64%, #000 96%);
		mask-image: linear-gradient(to bottom, transparent 64%, #000 96%);
	}

	/* Plain: the fade alone, as Liquid has it, without the grain. */
	:global([data-theme='terminal'][data-art='plain']) .art::after {
		background: none;
	}

	/* Scanlines: a line of the pane's colour at 62 percent on every third row,
	   over the whole picture. */
	:global([data-theme='terminal'][data-art='scanlines']) .art::after {
		background: repeating-linear-gradient(
			to bottom,
			transparent 0 2px,
			color-mix(in srgb, var(--bg-surface) 62%, transparent) 2px 3px
		);
		-webkit-mask-image: none;
		mask-image: none;
	}

	/*
	 * Duotone: the picture in grey, multiplied by the cover's own colour
	 * (`--duotone`, set on `.art` by the script), so its lights are that colour
	 * and its darks stay black. Until the cover is read the layer is clear and
	 * the picture is in grey alone; the colour then fades in over it.
	 * The filter is on the cover's own box, under the layer, and the mask on
	 * `.art` keeps the blend inside it.
	 */
	:global([data-theme='terminal'][data-art='duotone']) .art :global(.cover) {
		filter: grayscale(1) contrast(1.08);
	}

	:global([data-theme='terminal'][data-art='duotone']) .art::after {
		background: var(--duotone, transparent);
		transition: background-color var(--dur-colour) var(--ease-colour);
		mix-blend-mode: multiply;
		-webkit-mask-image: none;
		mask-image: none;
	}

	/* A modern player chrome: quiet type, a round accent play key and the
	   circular rounds the other themes use, all on the matte panel. */
	:global([data-theme='terminal']) .title {
		font-size: 1.25rem;
		font-weight: 600;
		letter-spacing: -0.01em;
		line-height: 1.25;
	}

	:global([data-theme='terminal']) .artist,
	:global([data-theme='terminal']) .album {
		font-size: 0.875rem;
	}

	:global([data-theme='terminal']) .artist a {
		color: var(--text-default);
		text-decoration-color: transparent;
	}

	:global([data-theme='terminal']) .artist a:hover {
		color: var(--accent-text);
		text-decoration-color: currentColor;
	}

	:global([data-theme='terminal']) .album a:hover {
		color: var(--accent-text);
		text-shadow: none;
	}

	:global([data-theme='terminal']) .round,
	:global([data-theme='terminal']) .round :global(button) {
		--fav-idle: var(--text-muted-raised);
		--fav-liked: var(--favourite-raised);
		border-color: var(--border-hairline);
		background: var(--bg-raised);
		color: var(--text-muted-raised);
		transition:
			background-color var(--transition),
			border-color var(--transition),
			color var(--transition);
	}

	:global([data-theme='terminal']) .round:hover,
	:global([data-theme='terminal']) .round :global(button:hover),
	:global([data-theme='terminal']) .round :global(button:focus-visible) {
		border-color: var(--text-faint-raised);
		background: var(--bg-hover);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .album {
		-webkit-line-clamp: 1;
		line-clamp: 1;
	}

	:global([data-theme='terminal']) .times > :first-child {
		color: var(--text-strong);
	}

	:global([data-theme='terminal']) .karaoke {
		border-color: var(--accent);
		color: var(--accent-text);
	}

	:global([data-theme='terminal']) .edge,
	:global([data-theme='terminal']) .step {
		width: 2.5rem;
		height: 2.5rem;
		padding: 0;
		border-radius: var(--r-md);
		color: var(--text-muted);
		transition:
			background-color var(--transition),
			color var(--transition),
			scale var(--dur-press) var(--ease-out);
	}

	:global([data-theme='terminal']) .edge:hover:not(:disabled),
	:global([data-theme='terminal']) .step:hover:not(:disabled) {
		background: var(--bg-hover);
		color: var(--text-strong-raised);
		filter: none;
	}

	:global([data-theme='terminal']) .edge.on,
	:global([data-theme='terminal']) .edge.on:hover {
		background: var(--accent-selected);
		color: var(--accent-text-raised);
		box-shadow: inset 0 0 0 1px var(--border-hairline);
	}

	:global([data-theme='terminal']) .play {
		width: 2.75rem;
		height: 2.75rem;
		padding: 0;
		border-radius: 50%;
		background: var(--accent);
		color: var(--accent-contrast);
		box-shadow: var(--shadow-mid);
	}

	:global([data-theme='terminal']) .play:hover {
		background: var(--accent-strong);
		color: var(--accent-contrast);
		filter: none;
	}

	:global([data-theme='terminal']) .play:active:not(:disabled) {
		background: var(--accent-strong);
	}

	:global([data-theme='terminal']) .play :global(svg) {
		width: 1.35rem;
		height: 1.35rem;
	}

	:global([data-theme='terminal']) .queue-list > li.dragged {
		box-shadow: 0 0 0 1px var(--accent), var(--shadow-mid);
	}

	/* The track that is playing, in the queue: the accent, where the other
	   themes light it. */
	:global([data-theme='terminal']) .row.current {
		border-radius: var(--r-sm);
		background: var(--accent-selected);
		box-shadow: inset 2px 0 0 var(--accent);
	}

	:global([data-theme='terminal']) .row.current .row-title {
		color: var(--accent-text-raised);
		font-weight: 600;
	}

	:global([data-theme='terminal']) .row.current .row-sub {
		color: var(--text-muted-raised);
	}

	:global([data-theme='terminal']) .row.current .row-remove {
		color: var(--text-faint-raised);
	}

	/* SwipeRow writes its own row surface inline. Keep the current queue row
	   selected while that surface is open or being dragged on a phone. */
	:global([data-theme='terminal']) :global(.hh-swipe):has(.row.current) {
		--sr-row: var(--accent-selected) !important;
		--sr-text: var(--text-default-raised) !important;
	}

	/* Chips are quiet selected controls, not solid accent buttons. */
	:global([data-theme='terminal']) .chip {
		background: var(--bg-sunken);
		color: var(--text-muted-raised);
	}

	:global([data-theme='terminal']) .chip:hover {
		background: var(--bg-hover);
		color: var(--text-strong-raised);
		text-shadow: none;
	}

	:global([data-theme='terminal']) .chip.active,
	:global([data-theme='terminal']) .chip.active:hover {
		background: var(--accent-selected);
		border-color: var(--accent);
		color: var(--accent-text-raised);
	}

	/* An enabled tool keeps its selected surface after the pointer leaves.
	   Hover is neutral and therefore cannot be mistaken for selection. */
	:global([data-theme='terminal']) .tool {
		color: var(--text-faint);
		filter: none;
		transition:
			background-color var(--transition),
			color var(--transition),
			scale var(--dur-press) var(--ease-out);
	}

	:global([data-theme='terminal']) .tool:hover:not(.on) {
		background: var(--bg-hover);
		color: var(--text-strong-raised);
		filter: none;
	}

	:global([data-theme='terminal']) .tool.on,
	:global([data-theme='terminal']) .tool.on:hover {
		background: var(--accent-selected);
		color: var(--accent-text-raised);
		box-shadow: inset 0 0 0 1px var(--border-hairline);
		filter: none;
	}

	:global([data-theme='terminal']) .tool:active:not(:disabled) {
		background: var(--bg-active);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .tool.on:active:not(:disabled) {
		background: var(--accent-selected);
		color: var(--accent-text-raised);
	}

	:global([data-theme='terminal']) .live {
		border-color: var(--border-hairline);
		background: var(--bg-raised);
		color: var(--text-default-raised);
	}

	:global([data-theme='terminal']) .live:hover {
		background: var(--bg-hover);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .live .dot {
		background: var(--live-raised);
	}

	:global([data-theme='terminal']) .row-remove:hover,
	:global([data-theme='terminal']) .queue-clear:hover {
		color: var(--danger-raised);
		filter: none;
		text-shadow: none;
	}

	/* ── Phosphor ────────────────────────────────────────────────────────── */

	/*
	 * The title block is the display: smoked glass, the dot-matrix face lit in
	 * the accent, the artist in the indicator colour, and the control grid drawn
	 * over all of it (`::after`), as it sits in front of the phosphor.
	 */
	:global([data-theme='phosphor']) .text {
		position: relative;
		flex: 1;
		padding: 0.625rem 0.75rem 0.7rem;
		border-radius: var(--r-sm);
		background: var(--vfd-glass);
		box-shadow: var(--vfd-bezel);
		overflow: hidden;
	}

	:global([data-theme='phosphor']) .text::after {
		content: '';
		position: absolute;
		inset: 0;
		background: var(--vfd-mesh);
		pointer-events: none;
	}

	:global([data-theme='phosphor']) .title,
	:global([data-theme='phosphor']) .artist,
	:global([data-theme='phosphor']) .album {
		font-family: var(--font-readout);
		font-weight: 400;
		letter-spacing: 0.04em;
		text-transform: uppercase;
	}

	:global([data-theme='phosphor']) .title {
		font-size: 1.25rem;
		line-height: 1.3;
		color: var(--accent);
		text-shadow: var(--glow-text);
	}

	:global([data-theme='phosphor']) .artist,
	:global([data-theme='phosphor']) .artist a {
		font-size: 0.875rem;
		color: var(--led);
		text-shadow: var(--glow-led);
	}

	:global([data-theme='phosphor']) .album {
		font-size: 0.8125rem;
		color: color-mix(in srgb, var(--accent) 70%, transparent);
		-webkit-line-clamp: 1;
		line-clamp: 1;
	}

	/* The two actions beside the display, as rubber keys stacked to its height. */
	:global([data-theme='phosphor']) .rounds {
		flex-direction: column;
		padding: 0.1875rem;
	}

	:global([data-theme='phosphor']) .round,
	:global([data-theme='phosphor']) .round :global(button) {
		width: 2.5rem;
		height: 2.5rem;
		border: 0;
		border-radius: var(--r-md);
		background: var(--key-face);
		box-shadow: var(--key-edge);
		color: var(--text-strong);
	}

	:global([data-theme='phosphor']) .round:has(:global(button)) {
		background: none;
		box-shadow: none;
	}

	/* The elapsed time is the display's readout; the time left stays unlit. */
	:global([data-theme='phosphor']) .times {
		font-size: 0.875rem;
	}

	:global([data-theme='phosphor']) .times > :first-child {
		color: var(--accent);
		text-shadow: var(--glow-text);
	}

	/*
	 * The transport as five rubber keys, the middle one widest, with a lamp
	 * under its glyph that is lit while the track plays. A press sinks a key
	 * into its well; nothing scales.
	 */
	:global([data-theme='phosphor']) .transport {
		display: grid;
		grid-template-columns: 1fr 1.2fr 1.6fr 1.2fr 1fr;
		gap: 0.625rem;
		padding: 0.25rem 0.1875rem;
	}

	:global([data-theme='phosphor']) .edge,
	:global([data-theme='phosphor']) .step,
	:global([data-theme='phosphor']) .play {
		height: 3rem;
		padding: 0;
		border-radius: var(--r-md);
		background: var(--key-face);
		box-shadow: var(--key-edge);
		scale: none;
	}

	:global([data-theme='phosphor']) .edge:active:not(:disabled),
	:global([data-theme='phosphor']) .step:active:not(:disabled),
	:global([data-theme='phosphor']) .play:active:not(:disabled) {
		scale: none;
		background: var(--key-face-down);
		box-shadow: var(--key-edge-down);
	}

	:global([data-theme='phosphor']) .step :global(svg),
	:global([data-theme='phosphor']) .play :global(svg) {
		width: 1.375rem;
		height: 1.375rem;
	}

	:global([data-theme='phosphor']) .play {
		padding-bottom: 0.5rem;
	}

	:global([data-theme='phosphor']) .play::after {
		content: '';
		position: absolute;
		left: 50%;
		bottom: 0.5rem;
		width: 1.375rem;
		height: 3px;
		margin-left: -0.6875rem;
		border-radius: 2px;
		background: color-mix(in srgb, var(--led) 16%, #16120e);
	}

	/* The pause glyph is the one shown while the track plays. */
	:global([data-theme='phosphor']) .play:has(.glyph.on:last-child)::after {
		background: var(--led);
		box-shadow:
			0 0 2px var(--led),
			0 0 8px color-mix(in srgb, var(--led) 70%, transparent);
	}

	:global([data-theme='phosphor']) .edge.on {
		filter: var(--glow-icon);
	}

	:global([data-theme='phosphor']) .count {
		border-radius: var(--r-pill);
		font-family: var(--font-readout);
		font-size: 0.6875rem;
	}
</style>
