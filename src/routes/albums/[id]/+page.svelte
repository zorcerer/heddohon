<script lang="ts">
	import { albumTitle, albumVersion } from '#lib/releases.ts';
	import { player } from '#lib/client/player.svelte.ts';
	import { contextMenu } from '#lib/client/context-menu.svelte.ts';
	import HeroTitle from '#lib/components/HeroTitle.svelte';
	import Sleeve from '#lib/components/Sleeve.svelte';
	import FavouriteButton from '#lib/components/FavouriteButton.svelte';
	import MixButton from '#lib/components/MixButton.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import { page } from '$app/state';
	import { shareComposer } from '#lib/client/share.svelte.ts';
	import MediaCard from '#lib/components/MediaCard.svelte';
	import ExternalLinks from '#lib/components/ExternalLinks.svelte';
	import MediaGrid from '#lib/components/MediaGrid.svelte';
	import QualityBadge from '#lib/components/QualityBadge.svelte';
	import RatingStars from '#lib/components/RatingStars.svelte';
	import SectionHeader from '#lib/components/SectionHeader.svelte';
	import TrackList from '#lib/components/TrackList.svelte';
	import { playContainer } from '#lib/client/actions.ts';
	import { ALBUM_HERO_COVER_SIZE, formatLongDuration } from '#lib/client/format.ts';
	import { ambience } from '#lib/client/ambience.svelte.ts';
	import { addSongsToPlaylist } from '#lib/client/playlists.svelte.ts';
	import { offline } from '#lib/client/offline.svelte.ts';
	import { heroSweep, motion } from '#lib/client/motion.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const album = $derived(data.album);
	const offlineId = $derived(`album:${album.id}`);
	const offlineStatus = $derived(offline.statusFor(offlineId));
	const offlineJob = $derived(offline.jobFor(offlineId));

	/** Whether the album can be downloaded as a ZIP, streamed with the page (`downloads.ts`). */
	let downloadable = $state(false);
	$effect(() => {
		const offered = data.download;
		let current = true;
		downloadable = false;
		void offered.then((yes) => current && (downloadable = yes));
		return () => (current = false);
	});

	// The heading sweeps in from the left after a navigation; see `heroSweep`.
	const sweep = heroSweep();

	/*
	 * The sleeve turns toward the pointer, up to 9 degrees each way, and a
	 * highlight follows the pointer across it. Mouse only, and not under
	 * reduced motion. It settles flat on leaving and on a press, so a click
	 * does not start a navigation with the cover turned.
	 */
	let holder = $state<HTMLDivElement | null>(null);
	let tilting = $state(false);
	function tilt(event: PointerEvent) {
		if (!holder || event.pointerType !== 'mouse' || motion(1) === 0) return;
		const box = holder.getBoundingClientRect();
		const x = Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1);
		const y = Math.min(Math.max((event.clientY - box.top) / box.height, 0), 1);
		holder.style.setProperty('--tilt-x', ((x - 0.5) * 18).toFixed(2));
		holder.style.setProperty('--tilt-y', ((0.5 - y) * 18).toFixed(2));
		holder.style.setProperty('--sheen-x', `${(x * 100).toFixed(1)}%`);
		holder.style.setProperty('--sheen-y', `${(y * 100).toFixed(1)}%`);
		tilting = true;
	}
	function untilt() {
		tilting = false;
		for (const name of ['--tilt-x', '--tilt-y', '--sheen-x', '--sheen-y']) holder?.style.removeProperty(name);
	}


	// This album is the page's subject, so it colours the room while nothing is
	// playing. It does not tint its own subtree: the single root tint replaced
	// per-widget colouring.
	$effect(() => ambience.offer(album.coverArt));
	const totalDuration = $derived(
		album.duration ?? album.songs.reduce((sum, song) => sum + song.duration, 0)
	);

	/**
	 * A release is labelled hi-res only when every track qualifies: one 24/96
	 * bonus track on a CD-quality album does not earn the badge.
	 */
	const releaseQuality = $derived.by(() => {
		if (album.songs.length === 0) return null;
		const first = album.songs[0].quality;
		const uniform = album.songs.every(
			(song) =>
				song.quality.format === first.format &&
				song.quality.bitDepth === first.bitDepth &&
				song.quality.sampleRateHz === first.sampleRateHz
		);
		return uniform ? first : null;
	});

	const meta = $derived(
		[
			album.year ? String(album.year) : null,
			album.songs.length ? `${album.songs.length} tracks` : null,
			formatLongDuration(totalDuration) || null
		].filter(Boolean)
	);
</script>

<svelte:head>
	<title>{albumTitle(album)} · Heddohon</title>
</svelte:head>

<div class="page">
	<header class="hero">
		<!-- Decoration under the pointer; the cover is not a control. -->
		<div class="art" role="presentation" onpointermove={tilt} onpointerleave={untilt} onpointerdown={untilt}>
			<div class="holder" class:tilting bind:this={holder}>
				<Sleeve
					coverArt={album.coverArt}
					size={ALBUM_HERO_COVER_SIZE}
					alt="Cover of {album.name}"
					transitionId={album.id}
					radius="var(--r-lg)"
				/>
				<span class="sheen" aria-hidden="true"></span>
			</div>
		</div>

		<div class="details" {@attach sweep}>
			<HeroTitle text={album.name} />

			{#if albumVersion(album)}
				<p class="version">{albumVersion(album)}</p>
			{/if}

			{#if album.artist}
				<p class="artist">
					{#if album.artistId}
						<a href="/artists/{album.artistId}">{album.artist}</a>
					{:else}
						{album.artist}
					{/if}
				</p>
			{/if}

			<p class="meta hh-numeric hh-muted">
				{#each meta as item, index (item)}
					{#if index > 0}<span class="dot" aria-hidden="true">·</span>{/if}{item}
				{/each}
				<!-- Left off on a phone, where it wrapped the line onto a second row. -->
				{#if album.genre}<span class="genre">{#if meta.length > 0}<span class="dot" aria-hidden="true">·</span>{/if}{album.genre}</span>{/if}
			</p>

			<div class="controls">
				<div class="badge-row">
					{#if releaseQuality}
						<QualityBadge quality={releaseQuality} />
					{/if}
					{#if page.data.ratings}
						<RatingStars id={album.id} kind="album" rating={album.rating} />
					{/if}
					<span class="favourite"><FavouriteButton id={album.id} kind="album" starred={album.starred} size={20} labelled /></span>
					{#if page.data.sharing}
						<button
							class="share"
							onclick={() =>
								shareComposer.open({
									kind: 'album',
									id: album.id,
									title: album.name,
									subtitle: album.artist,
									coverArt: album.coverArt
								})}
							aria-label="Share a link to this album"
							title="Share"
						>
							<Icon name="share" size={18} />
							<span class="share-label" aria-hidden="true">share</span>
						</button>
					{/if}
					{#if downloadable}
						<a
							class="hh-button download-action"
							href="/api/download/album/{encodeURIComponent(album.id)}"
							download
							aria-label="Download ZIP"
							title="Download the album as a ZIP"
						>
							<Icon name="download" size={16} />
							<span>Download ZIP</span>
						</a>
					{/if}
					{#if offline.available}
						<button
							class="hh-button download-action"
							disabled={offlineStatus === 'downloaded' || offlineStatus === 'downloading'}
							onclick={() => offline.promptAlbum(album)}
							aria-label={offlineStatus === 'downloaded'
								? 'Downloaded for offline'
								: offlineStatus === 'downloading'
									? `Downloading for offline, ${offlineJob?.done ?? 0} of ${offlineJob?.total ?? 0} tracks`
									: offlineStatus === 'error'
										? 'Download for offline failed, try again'
										: 'Download for offline'}
							title={offlineStatus === 'downloaded'
								? 'Downloaded for offline'
								: offlineStatus === 'downloading'
									? 'Downloading for offline'
									: offlineStatus === 'error'
										? 'Download failed, try again'
										: 'Download for offline'}
						>
							<Icon name={offlineStatus === 'downloaded' ? 'check' : 'download'} size={16} />
							<span>
								{offlineStatus === 'downloading'
									? `Downloading ${offlineJob?.done ?? 0}/${offlineJob?.total ?? 0}`
									: offlineStatus === 'error'
										? 'Retry offline'
										: 'Offline'}
							</span>
						</button>
					{/if}
				</div>

				<div class="actions">
					<button
						class="hh-button hh-button--primary"
						onclick={() => player.playNow(album.songs)}
						disabled={album.songs.length === 0}
						aria-label="Play"
						title="Play"
					>
						<Icon name="play" size={16} />
						<span class="label">Play</span>
					</button>
					<button
						class="hh-button"
						onclick={() => player.playShuffled(album.songs)}
						disabled={album.songs.length < 2}
						aria-label="Shuffle"
						title="Shuffle"
					>
						<Icon name="shuffle" size={16} />
						<span class="label">Shuffle</span>
					</button>
					<button
						class="hh-button"
						onclick={() => player.addToQueue(album.songs)}
						disabled={album.songs.length === 0}
						data-wide
						aria-label="Add to queue"
						title="Add to queue"
					>
						<Icon name="queue" size={16} />
						<span class="label">Queue</span>
					</button>
					<button
						class="hh-button"
						onclick={() => addSongsToPlaylist(album.songs, album.name)}
						disabled={album.songs.length === 0}
						data-wide
						aria-label="Add to playlist"
						title="Add to playlist"
					>
						<Icon name="plus" size={16} />
						<span class="label">Add to playlist</span>
					</button>
					<MixButton of="album" id={album.id} />
					<!-- On a phone, in place of the three before it: the album's menu, with the rating and Share. -->
					<button
						class="hh-button more"
						onclick={(event) =>
							contextMenu.openFrom(event.currentTarget, {
								kind: 'album',
								album: {
									id: album.id,
									name: album.name,
									artist: album.artist ?? null,
									artistId: album.artistId ?? null,
									coverArt: album.coverArt ?? null,
									rating: album.rating ?? null,
									download: downloadable
								}
							}, event.detail === 0)}
						aria-label="More"
						aria-haspopup="menu"
						title="More"
					>
						<Icon name="more" size={16} />
					</button>
				</div>
			</div>
		</div>
	</header>

	<section class="tracks">
		<!-- A row carries what differs from the album: the header says the rest. -->
		<TrackList songs={album.songs} variant="numbered" groupByDisc albumArtist={album.artist} showQuality={!releaseQuality} />
	</section>

	<!--
		The artist's back catalogue, above the suggestions: an album by the same
		artist answers "what else" better than one by a similar artist.
	-->
	{#await data.artistAlbums then artistAlbums}
		{#if artistAlbums.length > 0 && album.artist && album.artistId}
			<section>
				<SectionHeader
					title="More from {album.artist}"
					href="/artists/{album.artistId}"
				/>
				<MediaGrid density="compact" wholeRows>
					{#each artistAlbums as other (other.id)}
						<MediaCard
							href="/albums/{other.id}"
							title={other.name}
							subtitle={other.year ? String(other.year) : null}
							coverArt={other.coverArt}
							transitionId={other.id}
							album={other}
							onplay={() => playContainer('album', other.id)}
						/>
					{/each}
				</MediaGrid>
			</section>
		{/if}
	{/await}

	<!--
		Awaited in the markup and not in the loader, so the track list is in the
		first byte of HTML and this arrives later down the same response. The
		pending branch is empty: skeletons would reserve space for a shelf that
		is empty on a server without similarity data.
	-->
	{#await data.similar then similar}
		{#if similar.length > 0}
			<section>
				<SectionHeader title="You might like" />
				<!-- Compact: a suggestion is secondary to the page it is under. -->
				<MediaGrid density="compact" wholeRows>
					{#each similar as suggestion (suggestion.id)}
						<MediaCard
							href="/albums/{suggestion.id}"
							title={suggestion.name}
							subtitle={suggestion.artist}
							coverArt={suggestion.coverArt}
							transitionId={suggestion.id}
							album={suggestion}
							onplay={() => playContainer('album', suggestion.id)}
						/>
					{/each}
				</MediaGrid>
			</section>
		{/if}
	{/await}

	{#await data.links then links}
		{#if links.length > 0}
			<ExternalLinks {links} />
		{/if}
	{/await}
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-6);
		max-width: 76rem;
	}

	.hero {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 15rem) minmax(0, 1fr);
		gap: calc(var(--space-7) + var(--space-2));
		/*
		 * Centred, not bottom-aligned. The artwork is a fixed square beside a
		 * column whose height the title decides, so bottom alignment put every
		 * spare pixel above the sleeve, more with a longer title, and with a
		 * one-line title pushed the text down instead.
		 */
		align-items: center;
		padding: var(--space-5);
		margin: calc(var(--space-5) * -1);
		border-radius: var(--r-xl);
		overflow: hidden;
	}

	/* The depth the turn is seen from: close enough that the near edge grows. */
	.art {
		perspective: 50rem;
	}

	/*
	 * The turn, and a lift toward the viewer with it. It follows the pointer in
	 * 120ms, and on leaving settles flat on the spring. Only this wrapper
	 * turns: the sleeve inside carries the view-transition name, and this is
	 * flat again before any navigation.
	 */
	.holder {
		position: relative;
		transform: rotateY(calc(var(--tilt-x, 0) * 1deg)) rotateX(calc(var(--tilt-y, 0) * 1deg));
		transition: transform var(--dur-travel) var(--ease-spring);
	}

	/*
	 * The glow under the turned sleeve, following the turn, faded by opacity.
	 * As a `drop-shadow` filter on the holder transitioned from `none`,
	 * Chromium drew it only once the transition had ended (see MediaCard). The
	 * filter also shaded the sleeve's own drop below it, and 24% here stands in
	 * for its 16%.
	 *
	 * Kept inside the hero's 24px of padding, which clips: at 1.4rem of blur
	 * pushed up to 0.72rem sideways, the glow reached 33px past the sleeve and
	 * was cut off along the rail's edge. Now at most 0.2rem sideways and
	 * 0.55rem of blur, 12px.
	 */
	.holder::before {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--r-lg);
		box-shadow: calc(var(--tilt-x, 0) * -0.022rem) calc(0.4rem + var(--tilt-y, 0) * 0.02rem) 0.55rem
			color-mix(in srgb, var(--accent) 24%, transparent);
		opacity: 0;
		transition: opacity var(--dur-state) var(--ease-out);
		pointer-events: none;
	}

	.holder.tilting::before {
		opacity: 1;
	}

	.holder.tilting {
		transform: rotateY(calc(var(--tilt-x, 0) * 1deg)) rotateX(calc(var(--tilt-y, 0) * 1deg))
			translateZ(1.25rem);
		transition: transform 120ms var(--ease-out);
	}

	/* Light off the sleeve's face where the pointer is, as off a glossy print. */
	.sheen {
		position: absolute;
		inset: 0;
		border-radius: var(--r-lg);
		background: radial-gradient(
			circle at var(--sheen-x, 50%) var(--sheen-y, 50%),
			rgb(255 255 255 / 0.22),
			rgb(255 255 255 / 0.05) 35%,
			transparent 60%
		);
		mix-blend-mode: soft-light;
		opacity: 0;
		pointer-events: none;
		transition: opacity var(--dur-state) var(--ease-out);
	}

	.tilting .sheen {
		opacity: 1;
	}

	.details {
		/* The hero title sizes itself against this column — see HeroTitle. */
		container-type: inline-size;
		display: grid;
		gap: var(--space-2);
		justify-items: start;
		min-width: 0;
	}

	.artist {
		margin: 0;
		font-size: 1.05rem;
		color: var(--text-default);
		font-weight: 500;
	}

	/* The version on a line of its own at the artist's size (#386); cards keep it in brackets after the name. */
	.version {
		margin: 0;
		font-size: 1.05rem;
		color: var(--text-muted);
		font-weight: 500;
	}

	.artist a:hover {
		color: var(--accent);
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.meta {
		margin: 0;
		font-size: 0.8125rem;
	}

	.dot {
		margin: 0 0.45rem;
	}

	/* The badges and the buttons, each its own row above a phone's width. */
	.controls {
		display: contents;
	}

	.badge-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-3);
		margin-top: var(--space-1);
	}

	.share {
		display: grid;
		place-items: center;
		padding: 0.3rem;
		border-radius: var(--r-sm);
		color: var(--text-faint);
		transition: color var(--transition);
	}

	.share:hover:not(:disabled) {
		color: var(--text-default);
		filter: var(--glow-icon);
	}

	.share:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.share-label {
		display: none;
	}

	/* Downloads are full keys here, so the album ZIP and the desktop offline
	   copy read differently rather than as two identical arrows. A phone keeps
	   both in the album's menu. */
	.badge-row .download-action {
		gap: 0.35rem;
		padding: 0.35rem 0.75rem;
		font-size: 0.8125rem;
	}

	.badge-row .download-action:disabled {
		opacity: 0.5;
		cursor: default;
	}

	/* The word between brackets, beside Favourite (see FavouriteButton). */
	:global([data-theme='terminal']) .share {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		padding: 0.5rem 0.125rem;
		border-radius: 0;
		color: var(--text-strong);
		font-size: 0.875rem;
		white-space: nowrap;
	}

	:global([data-theme='terminal']) .share-label {
		display: inline;
	}

	:global([data-theme='terminal']) .share::before,
	:global([data-theme='terminal']) .share::after {
		color: var(--text-faint);
		transition: color var(--transition);
	}

	:global([data-theme='terminal']) .share::before {
		content: '[';
		content: '[' / '';
		margin-right: -0.35rem;
	}

	:global([data-theme='terminal']) .share::after {
		content: ']';
		content: ']' / '';
		margin-left: -0.35rem;
	}

	:global([data-theme='terminal']) .share:hover,
	:global([data-theme='terminal']) .share:focus-visible,
	:global([data-theme='terminal']) .share:hover::before,
	:global([data-theme='terminal']) .share:hover::after {
		color: var(--accent);
	}

	:global([data-theme='terminal']) .badge-row .download-action {
		gap: 0.4rem;
		padding: 0.5rem 0.125rem;
		font-size: 0.875rem;
	}

	.actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-3);
		flex-wrap: wrap;
	}

	.actions .hh-button {
		padding: 0.55rem 1.05rem;
		border-radius: var(--r-md);
	}

	.actions .hh-button:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.tracks {
		padding: 0;
	}

	/*
	 * Stacked, the text sits below the sleeve, and all of it is centred. The
	 * rating row and the buttons are flex rows, which `text-align` does not
	 * reach: left at the start, Terminal's rating row at 390px stood 38px off the
	 * centre of the sleeve above it.
	 */
	@media (max-width: 52rem) {
		.hero {
			grid-template-columns: minmax(0, 1fr);
			gap: var(--space-4);
			justify-items: center;
			text-align: center;
		}

		.art {
			width: min(100%, 13rem);
		}

		/* The full width, stretched: a size container has no width of its own to
		   shrink to, so centred it collapsed to its widest word, and the year,
		   the count and the buttons wrapped one to a line. */
		.details {
			justify-self: stretch;
			justify-items: center;
		}

		.badge-row,
		.actions {
			justify-content: center;
		}
	}

	/*
	 * A phone: glyphs only. With labels the four buttons and the heart wrapped
	 * onto two rows. Each button carries its name in `aria-label` and `title`.
	 * 44px squares, the size a finger needs, with play round and in the accent.
	 */
	/*
	 * On a phone the sleeve is as wide as it can be while the title and the play
	 * button still show under it on arrival. At 13rem it filled half the width
	 * of an iPhone.
	 */
	/* The album's menu, on a phone only; see below. */
	.actions .more {
		display: none;
	}

	@media (max-width: 36rem) {
		.art {
			width: min(100%, 17rem);
		}

		/*
		 * Play, Shuffle and More. Queue, Add to playlist and the instant mix
		 * are in the menu More opens, with Play next and Share: five unlabelled
		 * squares in a row were hard to tell apart (2026-11-10).
		 */
		.actions [data-wide],
		.actions > :global(.mix) {
			display: none;
		}

		.actions .more {
			display: inline-flex;
		}

		/*
		 * One row: the heart, Play, Shuffle and More. The quality, the rating
		 * and Share took a row of their own above the buttons; the rating and
		 * Share are in More, and each song's quality is a tap away in its own
		 * menu. Measured at 390px: two rows of controls under the title, now one.
		 */
		.controls {
			display: flex;
			justify-content: center;
			align-items: center;
			gap: var(--space-2);
			margin-top: var(--space-3);
		}

		.badge-row,
		.actions {
			display: contents;
		}

		.badge-row > :global(:not(.favourite)) {
			display: none;
		}

		.genre {
			display: none;
		}

		.actions .label {
			display: none;
		}

		.actions .hh-button {
			width: 2.75rem;
			height: 2.75rem;
			padding: 0;
		}

		.actions .hh-button--primary {
			width: 3.25rem;
			height: 3.25rem;
			border-radius: 50%;
		}

		/* Icon sizes itself inline, so only `!important` reaches it. At 16px,
		   drawn to sit beside a word, it read as a dot alone in a 44px button. */
		.actions .hh-button :global(svg) {
			width: 1.25rem !important;
			height: 1.25rem !important;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/* The cover lies flat: no tilt under the pointer, and no light or shadow
	   following it. */
	:global([data-theme='terminal']) .holder,
	:global([data-theme='terminal']) .holder.tilting {
		transform: none;
	}

	:global([data-theme='terminal']) .holder::before,
	:global([data-theme='terminal']) .sheen {
		display: none;
	}

	:global([data-theme='terminal']) .actions {
		gap: var(--space-1) var(--space-3);
	}

	:global([data-theme='terminal']) .actions .hh-button {
		padding: 0.5rem 0.125rem;
	}

	:global([data-theme='terminal']) .actions .hh-button--primary {
		padding: 0.5rem 1rem;
		margin-inline-end: var(--space-1);
	}

	/* On a phone the actions are glyphs alone, where brackets around each would
	   be seven pairs in a row. */
	@media (max-width: 36rem) {
		:global([data-theme='terminal']) .actions {
			gap: var(--space-2);
		}

		:global([data-theme='terminal']) .actions :global(.hh-button) {
			padding: 0;
			border: 1px solid var(--border-strong);
		}

		:global([data-theme='terminal']) .actions :global(.hh-button)::before,
		:global([data-theme='terminal']) .actions :global(.hh-button)::after {
			content: none;
		}

		:global([data-theme='terminal']) .actions .hh-button--primary {
			margin-inline-end: 0;
			border-color: transparent;
			border-radius: var(--r-md);
		}
	}
</style>
