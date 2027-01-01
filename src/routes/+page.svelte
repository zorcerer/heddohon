<script lang="ts">
	import { albumTitle } from '#lib/releases.ts';
	import { onMount } from 'svelte';
	import { player } from '#lib/client/player.svelte.ts';
	import AlbumTile from '#lib/components/AlbumTile.svelte';
	import FeaturedRelease from '#lib/components/FeaturedRelease.svelte';
	import MediaCard from '#lib/components/MediaCard.svelte';
	import MediaShelf from '#lib/components/MediaShelf.svelte';
	import OnThisDayShelf from '#lib/components/OnThisDayShelf.svelte';
	import RediscoverShelf from '#lib/components/RediscoverShelf.svelte';
	import NewReleasesShelf from '#lib/components/NewReleasesShelf.svelte';
	import { notices } from '#lib/client/notices.svelte.ts';
	import SectionHeader from '#lib/components/SectionHeader.svelte';
	import TrackList from '#lib/components/TrackList.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import Avatar from '#lib/components/Avatar.svelte';
	import { avatarUrl } from '#lib/client/listeners.svelte.ts';
	import { playContainer } from '#lib/client/actions.ts';
	import type { RememberedAlbum } from '#lib/server/history.ts';
	import type { PageData } from './$types';
	import Rise from '#lib/components/Rise.svelte';
	import { HOME_SHELF_NAMES } from '#lib/homeshelves.ts';

	let { data }: { data: PageData } = $props();

	// The newest release is promoted out of the shelf and given the lead.
	const featured = $derived(data.recentlyAdded[0] ?? null);
	const restOfRecent = $derived(data.recentlyAdded.slice(1));

	// Beside the lead, as a column of places to go back to; see the loader.
	const resume = $derived(data.recentlyPlayed.slice(0, 6));

	/*
	 * Albums played on this date in earlier years. The date is this browser's,
	 * in its time zone, which the server does not know, so the shelf is asked
	 * for once the page is in the browser. The first paint does not need it.
	 */
	let onThisDay = $state<{ today: Date; albums: RememberedAlbum[] } | null>(null);

	onMount(() => {
		if (!data.shelves.includes('onThisDay')) return;
		const today = new Date();
		const pad = (n: number) => String(n).padStart(2, '0');
		const date = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
		const offset = -today.getTimezoneOffset();
		const controller = new AbortController();
		fetch(`/api/on-this-day?date=${date}&offset=${offset}`, { signal: controller.signal })
			.then((response) => (response.ok ? response.json() : null))
			.then((body: { albums: RememberedAlbum[] } | null) => {
				if (body) onThisDay = { today, albums: body.albums };
			})
			// The shelf is left out when it cannot be read.
			.catch(() => {});
		return () => controller.abort();
	});

	// Streamed, for an administrator: the features that are off and not yet
	// seen mark the links to Settings; see notices.svelte.ts and features.ts.
	$effect(() => {
		let current = true;
		data.featureNotice.then((notice) => {
			if (!current) return;
			notices.features = notice.features.map((feature) => feature.id);
			notices.analysisStopped = notice.analysisStopped;
		});
		return () => {
			current = false;
		};
	});

	const rediscovering = $derived(data.rediscover.length > 0);
	const remembering = $derived((onThisDay?.albums.length ?? 0) > 0);
</script>

<svelte:head>
	<title>Home · Heddohon</title>
</svelte:head>

<div class="page">
	<header class="masthead">
		<div class="hello">
			<!-- The account's picture, or its initial, leading to its profile page. -->
			{#if data.me}
				<a class="me" href="/people/{data.me.handle}" aria-label="Your profile" title="Your profile">
					<Avatar name={data.me.name} src={avatarUrl(data.me.handle, data.me.avatar)} size={3.25} />
				</a>
			{/if}
			<h1>Your library</h1>
		</div>
		{#if data.discover.length > 0}
			<button class="hh-button shuffle" onclick={() => player.playShuffled(data.discover)}>
				<Icon name="shuffle" size={16} />
				Shuffle something
			</button>
		{/if}
	</header>


	<!--
		The front page: the newest release as the lead, and what was played last
		in a column beside it. Stacked where the two do not fit side by side.
	-->
	{#if featured || resume.length > 0}
		<div class="lead" class:paired={featured && resume.length > 0}>
			{#if featured}
				<FeaturedRelease album={featured} onplay={() => playContainer('album', featured.id)} />
			{/if}

			{#if resume.length > 0}
				<section class="resume" aria-labelledby="resume-title">
					<a class="resume-head" href="/albums?sort=recentlyPlayed">
						<h2 id="resume-title" class="hh-eyebrow">Jump back in</h2>
						<Icon name="chevron-right" size={14} />
					</a>
					<Rise>
						<div class="tiles" data-glide>
							{#each resume as album (album.id)}
								<AlbumTile {album} />
							{/each}
						</div>
					</Rise>
				</section>
			{/if}
		</div>
	{/if}

	<!-- In the account's order, without the ones it hid (`homeshelves.ts`). -->
	{#each data.shelves as shelf (shelf)}
		{#if shelf === 'recentlyAdded' || shelf === 'onRepeat'}
			{@const albums = shelf === 'recentlyAdded' ? restOfRecent : data.mostPlayed}
			{#if albums.length > 0}
				<MediaShelf
					title={HOME_SHELF_NAMES[shelf]}
					href={shelf === 'recentlyAdded' ? '/albums?sort=recentlyAdded' : '/albums?sort=mostPlayed'}
				>
					{#each albums as album (album.id)}
						<MediaCard
							href="/albums/{album.id}"
							title={albumTitle(album)}
							subtitle={album.artist}
							coverArt={album.coverArt}
							transitionId={album.id}
							album={album}
							onplay={() => playContainer('album', album.id)}
						/>
					{/each}
				</MediaShelf>
			{/if}
		{:else if shelf === 'rediscover'}
			<!-- From the history on this server; see forgottenAlbums and onThisDay. -->
			{#if rediscovering}
				<RediscoverShelf albums={data.rediscover} />
			{/if}
		{:else if shelf === 'onThisDay'}
			{#if onThisDay && remembering}
				<OnThisDayShelf albums={onThisDay.albums} today={onThisDay.today} />
			{/if}
		{:else if shelf === 'mixes'}
			<!-- Streamed; see mixes.ts. -->
			{#await data.mixes then mixes}
				{#if mixes.length > 0}
					<MediaShelf title={HOME_SHELF_NAMES.mixes}>
						{#each mixes as mix (mix.n)}
							<MediaCard
								href="/mixes/{mix.n}"
								title={mix.title}
								subtitle={mix.subtitle}
								coverArt={mix.coverArt}
								onplay={() => playContainer('daily', String(mix.n))}
							/>
						{/each}
					</MediaShelf>
				{/if}
			{/await}
		{:else if shelf === 'newReleases'}
			<!-- Streamed; see newreleases.ts. -->
			{#await data.newReleases then releases}
				{#if releases.length > 0}
					<NewReleasesShelf {releases} />
				{/if}
			{/await}
		{:else if shelf === 'favourites'}
			<!-- Streamed: the page does not wait for the favourites. See the loader. -->
			{#await data.favouriteSongs then favouriteSongs}
				{#if favouriteSongs.length > 0}
					<section>
						<SectionHeader title={HOME_SHELF_NAMES.favourites} href="/favourites" />
						<TrackList songs={favouriteSongs} variant="artwork" showAlbum showQuality={false} columns />
					</section>
				{/if}
			{/await}
		{:else if shelf === 'discover'}
			<!-- Drawn once the favourites are, as it always was, so the page does
			     not draw it and then push it down. -->
			{#await data.favouriteSongs then}
				{#if data.discover.length > 0}
					<section>
						<SectionHeader title={HOME_SHELF_NAMES.discover} />
						<TrackList songs={data.discover} variant="artwork" showAlbum showQuality={false} columns />
					</section>
				{/if}
			{/await}
		{/if}
	{/each}

	{#await data.favouriteSongs then favouriteSongs}
		{#if !featured && favouriteSongs.length === 0}
			<div class="empty">
				<h2>Nothing to show yet</h2>
			</div>
		{/if}
	{/await}
</div>

<style>
	.page {
		/* The lead decides between side by side and stacked on this width. */
		container-type: inline-size;
		display: grid;
		gap: var(--space-6);
		max-width: var(--grid-max);
	}

	.masthead {
		position: relative;
		display: flex;
		align-items: flex-end;
		justify-content: space-between;
		gap: var(--space-5);
		flex-wrap: wrap;
		padding-bottom: var(--space-4);
		/* The rule under the masthead starts the ruled index the section headers
		   continue. */
		border-bottom: 1px solid var(--border-hairline);
	}

	.masthead h1 {
		margin-top: var(--space-1);
		line-height: 1.1;
		letter-spacing: -0.02em;
		text-wrap: balance;
	}

	:global([data-theme='terminal']) .masthead h1 {
		font-size: clamp(1.75rem, 1.4rem + 1.1vw, 2.25rem);
	}

	.hello {
		display: flex;
		align-items: center;
		gap: var(--space-4);
		min-width: 0;
	}

	.me {
		flex: none;
		border-radius: 50%;
	}

	.me:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
	}

	@media (prefers-reduced-motion: reduce) {
		.me {
			transition: none;
		}
	}

	@media (max-width: 60rem) {
		/* The title takes the whole row, and Shuffle something goes under it. */
		.masthead > div {
			flex: 1 1 100%;
		}

		.masthead {
			gap: var(--space-3);
		}
	}

	.shuffle {
		padding: 0.5rem 1rem;
		border-radius: var(--r-md);
	}

	@media (pointer: coarse) {
		.shuffle {
			min-height: 2.75rem;
			padding-inline: 1.25rem;
		}
	}

	.lead {
		display: grid;
		gap: var(--space-5);
	}

	/*
	 * 19rem holds a 48px cover and about 25 characters of title. Six tiles are
	 * 336px, about the height of the featured release beside them at 1440px.
	 */
	.lead.paired {
		grid-template-columns: minmax(0, 1fr) 19rem;
		align-items: stretch;
	}

	.resume {
		display: grid;
		align-content: start;
		gap: var(--space-2);
		min-width: 0;
	}

	.resume-head {
		display: flex;
		align-items: center;
		gap: var(--space-1);
		padding: 0 var(--space-1) var(--space-2);
		border-bottom: 1px solid var(--border-hairline);
		color: var(--text-faint);
		text-decoration: none;
	}

	.resume-head h2 {
		margin: 0;
	}

	.resume-head :global(svg) {
		transition:
			translate var(--transition),
			color var(--transition);
	}

	.resume-head:hover :global(svg) {
		translate: 3px 0;
		color: var(--accent);
	}

	.tiles {
		display: grid;
		gap: 2px;
	}

	/* Too narrow for the pair: the lead across the page, and the column under
	   it as a grid of tiles, two to a row on a phone and more as it widens. */
	@container (max-width: 52rem) {
		.lead.paired {
			grid-template-columns: minmax(0, 1fr);
		}

		/* Stacked, Jump back in is a full-width shelf beside the page's other
		   shelves, so it takes their heading treatment rather than the side
		   column's eyebrow. */
		.resume-head h2 {
			color: var(--text-strong);
			font-size: 0.9375rem;
			font-weight: 600;
		}

		.tiles {
			grid-template-columns: repeat(auto-fill, minmax(min(10.5rem, 45%), 1fr));
			column-gap: var(--space-2);
		}
	}

	.empty {
		padding: var(--space-7);
		text-align: center;
		display: grid;
		gap: var(--space-2);
		justify-items: center;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-lg);
	}

</style>
