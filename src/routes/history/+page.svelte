<script lang="ts">
	import ListeningTabs from '#lib/components/ListeningTabs.svelte';
	import ListHeader from '#lib/components/ListHeader.svelte';
	import Pager from '#lib/components/Pager.svelte';
	import TrackList from '#lib/components/TrackList.svelte';
	import type { Song } from '#lib/types.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	/** Plays grouped by the day they were played on, in this browser's time zone. */
	const days = $derived.by(() => {
		const groups: { key: string; label: string; songs: Song[] }[] = [];
		const today = new Date();
		const yesterday = new Date(today);
		yesterday.setDate(today.getDate() - 1);
		for (const { song, playedAt } of data.plays) {
			const day = new Date(playedAt);
			const key = day.toDateString();
			let group = groups.at(-1);
			if (group?.key !== key) {
				const label =
					key === today.toDateString()
						? 'Today'
						: key === yesterday.toDateString()
							? 'Yesterday'
							: day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
				groups.push((group = { key, label, songs: [] }));
			}
			group.songs.push(song);
		}
		return groups;
	});
</script>

<svelte:head>
	<title>Recently played · Heddohon</title>
</svelte:head>

<div class="page">
	<ListHeader
		title="Recently played"
		subtitle={`${data.page.total.toLocaleString()} play${data.page.total === 1 ? '' : 's'}${
			data.historyDays === 365 ? ' in the last year' : data.historyDays === 90 ? ' in the last 90 days' : ''
		}`}
	>
		{#snippet toolbar()}
			<ListeningTabs />
		{/snippet}
	</ListHeader>

	{#each days as day (day.key)}
		<section aria-label={day.label}>
			<h2 class="day hh-eyebrow">{day.label}</h2>
			<TrackList songs={day.songs} variant="artwork" showAlbum />
		</section>
	{:else}
		<p class="empty hh-muted">Nothing yet</p>
	{/each}

	<Pager
		page={data.page.page}
		pageCount={data.page.pageCount}
		total={data.page.total}
		hasPrevious={data.page.hasPrevious}
		hasNext={data.page.hasNext}
		href={(target) => `/history?page=${target}`}
		label="History pages"
		noun="plays"
	/>
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-5);
		max-width: var(--grid-max);
	}

	.day {
		margin: 0 0 var(--space-2);
	}

	.empty {
		padding: var(--space-7);
		text-align: center;
	}
</style>
