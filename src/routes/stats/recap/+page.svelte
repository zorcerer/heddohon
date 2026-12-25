<script lang="ts">
	/**
	 * A year or a month of listening at a glance, and a card of it to save or
	 * share as a picture. Made from the history this server keeps; the card is
	 * drawn in the browser and nothing of it is sent anywhere.
	 */
	import { onMount } from 'svelte';
	import { browser } from '$app/env';
	import { coverUrl } from '#lib/client/format.ts';
	import Cover from '#lib/components/Cover.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import ListeningTabs from '#lib/components/ListeningTabs.svelte';
	import CountUp from '#lib/components/bits/CountUp.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const stats = $derived(data.stats);
	const story = $derived(data.story);
	const HOUR_MS = 60 * 60 * 1000;
	/** Quarter-days, in the order `Math.floor(hour / 6)` numbers them. */
	const PARTS = ['Night', 'Morning', 'Afternoon', 'Evening'];

	const monthName = (month: number, style: 'long' | 'short' = 'long') =>
		new Date(Date.UTC(2024, month - 1, 1)).toLocaleDateString(undefined, { month: style, timeZone: 'UTC' });
	const DAY_MS = 24 * HOUR_MS;
	/** The span of days asked for, both ends included, as the browser's language writes one. */
	const span = (from: number, to: number) =>
		new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).formatRange(from, to - DAY_MS);
	const days = $derived(Math.round((data.to - data.from) / DAY_MS));
	const title = $derived(
		data.kind === 'days' ? span(data.from, data.to) : data.month === null ? String(data.year) : `${monthName(data.month)} ${data.year}`
	);
	const than = $derived(
		data.kind === 'days'
			? `the ${days === 1 ? 'day' : `${days.toLocaleString()} days`} before`
			: data.month === null
				? `${data.year - 1}`
				: monthName(data.month === 1 ? 12 : data.month - 1)
	);
	/** What the period is called in a label: a year, a month, or these days. */
	const unit = $derived(data.kind === 'days' ? (days === 1 ? 'day' : `${days.toLocaleString()} days`) : data.month === null ? 'year' : 'month');

	/** A day of the custom span as the date fields take it. */
	const field = (at: number) => new Date(at).toISOString().slice(0, 10);
	let customFrom = $state('');
	let customTo = $state('');
	$effect.pre(() => {
		customFrom = field(data.from);
		customTo = field(Math.min(data.to, data.now) - (data.to > data.now ? 0 : DAY_MS));
	});

	/** The year or month before and after, as links; none past the current one. */
	const step = $derived.by(() => {
		const at = (year: number, month: number | null) => (month === null ? `?year=${year}` : `?year=${year}&month=${month}`);
		const nowYear = new Date(data.now).getUTCFullYear();
		const nowMonth = new Date(data.now).getUTCMonth() + 1;
		if (data.kind === 'days') {
			const length = data.to - data.from;
			const starting = (from: number) => `?from=${field(from)}&to=${field(from + length - DAY_MS)}`;
			return { back: starting(data.from - length), on: data.to <= data.now ? starting(data.to) : null };
		}
		if (data.month === null) {
			return { back: at(data.year - 1, null), on: data.year < nowYear ? at(data.year + 1, null) : null };
		}
		const back = data.month === 1 ? at(data.year - 1, 12) : at(data.year, data.month - 1);
		const later = data.year < nowYear || (data.year === nowYear && data.month < nowMonth);
		const on = later ? (data.month === 12 ? at(data.year + 1, 1) : at(data.year, data.month + 1)) : null;
		return { back, on };
	});

	const hours = $derived(stats.seconds / 3600);
	const hoursText = $derived(hours < 10 ? hours.toFixed(1) : Math.round(hours).toLocaleString());
	const topArtist = $derived(stats.topArtists[0]);
	const artistShare = $derived(topArtist && stats.plays > 0 ? Math.round((topArtist.plays / stats.plays) * 100) : null);
	const lengthText = (seconds: number) => {
		const total = Math.floor(seconds / 3600);
		const minutes = Math.round((seconds % 3600) / 60);
		return total > 0 ? `${total} h ${minutes} min` : `${minutes} min`;
	};

	function change(now: number, then: number | undefined): string | null {
		if (!stats.before || then === undefined || then <= 0) return null;
		const percent = Math.round(((now - then) / then) * 100);
		if (percent === 0) return `the same as ${than}`;
		return `${percent > 0 ? '+' : '−'}${Math.abs(percent).toLocaleString()}% on ${than}`;
	}

	/*
	 * The busiest day and hour are in this browser's time zone, as on the stats
	 * page, so they are worked out after the page has mounted and the server's
	 * render leaves them out.
	 */
	let local = $state(false);
	onMount(() => (local = true));

	const when = $derived.by(() => {
		const hourOfDay = Array<number>(24).fill(0);
		const months = Array<number>(12).fill(0);
		const dayOfWeek = Array<number>(7).fill(0);
		const parts = Array<number>(4).fill(0);
		const days = new Map<number, number>();
		if (!local) return null;
		for (const [hour, plays, seconds] of stats.hours) {
			const at = new Date(hour * HOUR_MS);
			const clock = at.getHours();
			hourOfDay[clock] += plays;
			months[at.getMonth()] += plays;
			dayOfWeek[at.getDay()] += plays;
			parts[Math.floor(clock / 6)] += plays;
			const day = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
			days.set(day, (days.get(day) ?? 0) + (seconds || plays * 180));
		}
		let busiestDay: number | null = null;
		for (const [day, seconds] of days) if (busiestDay === null || seconds > (days.get(busiestDay) ?? 0)) busiestDay = day;
		const busiestHour = hourOfDay.reduce((best, value, i) => (value > hourOfDay[best] ? i : best), 0);
		const busiestWeekday = dayOfWeek.reduce((best, value, i) => (value > dayOfWeek[best] ? i : best), 0);
		const busiestPart = parts.reduce((best, value, i) => (value > parts[best] ? i : best), 0);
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
			busiestHour,
			busiestWeekday,
			busiestPart,
			dayOfWeek,
			daysListened: days.size,
			months,
			parts,
			streak
		};
	});

	const maxMonth = $derived(when ? Math.max(1, ...when.months) : 1);
	const maxWeekday = $derived(when ? Math.max(1, ...when.dayOfWeek) : 1);
	const dayText = (day: number) => new Date(day).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
	const utcDayText = (day: number) => new Date(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
	const hourText = (hour: number) => new Date(2024, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric' });
	const weekdayName = (day: number, style: 'long' | 'short' = 'long') =>
		new Date(2024, 0, 7 + day).toLocaleDateString(undefined, { weekday: style });
	const plural = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

	/* ── The card ─────────────────────────────────────────────────────── */

	let canvas = $state<HTMLCanvasElement | null>(null);
	let sharing = $state<string | null>(null);
	const canShare = $derived(browser && typeof navigator.canShare === 'function');

	/**
	 * A token of the page as the canvas reads it, a colour or a font: the
	 * browser resolves it on an element, since a token can name another.
	 */
	function token(name: string, property: 'color' | 'fontFamily' = 'color'): string {
		const probe = document.createElement('span');
		probe.style[property] = `var(${name})`;
		document.body.append(probe);
		const value = getComputedStyle(probe)[property];
		probe.remove();
		return value;
	}

	/** The text cut to `width` with an ellipsis. */
	function fit(context: CanvasRenderingContext2D, text: string, width: number): string {
		if (context.measureText(text).width <= width) return text;
		let cut = text;
		while (cut.length > 1 && context.measureText(`${cut}…`).width > width) cut = cut.slice(0, -1);
		return `${cut.trimEnd()}…`;
	}

	/** Covers for the card, loaded at the size they are drawn and kept for a redraw. */
	const coverImages = new Map<string, Promise<HTMLImageElement | null>>();
	function coverImage(coverArt: string | null | undefined, size: number): Promise<HTMLImageElement | null> {
		if (!coverArt) return Promise.resolve(null);
		const url = coverUrl(coverArt, size);
		const held = coverImages.get(url);
		if (held) return held;
		const loading = new Promise<HTMLImageElement | null>((resolve) => {
			const image = new Image();
			image.decoding = 'async';
			image.onload = () => resolve(image);
			image.onerror = () => resolve(null);
			image.src = url;
		});
		coverImages.set(url, loading);
		return loading;
	}

	function roundedPath(context: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
		const radius = Math.min(r, w / 2, h / 2);
		context.beginPath();
		context.moveTo(x + radius, y);
		context.arcTo(x + w, y, x + w, y + h, radius);
		context.arcTo(x + w, y + h, x, y + h, radius);
		context.arcTo(x, y + h, x, y, radius);
		context.arcTo(x, y, x + w, y, radius);
		context.closePath();
	}

	/**
	 * Draws the card at 1080 by 1350, the shape the photo apps take whole: the
	 * period, the hours, the plays and the days, the top track's cover and the
	 * top album's beside it, the four artists and tracks played most with their
	 * covers, the busiest day and streak, and the longest session. In the page's
	 * own colours and faces, so it is in the account's theme.
	 */
	async function draw(): Promise<HTMLCanvasElement | null> {
		if (!canvas || !when) return null;
		const topTrack = stats.topTracks[0];
		const topAlbum = stats.topAlbums[0];
		const artists = stats.topArtists.slice(0, 4);
		const tracks = stats.topTracks.slice(0, 4);
		const heroArt = topTrack?.coverArt ?? topAlbum?.coverArt ?? null;
		const sideArt = topAlbum?.coverArt && topAlbum.coverArt !== heroArt ? topAlbum.coverArt : null;
		const [heroCover, sideCover, artistCovers, trackCovers] = await Promise.all([
			coverImage(heroArt, 512),
			coverImage(sideArt, 256),
			Promise.all(artists.map((artist) => coverImage(artist.coverArt, 256))),
			Promise.all(tracks.map((track) => coverImage(track.coverArt, 128)))
		]);

		const [W, H, M] = [1080, 1350, 72];
		canvas.width = W;
		canvas.height = H;
		const context = canvas.getContext('2d');
		if (!context) return null;
		const display = token('--font-display', 'fontFamily') || 'sans-serif';
		const body = token('--font-body', 'fontFamily') || 'sans-serif';
		const [ground, strong, muted, accent, contrast] = [
			token('--bg-base'),
			token('--text-strong'),
			token('--text-muted'),
			token('--accent'),
			token('--accent-contrast')
		];

		const cover = (
			image: HTMLImageElement | null,
			label: string,
			x: number,
			y: number,
			size: number,
			radius: number,
			ring = false,
			border = false
		) => {
			context.save();
			context.shadowColor = 'rgba(0, 0, 0, 0.35)';
			context.shadowBlur = Math.max(14, size * 0.12);
			context.shadowOffsetY = Math.max(6, size * 0.05);
			context.fillStyle = ground;
			roundedPath(context, x, y, size, size, radius);
			context.fill();
			context.restore();

			context.save();
			roundedPath(context, x, y, size, size, radius);
			context.clip();
			if (image) {
				context.drawImage(image, x, y, size, size);
			} else {
				context.fillStyle = accent;
				context.globalAlpha = 0.18;
				context.fillRect(x, y, size, size);
				context.globalAlpha = 1;
				context.textAlign = 'center';
				context.textBaseline = 'middle';
				context.font = `700 ${Math.round(size * 0.4)}px ${display}`;
				context.fillText((label.trim()[0] ?? '?').toUpperCase(), x + size / 2, y + size / 2);
			}
			context.restore();

			if (border) {
				context.save();
				context.strokeStyle = ground;
				context.lineWidth = Math.max(4, size * 0.05);
				roundedPath(context, x, y, size, size, radius);
				context.stroke();
				context.restore();
			}
			if (ring) {
				context.save();
				context.strokeStyle = accent;
				context.lineWidth = Math.max(4, size * 0.035);
				roundedPath(context, x, y, size, size, radius);
				context.stroke();
				context.restore();
			}
		};

		const badge = (text: string, x: number, y: number, radius: number) => {
			context.save();
			context.fillStyle = accent;
			context.beginPath();
			context.arc(x, y, radius, 0, Math.PI * 2);
			context.fill();
			context.fillStyle = contrast;
			context.font = `700 ${Math.round(radius * 1.35)}px ${display}`;
			context.textAlign = 'center';
			context.textBaseline = 'middle';
			context.fillText(text, x, y + 1);
			context.restore();
		};

		context.fillStyle = ground;
		context.fillRect(0, 0, W, H);

		// A soft light in the accent behind the hero cover.
		context.save();
		context.fillStyle = accent;
		context.globalAlpha = 0.12;
		context.beginPath();
		context.arc(W - 167, 360, 300, 0, Math.PI * 2);
		context.fill();
		context.restore();

		context.fillStyle = accent;
		context.fillRect(0, 0, W, 14);

		context.textBaseline = 'alphabetic';
		context.textAlign = 'left';
		context.fillStyle = muted;
		context.font = `500 30px ${body}`;
		context.fillText(data.kind === 'days' ? 'My music' : data.month === null ? 'My year in music' : 'My month in music', M, 114);
		context.fillStyle = strong;
		context.font = `700 92px ${display}`;
		context.fillText(fit(context, title, W - 2 * M), M, 214);

		const heroSize = 276;
		const heroX = W - M - heroSize;
		const heroY = 252;
		const sideSize = 146;
		const sideX = heroX - 76;
		const sideY = heroY + heroSize - 58;

		context.fillStyle = accent;
		context.font = `700 132px ${display}`;
		context.fillText(hoursText, M, 372);
		const numberWidth = context.measureText(hoursText).width;
		context.fillStyle = muted;
		context.font = `500 36px ${body}`;
		context.fillText(hours === 1 ? 'hour' : 'hours', M + numberWidth + 22, 372);
		context.fillStyle = strong;
		context.font = `500 30px ${body}`;
		const summary = `${plural(stats.plays, 'play')} · ${plural(stats.artists, 'artist')} · ${plural(when.daysListened, 'day')}`;
		context.fillText(fit(context, summary, heroX - M - 24), M, 436);

		if (heroArt) {
			cover(heroCover, topTrack?.title ?? topAlbum?.name ?? '', heroX, heroY, heroSize, 30);
			badge('1', heroX + 32, heroY + 32, 20);
		}
		if (sideArt) cover(sideCover, topAlbum?.name ?? '', sideX, sideY, sideSize, 20, false, true);

		const artistSize = 118;
		const artistTop = 704;
		const colGap = 22;
		const colWidth = (W - 2 * M - colGap * 3) / 4;
		context.fillStyle = muted;
		context.font = `600 26px ${body}`;
		context.fillText('TOP ARTISTS', M, 672);
		artists.forEach((artist, i) => {
			const center = M + i * (colWidth + colGap) + colWidth / 2;
			const x = center - artistSize / 2;
			cover(artistCovers[i], artist.name, x, artistTop, artistSize, artistSize / 2, i === 0);
			badge(String(i + 1), x + 18, artistTop + 18, 15);
			context.fillStyle = strong;
			context.font = `600 24px ${body}`;
			context.textAlign = 'center';
			context.fillText(fit(context, artist.name, colWidth - 10), center, 854);
			context.fillStyle = muted;
			context.font = `500 20px ${body}`;
			context.fillText(plural(artist.plays, 'play'), center, 884);
		});
		context.textAlign = 'left';

		const thumb = 52;
		const tracksTop = 956;
		const rowStep = 64;
		context.fillStyle = muted;
		context.font = `600 26px ${body}`;
		context.fillText('TOP TRACKS', M, 932);
		tracks.forEach((track, i) => {
			const y = tracksTop + i * rowStep;
			context.fillStyle = accent;
			context.font = `700 30px ${display}`;
			context.fillText(String(i + 1), M, y + 36);
			cover(trackCovers[i], track.title, M + 38, y, thumb, 12);
			const textX = M + 38 + thumb + 20;
			context.fillStyle = strong;
			context.font = `600 27px ${body}`;
			context.fillText(fit(context, track.title, W - M - textX), textX, y + 22);
			if (track.artist) {
				context.fillStyle = muted;
				context.font = `500 21px ${body}`;
				context.fillText(fit(context, track.artist, W - M - textX), textX, y + 46);
			}
		});

		context.save();
		context.globalAlpha = 0.16;
		context.fillStyle = muted;
		context.fillRect(M, 1220, W - 2 * M, 1);
		context.restore();

		context.fillStyle = muted;
		context.font = `500 25px ${body}`;
		const foot = [
			when.busiestDay !== null ? `Busiest day: ${dayText(when.busiestDay)}` : null,
			when.streak.length > 1 ? `${when.streak.length} days in a row` : null
		]
			.filter(Boolean)
			.join(' · ');
		if (foot) context.fillText(fit(context, foot, W - 2 * M), M, 1252);
		context.font = `500 22px ${body}`;
		context.fillText('Heddohon', M, 1304);
		if (story.session) {
			const text = `Longest session: ${lengthText(story.session.seconds)}`;
			context.textAlign = 'right';
			context.fillText(fit(context, text, (W - 2 * M) / 2), W - M, 1304);
			context.textAlign = 'left';
		}
		return canvas;
	}

	const fileName = $derived(
		data.kind === 'days'
			? `heddohon-recap-${field(data.from)}-to-${field(data.to - DAY_MS)}.png`
			: `heddohon-recap-${data.year}${data.month === null ? '' : `-${String(data.month).padStart(2, '0')}`}.png`
	);

	async function picture(): Promise<Blob | null> {
		await document.fonts?.ready;
		const drawn = await draw();
		if (!drawn) return null;
		return new Promise((resolve) => drawn.toBlob(resolve, 'image/png'));
	}

	/** Saves the card, as the backup in Settings is downloaded. */
	async function save() {
		sharing = 'Drawing…';
		try {
			const blob = await picture();
			if (!blob) {
				sharing = 'The picture could not be drawn.';
				return;
			}
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = fileName;
			// Attached for the click, as the backup is, since a detached link's
			// download is dropped by some mobile browsers. The URL is held until
			// the browser has taken the file up; 1 second lost it on a slow phone.
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
			sharing = null;
		} catch {
			sharing = 'The picture could not be drawn.';
		}
	}

	/** Hands the card to the system's share sheet, where it takes files. */
	async function share() {
		sharing = 'Drawing…';
		try {
			const blob = await picture();
			if (!blob) {
				sharing = 'The picture could not be drawn.';
				return;
			}
			const file = new File([blob], fileName, { type: 'image/png' });
			let canShare = false;
			try {
				canShare = navigator.canShare?.({ files: [file] }) ?? false;
			} catch {
				canShare = false;
			}
			sharing = null;
			if (!canShare) {
				sharing = 'This browser cannot share a picture. Save it instead.';
				return;
			}
			await navigator.share({ files: [file], title }).catch(() => undefined);
		} catch {
			sharing = 'The picture could not be drawn.';
		}
	}
</script>

<svelte:head>
	<title>{title} recap · Heddohon</title>
</svelte:head>

<div class="page">
	<header>
		<h1 class="hh-display">{title}</h1>
		<ListeningTabs />
		<nav class="periods" aria-label="Period">
			<a class="chip" href={step.back} data-sveltekit-reset="false" aria-label="The {unit} before">
				<Icon name="chevron-left" size={14} />
			</a>
			{#if data.kind !== 'month'}
				{#each data.years.slice(0, 6) as year (year)}
					<a class="chip" class:active={year === data.year} aria-current={year === data.year ? 'page' : undefined} href="?year={year}" data-sveltekit-reset="false">{year}</a>
				{/each}
			{:else}
				<a class="chip" href="?year={data.year}" data-sveltekit-reset="false">All of {data.year}</a>
			{/if}
			{#if step.on}
				<a class="chip" href={step.on} data-sveltekit-reset="false" aria-label="The {unit} after">
					<Icon name="chevron-right" size={14} />
				</a>
			{/if}
		</nav>
		<!-- Any span of days, from the first kept play to today. -->
		<form class="custom" method="GET" data-sveltekit-reset="false">
			<label>
				<span>From</span>
				<input class="hh-input" type="date" name="from" bind:value={customFrom} min={data.first === null ? undefined : field(data.first)} max={field(data.now)} required />
			</label>
			<label>
				<span>To</span>
				<input class="hh-input" type="date" name="to" bind:value={customTo} min={customFrom} max={field(data.now)} required />
			</label>
			<button class="hh-button" type="submit">Show</button>
			{#if stats.plays > 0}
				<a class="hh-button hh-button--primary story" href="/stats/recap/story{data.query}">
					<Icon name="play" size={16} />
					Play the story
				</a>
			{/if}
		</form>
	</header>

	{#if stats.plays === 0}
		<p class="empty hh-muted">Nothing was played in {title}, or none of it is kept.</p>
	{:else}
		<section class="figures" aria-label="In numbers">
			<div class="figure hero">
				<span class="label">Hours listened</span>
				<span class="number hh-numeric">{hoursText}</span>
				{#if change(stats.seconds, stats.before?.seconds)}<span class="hh-muted sub">{change(stats.seconds, stats.before?.seconds)}</span>{/if}
			</div>
			<div class="figure">
				<span class="label">Plays</span>
				<CountUp class="number hh-numeric" to={stats.plays} separator="," duration={1} />
				{#if change(stats.plays, stats.before?.plays)}<span class="hh-muted sub">{change(stats.plays, stats.before?.plays)}</span>{/if}
			</div>
			<div class="figure">
				<span class="label">Artists</span>
				<CountUp class="number hh-numeric" to={stats.artists} separator="," duration={1} />
				{#if change(stats.artists, stats.before?.artists)}<span class="hh-muted sub">{change(stats.artists, stats.before?.artists)}</span>{/if}
			</div>
			<div class="figure">
				<span class="label">Tracks</span>
				<CountUp class="number hh-numeric" to={stats.tracks} separator="," duration={1} />
				{#if change(stats.tracks, stats.before?.tracks)}<span class="hh-muted sub">{change(stats.tracks, stats.before?.tracks)}</span>{/if}
			</div>
		</section>

		{#if when}
			<section class="figures" aria-label="When">
				<div class="figure">
					<span class="label">Busiest day</span>
					<span class="value">{when.busiestDay === null ? '–' : dayText(when.busiestDay)}</span>
					<span class="hh-muted sub">{(when.busiestDaySeconds / 3600).toFixed(1)} hours</span>
				</div>
				<div class="figure">
					<span class="label">Busiest hour</span>
					<span class="value">{hourText(when.busiestHour)}</span>
				</div>
				<div class="figure">
					<span class="label">Favourite weekday</span>
					<span class="value">{weekdayName(when.busiestWeekday)}</span>
				</div>
				<div class="figure">
					<span class="label">Part of day</span>
					<span class="value">{PARTS[when.busiestPart]}</span>
					<span class="hh-muted sub">{Math.round((when.parts[when.busiestPart] / Math.max(1, stats.plays)) * 100)}% of plays</span>
				</div>
				<div class="figure">
					<span class="label">Longest streak</span>
					<span class="value hh-numeric">{when.streak.length.toLocaleString()}</span>
					<span class="hh-muted sub">days in a row</span>
				</div>
				<div class="figure">
					<span class="label">Days with music</span>
					<span class="value hh-numeric">{when.daysListened.toLocaleString()}</span>
				</div>
			</section>

			<div class="rhythm">
				{#if data.month === null}
					<section aria-label="By month">
						<h2>By month</h2>
						<ol class="months">
							{#each when.months as plays, i (i)}
								<li>
									<a href="?year={data.year}&month={i + 1}" aria-label="{monthName(i + 1)}: {plural(plays, 'play')}">
										<span class="bar" style="--h: {(plays / maxMonth) * 100}%"></span>
										<span class="month" aria-hidden="true">{monthName(i + 1, 'short')}</span>
									</a>
								</li>
							{/each}
						</ol>
					</section>
				{/if}
				<section aria-label="By weekday">
					<h2>By weekday</h2>
					<ol class="weekdays">
						{#each when.dayOfWeek as plays, i (i)}
							<li>
								<span class="bar" style="--h: {(plays / maxWeekday) * 100}%" aria-hidden="true"></span>
								<span class="month" aria-hidden="true">{weekdayName(i, 'short')}</span>
								<span class="hh-visually-hidden">{weekdayName(i)}: {plural(plays, 'play')}</span>
							</li>
						{/each}
					</ol>
				</section>
			</div>
		{/if}

		{#if story.session || story.loop || story.album || story.repeats || story.opening}
			<section aria-label="Highlights">
				<h2>Highlights</h2>
				<div class="figures highlights">
					{#if topArtist && artistShare !== null}
						<div class="figure">
							<span class="label">Top artist share</span>
							<span class="value hh-numeric">{artistShare}%</span>
							<span class="hh-muted sub">{topArtist.name}</span>
						</div>
					{/if}
					{#if story.session}
						<div class="figure">
							<span class="label">Longest session</span>
							<span class="value">{lengthText(story.session.seconds)}</span>
							<span class="hh-muted sub">
								{plural(story.session.plays, 'song')}{story.session.artist ? ` · ${story.session.artist}` : ''}
							</span>
						</div>
					{/if}
					{#if story.repeats && story.repeats.repeatedPlays > 0}
						<div class="figure">
							<span class="label">Repeat plays</span>
							<span class="value hh-numeric">{Math.round(story.repeats.share * 100)}%</span>
							<span class="hh-muted sub">{plural(story.repeats.once, 'song')} played once</span>
						</div>
					{/if}
					{#if story.loop}
						<div class="figure">
							<span class="label">In a row</span>
							<span class="value">{story.loop.title}</span>
							<span class="hh-muted sub">
								{plural(story.loop.plays, 'play')} back to back{story.loop.artist ? ` · ${story.loop.artist}` : ''}
							</span>
						</div>
					{/if}
					{#if story.album}
						<div class="figure">
							<span class="label">Album deep dive</span>
							<span class="value">{story.album.name}</span>
							<span class="hh-muted sub">
								{plural(story.album.tracks, 'song')}{story.album.artist ? ` · ${story.album.artist}` : ''}
							</span>
						</div>
					{/if}
					{#if story.opening}
						<div class="figure">
							<span class="label">Started with</span>
							<span class="value">{story.opening.title}</span>
							<span class="hh-muted sub">
								{story.opening.artist ?? ''}{story.opening.artist ? ' · ' : ''}{utcDayText(story.opening.playedAt)}
							</span>
						</div>
					{/if}
					{#if story.closing}
						<div class="figure">
							<span class="label">Ended with</span>
							<span class="value">{story.closing.title}</span>
							<span class="hh-muted sub">
								{story.closing.artist ?? ''}{story.closing.artist ? ' · ' : ''}{utcDayText(story.closing.playedAt)}
							</span>
						</div>
					{/if}
				</div>
			</section>
		{/if}

		<div class="lists">
			<section>
				<h2>Top artists</h2>
				<ol class="ranked">
					{#each stats.topArtists.slice(0, 10) as artist, i (artist.id ?? artist.name)}
						<li>
							<span class="rank hh-numeric">{i + 1}</span>
							<Cover coverArt={artist.coverArt} size={64} alt="" radius="var(--r-sm)" />
							<span class="name hh-truncate">
								{#if artist.id}<a href="/artists/{artist.id}">{artist.name}</a>{:else}{artist.name}{/if}
							</span>
							<span class="hh-numeric hh-muted">{plural(artist.plays, 'play')}</span>
						</li>
					{/each}
				</ol>
			</section>
			<section>
				<h2>Top albums</h2>
				<ol class="ranked">
					{#each stats.topAlbums.slice(0, 10) as album, i (album.id)}
						<li>
							<span class="rank hh-numeric">{i + 1}</span>
							<Cover coverArt={album.coverArt} size={64} alt="" radius="var(--r-sm)" />
							<span class="name hh-truncate"><a href="/albums/{album.id}">{album.name}</a></span>
							<span class="hh-numeric hh-muted">{plural(album.plays, 'play')}</span>
						</li>
					{/each}
				</ol>
			</section>
			<section>
				<h2>Top tracks</h2>
				<ol class="ranked">
					{#each stats.topTracks.slice(0, 10) as track, i (track.id)}
						<li>
							<span class="rank hh-numeric">{i + 1}</span>
							<Cover coverArt={track.coverArt} size={64} alt="" radius="var(--r-sm)" />
							<span class="name hh-truncate">
								{#if track.albumId}<a href="/albums/{track.albumId}">{track.title}</a>{:else}{track.title}{/if}
								{#if track.artist}<span class="hh-muted"> · {track.artist}</span>{/if}
							</span>
							<span class="hh-numeric hh-muted">{plural(track.plays, 'play')}</span>
						</li>
					{/each}
				</ol>
			</section>
			{#if stats.newArtists.length > 0}
				<section>
					<h2>First heard in {title}</h2>
					<ol class="ranked">
						{#each stats.newArtists.slice(0, 10) as artist, i (artist.id ?? artist.name)}
							<li>
								<span class="rank hh-numeric">{i + 1}</span>
								<Cover coverArt={artist.coverArt} size={64} alt="" radius="var(--r-sm)" />
								<span class="name hh-truncate">
									{#if artist.id}<a href="/artists/{artist.id}">{artist.name}</a>{:else}{artist.name}{/if}
								</span>
							</li>
						{/each}
					</ol>
				</section>
			{/if}
			{#if story.comebacks.length > 0}
				<section>
					<h2>Back after a while</h2>
					<ol class="ranked">
						{#each story.comebacks as artist, i (artist.key)}
							<li>
								<span class="rank hh-numeric">{i + 1}</span>
								<Cover coverArt={artist.coverArt} size={64} alt="" radius="var(--r-sm)" />
								<span class="name hh-truncate">
									{#if artist.id}<a href="/artists/{artist.id}">{artist.name}</a>{:else}{artist.name}{/if}
								</span>
								<span class="hh-numeric hh-muted">{plural(artist.away, 'day')} away</span>
							</li>
						{/each}
					</ol>
				</section>
			{/if}
		</div>

		<section class="card" id="card" aria-label="A card to share">
			<h2>A card to share</h2>
			<div class="card-actions">
				<button class="hh-button hh-button--primary" type="button" onclick={save} disabled={!when}>
					<Icon name="download" size={16} />
					Save as a picture
				</button>
				{#if canShare}
					<button class="hh-button" type="button" onclick={share} disabled={!when}>
						<Icon name="share" size={16} />
						Share
					</button>
				{/if}
			</div>
			{#if sharing}<p class="hh-muted note" role="status">{sharing}</p>{/if}
			<canvas bind:this={canvas} class="hh-visually-hidden" aria-hidden="true"></canvas>
		</section>
	{/if}
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-6);
		max-width: 64rem;
	}

	header {
		display: grid;
		gap: var(--space-2);
	}

	h1 {
		margin: 0;
	}

	h2 {
		margin: 0 0 var(--space-3);
		font-size: 1rem;
	}

	.custom {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--space-2);
	}

	.custom label {
		display: grid;
		gap: var(--space-1);
		font-size: 0.75rem;
		color: var(--text-muted);
	}

	.custom input {
		width: auto;
	}

	.custom .story {
		margin-left: auto;
	}

	.periods {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-1);
		margin-top: var(--space-2);
	}

	.chip {
		display: inline-flex;
		align-items: center;
		padding: 0.3rem 0.75rem;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-pill);
		color: var(--text-muted);
		font-size: 0.8125rem;
	}

	.chip:hover,
	.chip:focus-visible {
		color: var(--text-strong);
		border-color: var(--border-strong);
	}

	.chip.active {
		color: var(--accent-text-raised, var(--accent-contrast));
		background: var(--accent-selected, var(--accent));
		border-color: var(--accent);
	}

	.figures {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
		gap: var(--space-4);
	}

	.figure {
		display: grid;
		align-content: start;
		gap: var(--space-1);
		padding-top: var(--space-3);
		border-top: 1px solid var(--border-hairline);
	}

	.label {
		color: var(--text-muted);
		font-size: 0.8125rem;
	}

	.figure :global(.number) {
		color: var(--text-strong);
		font-size: 2rem;
		font-weight: 600;
		line-height: 1.1;
	}

	.hero :global(.number) {
		color: var(--accent);
		font-size: 3rem;
	}

	.value {
		color: var(--text-strong);
		font-size: 1.125rem;
		font-weight: 600;
	}

	.sub {
		font-size: 0.8125rem;
	}

	.rhythm {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
		gap: var(--space-6);
	}

	.months,
	.weekdays {
		display: grid;
		gap: var(--space-2);
		height: 9rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.months {
		grid-template-columns: repeat(12, minmax(0, 1fr));
	}

	.weekdays {
		grid-template-columns: repeat(7, minmax(0, 1fr));
	}

	.months li,
	.weekdays li {
		min-width: 0;
		height: 100%;
	}

	.months a,
	.weekdays li {
		display: grid;
		grid-template-rows: minmax(0, 1fr) auto;
		gap: var(--space-1);
		height: 100%;
		color: var(--text-muted);
		font-size: 0.75rem;
		text-align: center;
	}

	.months .bar,
	.weekdays .bar {
		align-self: end;
		height: var(--h);
		min-height: 2px;
		border-radius: var(--r-sm) var(--r-sm) 0 0;
		background: var(--accent);
		opacity: 0.8;
	}

	.weekdays .bar {
		width: min(100%, 2.5rem);
		justify-self: center;
	}

	.months a:hover .bar,
	.months a:focus-visible .bar {
		opacity: 1;
	}

	.highlights .value {
		overflow-wrap: anywhere;
	}

	.lists {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(19rem, 1fr));
		gap: var(--space-6);
	}

	.ranked {
		display: grid;
		gap: var(--space-2);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.ranked li {
		display: grid;
		grid-template-columns: 1.5rem 2.5rem minmax(0, 1fr) auto;
		align-items: center;
		gap: var(--space-3);
		font-size: 0.875rem;
	}

	.rank {
		color: var(--accent);
		font-weight: 600;
		text-align: right;
	}

	.name {
		color: var(--text-strong);
	}

	.name a:hover {
		text-decoration: underline;
	}

	.card {
		display: grid;
		gap: var(--space-2);
		padding-top: var(--space-4);
		border-top: 1px solid var(--border-hairline);
	}

	.card h2 {
		margin: 0;
	}

	.card-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.note,
	.empty {
		margin: 0;
		font-size: 0.875rem;
	}

	@media (max-width: 40rem) {
		.months,
		.weekdays {
			gap: 2px;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	:global([data-theme='terminal']) .chip {
		background: var(--bg-sunken);
		color: var(--text-muted-raised);
	}

	:global([data-theme='terminal']) .chip:hover,
	:global([data-theme='terminal']) .chip:focus-visible {
		border-color: var(--border-strong);
		background: var(--bg-hover);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .chip.active,
	:global([data-theme='terminal']) .chip.active:hover,
	:global([data-theme='terminal']) .chip.active:focus-visible {
		border-color: var(--accent);
		background: var(--accent-selected);
		color: var(--accent-text-raised);
	}

	:global([data-theme='terminal']) .figure {
		padding: var(--space-3);
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-lg);
		background: var(--bg-raised);
	}

	:global([data-theme='terminal']) .figure .label,
	:global([data-theme='terminal']) .figure .sub {
		color: var(--text-muted-raised);
	}

	:global([data-theme='terminal']) .figure :global(.number),
	:global([data-theme='terminal']) .value {
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .hero :global(.number) {
		color: var(--accent-text-raised);
	}

	:global([data-theme='terminal']) .rank {
		color: var(--accent-text);
	}
</style>
