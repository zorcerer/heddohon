<script lang="ts">
	/**
	 * A recap told as a story, after navidrome-wrapped (github.com/Quinta0):
	 * full-screen slides, one fact each, tapped or keyed through, and moving on
	 * by themselves. Under each a song of the period plays from its middle,
	 * through an audio element of the page's own, so the queue is left as it
	 * was; what was playing is paused, and goes on when the story closes.
	 *
	 * The layout draws it without the rail and the player (`isScreenPage`) and
	 * leaves the keys to it. The entrances are Svelte Bits' (AnimatedContent,
	 * CountUp); nothing else here moves.
	 */
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import Cover from '#lib/components/Cover.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import AnimatedContent from '#lib/components/bits/AnimatedContent.svelte';
	import CountUp from '#lib/components/bits/CountUp.svelte';
	import { player } from '#lib/client/player.svelte.ts';
	import type { StorySong } from '#lib/story-facts.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const HOUR_MS = 60 * 60 * 1000;
	const DAY_MS = 24 * HOUR_MS;
	/** How long a slide stays before the next. */
	const SLIDE_MS = 8000;
	/** Where in a song its slide starts it: past the intro, before the end. */
	const INTO_SONG = 0.35;
	/** Quarter-days, in the order `Math.floor(hour / 6)` numbers them. */
	const PARTS = ['Night', 'Morning', 'Afternoon', 'Evening'];

	const stats = $derived(data.stats);
	const back = $derived(`/stats/recap${data.query}`);

	const monthName = (month: number) => new Date(Date.UTC(2024, month - 1, 1)).toLocaleDateString(undefined, { month: 'long', timeZone: 'UTC' });
	const title = $derived(
		data.kind === 'days'
			? new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).formatRange(data.from, data.to - DAY_MS)
			: data.month === null
				? String(data.year)
				: `${monthName(data.month)} ${data.year}`
	);
	const plural = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
	const dayText = (day: number, utc = false) =>
		new Date(day).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', ...(utc ? { timeZone: 'UTC' } : {}) });
	const hourText = (hour: number) => new Date(2024, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric' });
	const weekdayName = (day: number) => new Date(2024, 0, 7 + day).toLocaleDateString(undefined, { weekday: 'long' });
	const lengthText = (seconds: number) => {
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.round((seconds % 3600) / 60);
		return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
	};

	/*
	 * When, in this browser's time zone, as on the recap page: the busiest hour,
	 * day and weekday, the part of the day, and the longest run of days with
	 * music. Worked out once the page has mounted.
	 */
	let local = $state(false);
	const when = $derived.by(() => {
		if (!local) return null;
		const hourOfDay = Array<number>(24).fill(0);
		const dayOfWeek = Array<number>(7).fill(0);
		const parts = Array<number>(4).fill(0);
		const days = new Map<number, number>();
		for (const [hour, plays, seconds] of stats.hours) {
			const at = new Date(hour * HOUR_MS);
			const clock = at.getHours();
			hourOfDay[clock] += plays;
			dayOfWeek[at.getDay()] += plays;
			parts[Math.floor(clock / 6)] += plays;
			const day = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
			days.set(day, (days.get(day) ?? 0) + (seconds || plays * 180));
		}
		let busiestDay: number | null = null;
		for (const [day, seconds] of days) if (busiestDay === null || seconds > (days.get(busiestDay) ?? 0)) busiestDay = day;
		// The run: days one after another by the calendar, which a clock change does not break.
		const sorted = [...days.keys()].sort((a, b) => a - b);
		let streak = { length: 0, from: 0 };
		let run = { length: 0, from: 0 };
		for (let i = 0; i < sorted.length; i++) {
			const next = new Date(sorted[i - 1] ?? 0);
			next.setDate(next.getDate() + 1);
			run = i > 0 && next.getTime() === sorted[i] ? { length: run.length + 1, from: run.from } : { length: 1, from: sorted[i] };
			if (run.length > streak.length) streak = run;
		}
		return {
			busiestDay,
			busiestDaySeconds: busiestDay === null ? 0 : (days.get(busiestDay) ?? 0),
			busiestHour: hourOfDay.reduce((best, value, i) => (value > hourOfDay[best] ? i : best), 0),
			busiestWeekday: dayOfWeek.reduce((best, value, i) => (value > dayOfWeek[best] ? i : best), 0),
			busiestPart: parts.reduce((best, value, i) => (value > parts[best] ? i : best), 0),
			parts,
			daysListened: days.size,
			streak
		};
	});

	const asSong = (song: StorySong | null | undefined): StorySong | null =>
		song ? { id: song.id, title: song.title, artist: song.artist, albumId: song.albumId, coverArt: song.coverArt } : null;
	const songOfArtist = (artist: { id: string | null; name: string } | undefined): StorySong | null =>
		artist ? (data.songs[artist.id ?? artist.name] ?? null) : null;
	const trackSong = (track: (typeof stats.topTracks)[number] | undefined): StorySong | null => asSong(track);

	type Slide = { kind: string; song: StorySong | null; cover: string | null };

	/** The slides there is something to say in, in order. */
	const slides = $derived.by((): Slide[] => {
		const topArtist = stats.topArtists[0];
		const topTrack = stats.topTracks[0];
		const topAlbum = stats.topAlbums[0];
		const opening = songOfArtist(topArtist) ?? trackSong(topTrack);
		const list: Slide[] = [{ kind: 'open', song: opening, cover: opening?.coverArt ?? null }];
		list.push({ kind: 'hours', song: opening, cover: opening?.coverArt ?? null });
		if (topArtist) {
			list.push({ kind: 'artist', song: songOfArtist(topArtist), cover: topArtist.coverArt });
			if (stats.topArtists.length > 1) list.push({ kind: 'artists', song: songOfArtist(topArtist), cover: topArtist.coverArt });
		}
		if (topTrack) {
			list.push({ kind: 'track', song: trackSong(topTrack), cover: topTrack.coverArt });
			if (stats.topTracks.length > 1) list.push({ kind: 'tracks', song: trackSong(topTrack), cover: topTrack.coverArt });
		}
		if (topAlbum) list.push({ kind: 'albums', song: trackSong(stats.topTracks.find((track) => track.albumId === topAlbum.id)), cover: topAlbum.coverArt });
		if (data.album) {
			list.push({
				kind: 'album',
				song: trackSong(stats.topTracks.find((track) => track.albumId === data.album?.id)),
				cover: data.album.coverArt
			});
		}
		if (stats.newArtists.length > 0) list.push({ kind: 'new', song: songOfArtist(stats.newArtists[0]), cover: stats.newArtists[0].coverArt });
		if (data.comebacks.length > 0) list.push({ kind: 'back', song: data.songs[data.comebacks[0].key] ?? null, cover: data.comebacks[0].coverArt });
		if (data.session) {
			const song = data.session.artistKey ? (data.songs[data.session.artistKey] ?? null) : null;
			list.push({ kind: 'session', song, cover: song?.coverArt ?? null });
		}
		if (data.loop) list.push({ kind: 'loop', song: asSong(data.loop), cover: data.loop.coverArt });
		if (data.repeat) list.push({ kind: 'repeat', song: data.repeat, cover: data.repeat.coverArt });
		if (data.opening && data.closing && stats.plays > 1) {
			list.push({ kind: 'bookends', song: asSong(data.opening), cover: data.opening.coverArt ?? data.closing.coverArt });
		}
		list.push({ kind: 'when', song: null, cover: null });
		list.push({ kind: 'end', song: null, cover: opening?.coverArt ?? null });
		// A slide with no song of its own keeps the one before it.
		let carried: StorySong | null = null;
		for (const slide of list) {
			slide.song ??= carried;
			carried = slide.song;
			slide.cover ??= list[list.indexOf(slide) - 1]?.cover ?? null;
		}
		return list;
	});

	let index = $state(0);
	let held = $state(false);
	const slide = $derived(slides[Math.min(index, slides.length - 1)]);

	function go(to: number) {
		if (to < 0) return;
		if (to >= slides.length) return void close();
		index = to;
	}

	// On to the next slide by itself, unless held or at the end.
	$effect(() => {
		void index;
		if (held || index >= slides.length - 1) return;
		const timer = setTimeout(() => go(index + 1), SLIDE_MS);
		return () => clearTimeout(timer);
	});

	/* ── Sound ───────────────────────────────────────────────────────── */

	let audio = $state<HTMLAudioElement | null>(null);
	let sound = $state(true);
	let resume = false;
	let playing: string | null = null;

	$effect(() => {
		const song = slide?.song ?? null;
		const element = audio;
		if (!element) return;
		if (!sound || !song) {
			element.pause();
			return;
		}
		if (playing === song.id) {
			void element.play().catch(() => (sound = false));
			return;
		}
		playing = song.id;
		element.src = `/api/stream/${encodeURIComponent(song.id)}`;
		element.addEventListener(
			'loadedmetadata',
			() => {
				if (Number.isFinite(element.duration)) element.currentTime = element.duration * INTO_SONG;
			},
			{ once: true }
		);
		// A browser that will not play without a press: the sound goes off, and the button turns it on.
		void element.play().catch(() => (sound = false));
	});

	function close() {
		void goto(back);
	}

	onMount(() => {
		local = true;
		resume = player.running;
		if (resume) player.pause();
		return () => {
			audio?.pause();
			if (resume) void player.toggle();
		};
	});

	function onKeydown(event: KeyboardEvent) {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		const actions: Record<string, () => void> = {
			ArrowRight: () => go(index + 1),
			ArrowLeft: () => go(index - 1),
			' ': () => (held = !held),
			Escape: close
		};
		const action = actions[event.key];
		if (!action) return;
		event.preventDefault();
		action();
	}

	/** A press on the left third goes back, anywhere else on; buttons and links keep theirs. */
	function onPress(event: MouseEvent) {
		if ((event.target as HTMLElement).closest('button, a')) return;
		const third = window.innerWidth / 3;
		go(event.clientX < third ? index - 1 : index + 1);
	}

	const hours = $derived(stats.seconds / 3600);
	function change(now: number, then: number | undefined): string | null {
		if (!stats.before || then === undefined || then <= 0) return null;
		const percent = Math.round(((now - then) / then) * 100);
		return percent === 0 ? null : `${percent > 0 ? '+' : '−'}${Math.abs(percent).toLocaleString()}% on the period before`;
	}
</script>

<svelte:head>
	<title>{title} story · Heddohon</title>
</svelte:head>

<svelte:window onkeydown={onKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="story" onclick={onPress}>
	<audio bind:this={audio} preload="none"></audio>

	{#if slide?.cover}
		<div class="haze" aria-hidden="true"><Cover coverArt={slide.cover} size={300} fill radius="0" /></div>
	{/if}

	<header class="bar">
		<ol class="steps" aria-label="Slides">
			{#each slides as _, i (i)}
				<li class:done={i < index} class:now={i === index} aria-current={i === index ? 'step' : undefined}></li>
			{/each}
		</ol>
		<div class="controls">
			<button class="round" type="button" onclick={() => (held = !held)} aria-label={held ? 'Go on' : 'Hold'} title={held ? 'Go on' : 'Hold'}>
				<Icon name={held ? 'play' : 'pause'} size={18} />
			</button>
			<button class="round" type="button" onclick={() => (sound = !sound)} aria-pressed={sound} aria-label="Sound" title="Sound">
				<Icon name={sound ? 'volume' : 'mute'} size={18} />
			</button>
			<a class="round" href={back} aria-label="Close" title="Close"><Icon name="close" size={18} /></a>
		</div>
	</header>

	{#key index}
		<main class="slide" aria-live="polite">
			{#if slide.kind === 'open'}
				<AnimatedContent distance={30} duration={0.7} threshold={0}>
					<p class="eyebrow">Your listening</p>
					<h1>{title}</h1>
				</AnimatedContent>
			{:else if slide.kind === 'hours'}
				<AnimatedContent distance={30} duration={0.7} threshold={0}>
					<p class="eyebrow">You listened for</p>
					<p class="huge"><CountUp to={Math.round(hours * 10) / 10 >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10} separator="," duration={1.4} /> <span class="unit">{hours === 1 ? 'hour' : 'hours'}</span></p>
					<p class="line">{plural(stats.plays, 'play')} · {plural(stats.tracks, 'track')} · {plural(stats.artists, 'artist')}</p>
					{#if change(stats.seconds, stats.before?.seconds)}<p class="line quiet">{change(stats.seconds, stats.before?.seconds)}</p>{/if}
				</AnimatedContent>
			{:else if slide.kind === 'artist'}
				{@const artist = stats.topArtists[0]}
				<AnimatedContent distance={40} duration={0.8} threshold={0} scale={0.94}>
					<p class="eyebrow">Your top artist</p>
					<div class="hero-art"><Cover coverArt={artist.coverArt} size={480} hidpi alt="" radius="var(--r-lg)" /></div>
					<h1>{artist.name}</h1>
					<p class="line">{plural(artist.plays, 'play')}</p>
				</AnimatedContent>
			{:else if slide.kind === 'artists'}
				{@render ranked('Your top artists', stats.topArtists.slice(0, 5).map((a) => ({ key: a.id ?? a.name, name: a.name, sub: plural(a.plays, 'play'), cover: a.coverArt })))}
			{:else if slide.kind === 'track'}
				{@const track = stats.topTracks[0]}
				<AnimatedContent distance={40} duration={0.8} threshold={0} scale={0.94}>
					<p class="eyebrow">Your top song</p>
					<div class="hero-art"><Cover coverArt={track.coverArt} size={480} hidpi alt="" radius="var(--r-lg)" /></div>
					<h1>{track.title}</h1>
					<p class="line">{track.artist ?? ''}{track.artist ? ' · ' : ''}{plural(track.plays, 'play')}</p>
				</AnimatedContent>
			{:else if slide.kind === 'tracks'}
				{@render ranked('Your top songs', stats.topTracks.slice(0, 5).map((t) => ({ key: t.id, name: t.title, sub: `${t.artist ?? ''}${t.artist ? ' · ' : ''}${plural(t.plays, 'play')}`, cover: t.coverArt })))}
			{:else if slide.kind === 'albums'}
				{@render ranked('Your top albums', stats.topAlbums.slice(0, 5).map((a) => ({ key: a.id, name: a.name, sub: `${a.artist ?? ''}${a.artist ? ' · ' : ''}${plural(a.plays, 'play')}`, cover: a.coverArt })))}
			{:else if slide.kind === 'album' && data.album}
				<AnimatedContent distance={40} duration={0.8} threshold={0} scale={0.94}>
					<p class="eyebrow">Album deep dive</p>
					<div class="hero-art"><Cover coverArt={data.album.coverArt} size={480} hidpi alt="" radius="var(--r-lg)" /></div>
					<h1>{data.album.name}</h1>
					<p class="line">{data.album.artist ? `${data.album.artist} · ` : ''}{plural(data.album.tracks, 'song')}</p>
				</AnimatedContent>
			{:else if slide.kind === 'new'}
				{@render ranked('First heard', stats.newArtists.slice(0, 5).map((a) => ({ key: a.id ?? a.name, name: a.name, sub: plural(a.plays, 'play'), cover: a.coverArt })))}
			{:else if slide.kind === 'back'}
				{@render ranked('Back after a while', data.comebacks.map((a) => ({ key: a.key, name: a.name, sub: `${plural(a.away, 'day')} away`, cover: a.coverArt })))}
			{:else if slide.kind === 'session' && data.session}
				<AnimatedContent distance={30} duration={0.7} threshold={0}>
					<p class="eyebrow">Your longest stretch without a break</p>
					<p class="huge">{lengthText(data.session.seconds)}</p>
					<p class="line">{plural(data.session.plays, 'song')} on {dayText(data.session.from)}</p>
					{#if data.session.artist}<p class="line quiet">Mostly {data.session.artist}</p>{/if}
					{#if data.sessionCount > 1}
						<p class="line quiet">{plural(data.sessionCount, 'session')}, averaging {lengthText(data.sessionAverageSeconds)}</p>
					{/if}
				</AnimatedContent>
			{:else if slide.kind === 'loop' && data.loop}
				<AnimatedContent distance={40} duration={0.8} threshold={0} scale={0.94}>
					<p class="eyebrow">In a row</p>
					<div class="hero-art"><Cover coverArt={data.loop.coverArt} size={480} hidpi alt="" radius="var(--r-lg)" /></div>
					<h1>{data.loop.title}</h1>
					<p class="line">{plural(data.loop.plays, 'play')} back to back</p>
					<p class="line quiet">{dayText(data.loop.from)}{data.loop.artist ? ` · ${data.loop.artist}` : ''}</p>
				</AnimatedContent>
			{:else if slide.kind === 'repeat' && data.repeat}
				<AnimatedContent distance={40} duration={0.8} threshold={0} scale={0.94}>
					<p class="eyebrow">On repeat</p>
					<div class="hero-art"><Cover coverArt={data.repeat.coverArt} size={480} hidpi alt="" radius="var(--r-lg)" /></div>
					<h1>{data.repeat.title}</h1>
					<p class="line">{plural(data.repeat.plays, 'play')} on {dayText(data.repeat.day, true)}</p>
				</AnimatedContent>
			{:else if slide.kind === 'bookends' && data.opening && data.closing}
				<AnimatedContent distance={30} duration={0.7} threshold={0}>
					<p class="eyebrow">First and last</p>
					<ol class="bookends">
						<li>
							<Cover coverArt={data.opening.coverArt} size={160} alt="" radius="var(--r-sm)" />
							<span class="text">
								<span class="sub">First · {dayText(data.opening.playedAt)}</span>
								<span class="name hh-truncate">{data.opening.title}</span>
								{#if data.opening.artist}<span class="sub hh-truncate">{data.opening.artist}</span>{/if}
							</span>
						</li>
						<li>
							<Cover coverArt={data.closing.coverArt} size={160} alt="" radius="var(--r-sm)" />
							<span class="text">
								<span class="sub">Last · {dayText(data.closing.playedAt)}</span>
								<span class="name hh-truncate">{data.closing.title}</span>
								{#if data.closing.artist}<span class="sub hh-truncate">{data.closing.artist}</span>{/if}
							</span>
						</li>
					</ol>
				</AnimatedContent>
			{:else if slide.kind === 'when'}
				<AnimatedContent distance={30} duration={0.7} threshold={0}>
					{#if when}
						<p class="eyebrow">Your hour</p>
						<p class="huge">{hourText(when.busiestHour)}</p>
						{#if when.busiestDay !== null}<p class="line">Your busiest day was {dayText(when.busiestDay)}, {lengthText(when.busiestDaySeconds)}</p>{/if}
						<p class="line quiet">{weekdayName(when.busiestWeekday)} is your busiest weekday</p>
						<p class="line quiet">
							{PARTS[when.busiestPart]} holds {Math.round((when.parts[when.busiestPart] / Math.max(1, stats.plays)) * 100)}% of your plays
						</p>
						{#if when.streak.length > 1}<p class="line quiet">{when.streak.length} days in a row with music, from {dayText(when.streak.from)}</p>{/if}
					{/if}
				</AnimatedContent>
			{:else}
				<AnimatedContent distance={30} duration={0.7} threshold={0}>
					<p class="eyebrow">{title}</p>
					<h1>{plural(Math.round(hours), 'hour')} of music</h1>
					{#if stats.topArtists[0]}<p class="line">Most of it {stats.topArtists[0].name}</p>{/if}
					<div class="end-actions">
						<a class="hh-button hh-button--primary" href="{back}#card"><Icon name="download" size={16} />The card</a>
						<button class="hh-button" type="button" onclick={() => go(0)}>From the start</button>
					</div>
				</AnimatedContent>
			{/if}
		</main>
	{/key}

	{#if slide?.song}
		<p class="playing" aria-label="Playing">
			<Icon name="volume" size={14} />
			<span class="hh-truncate">{slide.song.title}{slide.song.artist ? ` · ${slide.song.artist}` : ''}</span>
		</p>
	{/if}
</div>

{#snippet ranked(heading: string, rows: { key: string; name: string; sub: string; cover: string | null }[])}
	<p class="eyebrow">{heading}</p>
	<ol class="ranked">
		{#each rows as row, i (row.key)}
			<li>
				<AnimatedContent distance={40} direction="horizontal" duration={0.6} delay={0.08 * i} threshold={0}>
					<div class="row">
						<span class="rank">{i + 1}</span>
						<Cover coverArt={row.cover} size={96} alt="" radius="var(--r-sm)" />
						<span class="text">
							<span class="name hh-truncate">{row.name}</span>
							<span class="sub hh-truncate">{row.sub}</span>
						</span>
					</div>
				</AnimatedContent>
			</li>
		{/each}
	</ol>
{/snippet}

<style>
	.story {
		position: fixed;
		inset: 0;
		overflow: hidden;
		display: grid;
		grid-template-rows: auto 1fr auto;
		padding: calc(var(--space-4) + env(safe-area-inset-top, 0px)) calc(var(--space-5) + env(safe-area-inset-right, 0px))
			calc(var(--space-4) + env(safe-area-inset-bottom, 0px)) calc(var(--space-5) + env(safe-area-inset-left, 0px));
		background: var(--bg-base);
		color: var(--text-strong);
		user-select: none;
		cursor: pointer;
	}

	/* The slide's cover, blown up past recognition, behind it. */
	.haze {
		position: absolute;
		inset: -20%;
		opacity: 0.4;
		filter: blur(80px) saturate(140%);
		pointer-events: none;
	}

	.haze :global(*) {
		width: 100%;
		height: 100%;
	}

	.bar,
	.slide,
	.playing {
		position: relative;
	}

	.bar {
		display: grid;
		gap: var(--space-3);
	}

	.steps {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		gap: 4px;
	}

	.steps li {
		flex: 1;
		height: 3px;
		border-radius: 2px;
		background: color-mix(in srgb, var(--text-strong) 22%, transparent);
	}

	.steps li.done,
	.steps li.now {
		background: var(--text-strong);
	}

	.controls {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-2);
	}

	.round {
		width: 2.5rem;
		height: 2.5rem;
		border-radius: 50%;
		display: grid;
		place-items: center;
		color: var(--text-strong);
		background: color-mix(in srgb, var(--text-strong) 12%, transparent);
	}

	.slide {
		align-self: center;
		justify-self: center;
		width: min(100%, 40rem);
		text-align: center;
	}

	.eyebrow {
		margin: 0 0 var(--space-3);
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--text-muted);
	}

	h1 {
		margin: var(--space-3) 0 var(--space-2);
		font-family: var(--font-display);
		font-size: clamp(2.25rem, 1.5rem + 3.5vw, 4rem);
		font-weight: 800;
		line-height: 1.05;
		letter-spacing: -0.02em;
		overflow-wrap: anywhere;
	}

	.huge {
		margin: 0;
		font-family: var(--font-display);
		font-size: clamp(3.5rem, 2rem + 8vw, 7.5rem);
		font-weight: 800;
		line-height: 1;
		letter-spacing: -0.03em;
		font-variant-numeric: tabular-nums;
		color: var(--accent);
	}

	.unit {
		font-size: 0.35em;
		color: var(--text-strong);
	}

	.line {
		margin: var(--space-3) 0 0;
		font-size: 1.125rem;
	}

	.quiet {
		color: var(--text-muted);
	}

	.hero-art {
		width: min(70vw, 20rem);
		margin: 0 auto;
		aspect-ratio: 1;
		box-shadow: 0 30px 60px -24px rgb(0 0 0 / 0.7);
		border-radius: var(--r-lg);
	}

	.ranked {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: var(--space-3);
		text-align: left;
	}

	.row {
		display: grid;
		grid-template-columns: 2rem 3.5rem minmax(0, 1fr);
		align-items: center;
		gap: var(--space-3);
	}

	.row :global(.cover),
	.row > :global(:nth-child(2)) {
		width: 3.5rem;
		height: 3.5rem;
	}

	.rank {
		font-family: var(--font-display);
		font-size: 1.5rem;
		font-weight: 800;
		color: var(--accent);
		text-align: right;
	}

	.text {
		display: grid;
		min-width: 0;
	}

	.name {
		font-size: 1.125rem;
		font-weight: 700;
	}

	.sub {
		font-size: 0.875rem;
		color: var(--text-muted);
	}

	.bookends {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: var(--space-5);
		text-align: left;
	}

	.bookends li {
		display: grid;
		grid-template-columns: 4.5rem minmax(0, 1fr);
		align-items: center;
		gap: var(--space-4);
	}

	.bookends li > :global(.cover),
	.bookends li > :global(:nth-child(1)) {
		width: 4.5rem;
		height: 4.5rem;
	}

	.end-actions {
		display: flex;
		justify-content: center;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin-top: var(--space-5);
	}

	.playing {
		justify-self: center;
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		max-width: 100%;
		margin: 0;
		font-size: 0.8125rem;
		color: var(--text-muted);
	}

	@media (prefers-reduced-transparency: reduce) {
		.haze {
			display: none;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	:global([data-theme='terminal']) .story {
		background: var(--bg-base);
	}

	:global([data-theme='terminal']) .haze {
		display: none;
	}

	:global([data-theme='terminal']) .huge,
	:global([data-theme='terminal']) .rank {
		color: var(--accent-text);
	}

	:global([data-theme='terminal']) .round {
		background: var(--bg-raised);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .round:hover {
		background: var(--bg-hover);
		color: var(--text-strong-raised);
	}
</style>
