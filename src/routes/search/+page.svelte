<script lang="ts">
	import { albumTitle } from '#lib/releases.ts';
	import { goto } from '$app/navigation';
	import { untrack } from 'svelte';
	import Icon from '#lib/components/Icon.svelte';
	import Busy from '#lib/components/Busy.svelte';
	import MediaCard from '#lib/components/MediaCard.svelte';
	import MediaGrid from '#lib/components/MediaGrid.svelte';
	import SectionHeader from '#lib/components/SectionHeader.svelte';
	import TrackList from '#lib/components/TrackList.svelte';
	import { playContainer } from '#lib/client/actions.ts';
	import type { PageData } from './$types';
	import Rise from '#lib/components/Rise.svelte';

	let { data }: { data: PageData } = $props();

	/** Typing waits this long after the last key, as the artists filter does. */
	const DEBOUNCE_MS = 280;

	let value = $state(untrack(() => data.query));
	let input = $state<HTMLInputElement | null>(null);
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** The query this field last sent; its results arriving must not rewrite the field. */
	let sent = untrack(() => data.query);

	// Back/forward navigation or a link changes the query without touching the
	// field. Results for what was typed here leave the field alone: it may have
	// moved on while they loaded, and writing the older query back would drop
	// what was typed since.
	$effect(() => {
		if (data.query === sent) return;
		clearTimer();
		value = sent = data.query;
	});

	// Leaving the page drops a pending search so it cannot pull the next page back here.
	$effect(() => () => clearTimer());

	/** Typed but not yet answered: the results on screen are for an older query. */
	const searching = $derived(value.trim().length >= 2 && value.trim() !== data.query);

	$effect(() => {
		input?.focus();
	});

	function clearTimer() {
		if (!timer) return;
		clearTimeout(timer);
		timer = null;
	}

	/**
	 * Debounced, so typing does not send a request per character, and pushed
	 * through the URL, so back/forward move between searches. A newer query
	 * supersedes a navigation still in flight.
	 */
	function send(query: string) {
		clearTimer();
		const next = query.trim();
		if (next === sent) return;
		sent = next;
		const target = next ? `/search?q=${encodeURIComponent(next)}` : '/search';
		void goto(target, { reset: false, replace: true });
	}

	function onInput() {
		clearTimer();
		const next = value;
		timer = setTimeout(() => send(next), DEBOUNCE_MS);
	}

	function onKeydown(event: KeyboardEvent) {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		send(value);
	}

	const { songs, albums, artists } = $derived(data.results);
	const nothing = $derived(
		data.searched && songs.length === 0 && albums.length === 0 && artists.length === 0
	);
</script>

<svelte:head>
	<title>{data.query ? `${data.query} · Search` : 'Search'} · Heddohon</title>
</svelte:head>

<div class="page">
	<h1 class="hh-visually-hidden">Search</h1>
	<div class="searchbox">
		<Icon name="search" size={19} />
		<input
			bind:this={input}
			bind:value
			oninput={onInput}
			onkeydown={onKeydown}
			type="search"
			placeholder="Search albums, artists and tracks"
			aria-label="Search your library"
			autocomplete="off"
			spellcheck="false"
		/>
		{#if searching}
			<span class="spinner" role="status" aria-label="Searching"><Busy /></span>
		{/if}
	</div>

	{#if !data.searched}
		<!-- Somewhere to go before anything is typed. Streamed; see the loader. -->
		{#await data.genres then genres}
			{#if genres.length > 0}
				<section>
					<SectionHeader title="Browse by genre" href="/genres" />
					<Rise>
						<div class="genres">
							{#each genres as genre (genre.id)}
								<a class="genre hh-glass" href="/genres/{encodeURIComponent(genre.id)}">
									<span class="genre-name">{genre.name}</span>
									<span class="genre-count hh-numeric hh-muted">
										{genre.albumCount} {genre.albumCount === 1 ? 'album' : 'albums'}
									</span>
								</a>
							{/each}
						</div>
					</Rise>
				</section>
			{/if}
		{/await}
	{:else if nothing}
		<p class="hint hh-muted">Nothing matched “{data.query}”.</p>
	{:else}
		{#if artists.length > 0}
			<section>
				<SectionHeader title="Artists" />
				<MediaGrid density="compact">
					{#each artists as artist (artist.id)}
						<MediaCard
							href="/artists/{artist.id}"
							title={artist.name}
							subtitle={artist.albumCount ? `${artist.albumCount} albums` : null}
							coverArt={artist.coverArt}
							portrait
						/>
					{/each}
				</MediaGrid>
			</section>
		{/if}

		{#if albums.length > 0}
			<section>
				<SectionHeader title="Albums" />
				<MediaGrid density={data.settings.gridSize}>
					{#each albums as album (album.id)}
						<MediaCard
							href="/albums/{album.id}"
							title={albumTitle(album)}
							subtitle={[album.artist, album.year].filter(Boolean).join(' · ')}
							coverArt={album.coverArt}
					transitionId={album.id}
					album={album}
							onplay={() => playContainer('album', album.id)}
						/>
					{/each}
				</MediaGrid>
			</section>
		{/if}

		{#if songs.length > 0}
			<section>
				<SectionHeader title="Tracks" />
				<TrackList {songs} variant="artwork" showAlbum />
			</section>
		{/if}
	{/if}
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-6);
		max-width: var(--grid-max);
	}

	.searchbox {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: 0.75rem 1.1rem;
		background: var(--field-face);
		-webkit-backdrop-filter: var(--field-blur);
		backdrop-filter: var(--field-blur);
		border: 1px solid var(--field-edge);
		/* The search field has the largest radius in the app. */
		border-radius: var(--r-xl);
		color: var(--text-faint);
		transition: border-color var(--transition);
		max-width: 44rem;
	}

	.searchbox:focus-within {
		border-color: var(--accent);
		color: var(--accent);
	}

	.searchbox input {
		flex: 1;
		min-width: 0;
		background: none;
		border: none;
		outline: none;
		color: var(--text-strong);
		font-size: 1.0625rem;
	}

	.searchbox input::placeholder {
		color: var(--text-faint);
	}

	/* Chrome draws its own clear button; it clashes with the field's chrome. */
	.searchbox input::-webkit-search-cancel-button {
		appearance: none;
	}

	/* The same ring the play button turns while a track buffers. */
	.spinner {
		display: grid;
		place-items: center;
	}


	@media (prefers-reduced-motion: reduce) {
	}

	/*
	 * The genres before a search, two across on a phone and as many as fit
	 * wider. Glass like the Library page's doors, with the name set large, as
	 * the genres page sets its largest.
	 */
	.genres {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 10rem), 1fr));
		gap: var(--space-2);
	}

	.genre {
		display: grid;
		align-content: space-between;
		gap: var(--space-3);
		min-height: 5.5rem;
		padding: var(--space-3) var(--space-4);
		border-radius: var(--r-lg);
		transition: scale var(--dur-press) var(--ease-out);
	}

	.genre:active {
		scale: 0.97;
	}

	.genre-name {
		font-family: var(--font-display);
		font-size: 1.125rem;
		font-weight: 600;
		line-height: 1.15;
		color: var(--text-strong);
		text-shadow: var(--text-shade);
		overflow-wrap: anywhere;
	}

	.genre:hover .genre-name {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	.genre-count {
		font-size: 0.75rem;
	}

	.hint {
		padding: var(--space-6) 0;
	}

</style>
