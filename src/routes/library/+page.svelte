<script lang="ts">
	import { albumTitle } from '#lib/releases.ts';
	import { notices } from '#lib/client/notices.svelte.ts';
	import Icon from '#lib/components/Icon.svelte';
	import MediaCard from '#lib/components/MediaCard.svelte';
	import MediaShelf from '#lib/components/MediaShelf.svelte';
	import { playContainer } from '#lib/client/actions.ts';
	import type { PageData } from './$types';
	import Rise from '#lib/components/Rise.svelte';

	let { data }: { data: PageData } = $props();

	/*
	 * The hub for everything in the library, on wide screens and phones alike:
	 * the rail keeps one library destination and this page fans it out into
	 * Albums, Artists, Playlists, Genres, Folders and Radio. The rest is a list
	 * under them.
	 */
	const WAYS = $derived([
		{ href: '/albums', label: 'Albums', icon: 'album' as const },
		{ href: '/artists', label: 'Artists', icon: 'artist' as const },
		{ href: '/playlists', label: 'Playlists', icon: 'playlist' as const },
		{ href: '/genres', label: 'Genres', icon: 'genre' as const },
		// Unless the deployment has switched the folder view off (`HEDDOHON_FOLDERS`).
		...(data.folders === false ? [] : [{ href: '/folders', label: 'Folders', icon: 'folder' as const }]),
		// Where the music server keeps stations; see `radio.ts`.
		...(data.radio ? [{ href: '/radio', label: 'Radio', icon: 'radio' as const }] : [])
	]);

	const MORE = $derived([
		{ href: '/history', label: 'Recently played', icon: 'history' as const },
		...(data.profiles ? [{ href: '/people', label: 'People', icon: 'people' as const }] : []),
		{ href: '/stats', label: 'Your listening', icon: 'history' as const },
		{ href: '/screen', label: 'Living-room screen', icon: 'screen' as const },
		{ href: '/settings', label: 'Settings', icon: 'settings' as const }
	]);
</script>

<svelte:head>
	<title>Library · Heddohon</title>
</svelte:head>

<div class="page">
	<header>
		<h1>Library</h1>
	</header>

	<Rise>
		<nav class="ways" aria-label="Library">
			{#each WAYS as way (way.href)}
				<a class="way hh-glass" href={way.href}>
					<Icon name={way.icon} size={24} />
					<span class="name">{way.label}</span>
				</a>
			{/each}
		</nav>
	</Rise>

	<nav class="more hh-glass" aria-label="More">
		{#each MORE as row (row.href)}
			<a class="row" href={row.href}>
				<Icon name={row.icon} size={22} />
				<span class="name"
					>{row.label}{#if row.href === '/settings'}{#if notices.features.length > 0}<span class="dot" role="img" aria-label=", features to look at"></span>{:else if notices.analysisStopped}<span class="dot" role="img" aria-label=", sound analysis stopped"></span>{/if}{/if}</span
				>
				<Icon name="chevron-right" size={16} />
			</a>
		{/each}
	</nav>

	{#if data.recentlyAdded.length > 0}
		<MediaShelf title="Recently added" href="/albums?sort=recentlyAdded">
			{#each data.recentlyAdded as album (album.id)}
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

	{#if data.playlists.length > 0}
		<MediaShelf
			title="Playlists"
			href="/playlists"
			density="compact"
		>
			{#each data.playlists as playlist (playlist.id)}
				<MediaCard
					href="/playlists/{playlist.id}"
					title={playlist.name}
					subtitle={playlist.songCount ? `${playlist.songCount} tracks` : null}
					coverArt={playlist.coverArt}
					onplay={() => playContainer('playlist', playlist.id)}
				/>
			{/each}
		</MediaShelf>
	{/if}
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-5);
		max-width: 64rem;
	}

	header {
		display: grid;
		gap: var(--space-1);
	}

	/*
	 * The kinds of thing in the library, as small tiles: two across on a phone
	 * and three across wider, a lone last one taking the width. Each is a pane
	 * of the dock's glass, the glyph in the accent beside the name.
	 */
	.ways {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: var(--space-2);
	}

	.way:last-child:nth-child(odd) {
		grid-column: 1 / -1;
	}

	@media (min-width: 48rem) {
		.ways {
			grid-template-columns: repeat(3, minmax(0, 1fr));
		}

		.way:last-child:nth-child(odd) {
			grid-column: auto;
		}
	}

	.way {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		min-height: 4rem;
		padding: 0 var(--space-4);
		border-radius: var(--r-lg);
		color: var(--accent);
		transition: scale var(--dur-press) var(--ease-out);
	}

	.way:active {
		scale: 0.97;
	}

	.way .name {
		font-family: var(--font-display);
		font-size: 1rem;
		font-weight: 600;
	}

	/*
	 * The rest, as one grouped list: a glyph, the name and a chevron at the
	 * right-hand edge, with a hairline between rows that starts under the
	 * names, as iOS draws one.
	 */
	.more {
		display: grid;
		border-radius: var(--r-lg);
		overflow: hidden;
	}

	.row {
		position: relative;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		align-items: center;
		gap: var(--space-4);
		min-height: 3.125rem;
		padding: 0 var(--space-4);
		color: var(--accent);
	}

	.row:active {
		background: var(--bg-hover);
	}

	.row + .row::before {
		content: '';
		position: absolute;
		top: 0;
		right: 0;
		/* The padding, the glyph and the gap. */
		left: calc(var(--space-4) + 22px + var(--space-4));
		height: 1px;
		background: var(--border-hairline);
	}

	.row > :global(:last-child) {
		color: var(--text-faint);
	}

	.name {
		color: var(--text-strong);
		text-shadow: var(--text-shade);
	}

	.row .name {
		font-size: 1rem;
		font-weight: 500;
	}

	.way:hover .name,
	.row:hover .name {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	/* Features off and not yet seen, for an administrator; see notices.svelte.ts. */
	.dot {
		display: inline-block;
		margin-left: 0.5rem;
		vertical-align: 0.15em;
		width: 0.5rem;
		height: 0.5rem;
		border-radius: 50%;
		background: var(--accent);
	}

</style>
