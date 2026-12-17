<script lang="ts">
	/**
	 * The desktop app's Downloads tab. Unlike the separate offline view, this
	 * page keeps the rail and the app's player: playing a downloaded collection
	 * hands its local `heddohon-media://` tracks to `player`.
	 */
	import { onMount } from 'svelte';
	import Icon from '#lib/components/Icon.svelte';
	import RubberSegment from '#lib/components/bits/RubberSegment.svelte';
	import { downloads, type DesktopDownload } from '#lib/client/downloads.svelte.ts';
	import { offline, songsOf, type OfflineCollection, type OfflineJob } from '#lib/client/offline.svelte.ts';
	import { player } from '#lib/client/player.svelte.ts';
	import { formatBytes } from '#lib/client/format.ts';

	const KINDS = [
		{ id: 'album', label: 'Albums' },
		{ id: 'playlist', label: 'Playlists' },
		{ id: 'track', label: 'Singles' }
	] as const;
	type Kind = (typeof KINDS)[number]['id'];

	let selectedKind = $state<Kind>('album');
	let pickedKind = $state(false);
	let problem = $state<string | null>(null);
	let reconnecting = $state(false);

	const music = $derived(offline.state);
	const fileState = $derived(downloads.state);
	const counts = $derived.by(() => {
		const found: Record<Kind, number> = { album: 0, playlist: 0, track: 0 };
		for (const collection of music.collections) found[collection.kind] += 1;
		return found;
	});
	const shownKind = $derived<Kind>(
		pickedKind && counts[selectedKind] > 0 ? selectedKind : (KINDS.find((kind) => counts[kind.id] > 0)?.id ?? 'album')
	);
	const visible = $derived(music.collections.filter((collection) => collection.kind === shownKind));
	const tabs = $derived(KINDS.map((kind) => ({ value: kind.id, label: `${kind.label} (${counts[kind.id]})` })));
	const kindLabel = $derived(KINDS.find((kind) => kind.id === shownKind)?.label.toLowerCase() ?? '');

	function size(bytes: number) {
		return bytes > 0 ? formatBytes(bytes) : '0 KB';
	}

	function qualityLabel(collection: OfflineCollection) {
		if (!collection.quality) return 'Original';
		return `${collection.quality.codec.toUpperCase()} ${collection.quality.bitrateKbps} kbps`;
	}

	function jobStatus(job: OfflineJob) {
		if (job.state === 'error') return job.error || 'Failed';
		if (job.state === 'done') return 'Downloaded';
		return `${job.done} of ${job.total} tracks`;
	}

	function fileStatus(item: DesktopDownload) {
		if (item.state === 'progressing') {
			const percent = item.total > 0 ? Math.min(100, Math.floor((item.received / item.total) * 100)) : null;
			return percent === null ? size(item.received) : `${percent}% of ${size(item.total)}`;
		}
		if (item.state === 'completed') return 'Completed';
		if (item.state === 'cancelled') return 'Cancelled';
		if (item.state === 'missing') return 'File moved or deleted';
		return item.error || 'Failed';
	}

	function say(message: string | null) {
		problem = message;
	}

	function play(collection: OfflineCollection, start = 0) {
		say(null);
		const songs = songsOf(collection);
		if (songs.length === 0) {
			say('That download has no playable tracks.');
			return;
		}
		void player.playNow(songs, start);
	}

	function remove(collection: OfflineCollection) {
		say(null);
		void offline.remove(collection.id).then((result) => {
			if (result?.error) {
				say(result.error);
				return;
			}
			const sources = new Set(collection.songs.map((song) => song.src));
			const positions = player.queue
				.map((song, index) => (song.offline && sources.has(song.offline.src) ? index : -1))
				.filter((index) => index >= 0);
			if (positions.length > 0) player.removeMany(positions);
		});
	}

	function cancelJob(job: OfflineJob) {
		say(null);
		void offline.cancel(job.id);
	}

	function cancelFile(item: DesktopDownload) {
		say(null);
		void downloads.cancel(item.id);
	}

	function openFile(item: DesktopDownload) {
		say(null);
		void downloads.open(item.id).then((result) => result?.error && say(result.error));
	}

	function revealFile(item: DesktopDownload) {
		say(null);
		void downloads.reveal(item.id).then((ok) => {
			if (ok === false) say('That file is no longer there.');
		});
	}

	function saveFileAs(item: DesktopDownload) {
		say(null);
		void downloads.saveAs(item.id).then((result) => result?.error && say(result.error));
	}

	function chooseFolder() {
		say(null);
		void downloads.chooseFolder();
	}

	function reconnect() {
		say(null);
		reconnecting = true;
		void offline.reconnect().then((ok) => {
			if (ok) return;
			reconnecting = false;
			say('No server is saved.');
		});
	}

	onMount(() => {
		void downloads.refresh();
		void offline.refresh();
	});
</script>

<svelte:head>
	<title>Downloads · Heddohon</title>
</svelte:head>

<div class="page">
	<header class="head">
		<h1 class="hh-display">Downloads</h1>
		<div class="head-actions">
			{#if offline.available && !offline.reachable}
				<button class="hh-button hh-button--primary" type="button" onclick={reconnect} disabled={reconnecting}>
					{reconnecting ? 'Reconnecting…' : 'Reconnect'}
				</button>
			{/if}
			{#if downloads.available}
				<button
					class="hh-button"
					type="button"
					onclick={chooseFolder}
					title={fileState.folder ? `Saved to ${fileState.folder}` : 'Choose where downloads are saved'}
				>
					<Icon name="folder" size={16} />
					Change folder…
				</button>
			{/if}
		</div>
	</header>

	{#if problem}
		<p class="alert" role="alert">{problem}</p>
	{/if}

	<section class="music" aria-labelledby="music-title">
		<div class="section-head">
			<h2 id="music-title">Downloaded music</h2>
			{#if music.totalBytes > 0}<span class="hh-numeric hh-muted">{size(music.totalBytes)}</span>{/if}
		</div>

		{#if music.jobs.length > 0}
			<ul class="jobs" aria-label="Offline downloads">
				{#each music.jobs as job (job.id)}
					<li class="job">
						<div class="row-head">
							<span class="name">{job.title}</span>
							<span class="status hh-numeric" class:failed={job.state === 'error'}>{jobStatus(job)}</span>
						</div>
						{#if job.state === 'queued' || job.state === 'downloading'}
							<progress max={Math.max(1, job.total)} value={job.done} aria-label="Download {job.title}"></progress>
							<div class="actions">
								<button class="hh-button" type="button" onclick={() => cancelJob(job)}>Cancel</button>
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}

		{#if music.collections.length === 0}
			<p class="empty hh-muted">No downloaded music yet.</p>
		{:else}
			<div class="kinds">
				<RubberSegment
					items={tabs}
					value={shownKind}
					onChange={(next) => {
						pickedKind = true;
						selectedKind = next as Kind;
					}}
					equalSlots={false}
					size="sm"
					radius={999}
					trackColor="var(--control-face)"
					thumbColor="var(--segment-thumb, var(--accent))"
					textColor="var(--text-muted-through)"
					activeTextColor="var(--segment-thumb-text, var(--accent-contrast))"
					aria-label="Downloaded music view"
					className="hh-segment"
				/>
			</div>

			{#if visible.length === 0}
				<p class="empty hh-muted">No {kindLabel} downloaded.</p>
			{:else}
				<ul class="collections">
					{#each visible as collection (collection.id)}
						<li class="collection">
							<div class="top">
								{#if collection.cover}
									<img class="cover" src={collection.cover} alt="" loading="lazy" />
								{:else}
									<span class="cover placeholder" aria-hidden="true"><Icon name="album" size={24} /></span>
								{/if}
								<div class="text">
									<span class="name">{collection.title}</span>
									<span class="sub hh-muted">{collection.subtitle || collection.kind}</span>
								</div>
								<div class="actions">
									<button class="hh-button hh-button--primary" type="button" onclick={() => play(collection)}>
										<Icon name="play" size={14} />
										Play
									</button>
									<button class="hh-button" type="button" onclick={() => remove(collection)}>Remove</button>
								</div>
							</div>
							<span class="meta hh-numeric hh-muted">
								{collection.songs.length} track{collection.songs.length === 1 ? '' : 's'} · {size(collection.size)} · {qualityLabel(collection)}
							</span>
							{#if collection.songs.length > 1}
								<details>
									<summary class="hh-muted">Tracks ({collection.songs.length})</summary>
									<ol class="tracks">
										{#each collection.songs as song, at (song.id + ':' + at)}
											<li><button type="button" onclick={() => play(collection, at)}>{song.title}</button></li>
										{/each}
									</ol>
								</details>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</section>

	<section class="files" aria-labelledby="files-title">
		<div class="section-head">
			<h2 id="files-title">Files</h2>
		</div>

		{#if fileState.downloads.length === 0}
			<p class="empty hh-muted">No downloads yet.</p>
		{:else}
			<ul class="file-list" aria-live="polite">
				{#each fileState.downloads as item (item.id)}
					<li class="download">
						<div class="row-head">
							<span class="name">{item.name}</span>
							<span class="status hh-numeric" class:failed={item.state === 'failed'}>{fileStatus(item)}</span>
						</div>
						{#if item.state === 'progressing'}
							{#if item.total > 0}
								<progress
									max="100"
									value={Math.min(100, Math.floor((item.received / item.total) * 100))}
									aria-label="Download {item.name}"
								></progress>
							{:else}
								<progress max="100" aria-label="Download {item.name}"></progress>
							{/if}
						{/if}
						<div class="actions">
							{#if item.state === 'progressing'}
								<button class="hh-button" type="button" onclick={() => cancelFile(item)}>Cancel</button>
							{/if}
							{#if item.state === 'completed'}
								<button class="hh-button" type="button" onclick={() => openFile(item)}>Open</button>
								<button class="hh-button" type="button" onclick={() => revealFile(item)}>Show in folder</button>
								<button class="hh-button" type="button" onclick={() => saveFileAs(item)}>Save as…</button>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>

<style>
	.page {
		display: grid;
		gap: var(--space-5);
		max-width: var(--grid-max);
	}

	.head {
		display: flex;
		align-items: flex-end;
		justify-content: space-between;
		gap: var(--space-4);
		flex-wrap: wrap;
		padding-bottom: var(--space-4);
		border-bottom: 1px solid var(--border-hairline);
	}

	.head-actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.head-actions button:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.alert {
		margin: 0;
		padding: var(--space-2) var(--space-3);
		border-radius: var(--r-sm);
		font-size: 0.8125rem;
		background: color-mix(in srgb, var(--danger) 14%, var(--bg-surface));
		border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
		color: var(--text-strong);
		max-width: 34rem;
	}

	section {
		display: grid;
		gap: var(--space-3);
	}

	.section-head {
		display: flex;
		align-items: baseline;
		gap: var(--space-3);
	}

	.section-head h2 {
		margin: 0;
	}

	.empty {
		margin: 0;
	}

	.kinds {
		display: flex;
		flex-wrap: wrap;
	}

	.jobs,
	.collections,
	.file-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: var(--space-2);
	}

	.job,
	.download,
	.collection {
		display: grid;
		gap: var(--space-2);
		padding: var(--space-3);
		background: var(--bg-sunken);
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-md);
	}

	.row-head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-3);
	}

	.name {
		color: var(--text-strong);
		font-weight: 600;
		overflow-wrap: anywhere;
	}

	.sub {
		display: block;
		font-size: 0.8125rem;
	}

	.status,
	.meta {
		white-space: nowrap;
		font-size: 0.8125rem;
	}

	.status.failed {
		color: var(--danger);
	}

	progress {
		width: 100%;
		height: 6px;
		accent-color: var(--accent);
	}

	.actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.actions .hh-button {
		padding: 0.35rem 0.7rem;
		font-size: 0.8125rem;
	}

	.collection .top {
		display: grid;
		grid-template-columns: 4rem minmax(0, 1fr) auto;
		gap: var(--space-3);
		align-items: center;
	}

	.collection .cover {
		width: 4rem;
		height: 4rem;
		border-radius: var(--r-sm);
		object-fit: cover;
		background: var(--bg-raised);
		border: 1px solid var(--border-hairline);
	}

	.collection .placeholder {
		display: grid;
		place-items: center;
		color: var(--text-faint);
	}

	.collection .meta {
		padding-left: calc(4rem + var(--space-3));
	}

	.collection details {
		padding-left: calc(4rem + var(--space-3));
	}

	.collection summary {
		cursor: pointer;
		font-size: 0.8125rem;
	}

	.collection .tracks {
		margin: var(--space-2) 0 0;
		padding-left: var(--space-4);
		display: grid;
		gap: var(--space-1);
		color: var(--text-muted);
		font-size: 0.875rem;
	}

	.collection .tracks button {
		padding: 0.15rem 0;
		color: var(--text-default);
		text-align: left;
	}

	.collection .tracks button:hover,
	.collection .tracks button:focus-visible {
		color: var(--accent);
	}

	@media (max-width: 30rem) {
		.collection .top {
			grid-template-columns: 3rem minmax(0, 1fr);
		}

		.collection .cover {
			width: 3rem;
			height: 3rem;
		}

		.collection .top .actions {
			grid-column: 1 / -1;
		}

		.collection .meta,
		.collection details {
			padding-left: 0;
		}
	}

	/* Terminal draws no round controls: square, as its keys are. */
	:global([data-theme='terminal'] .hh-segment) {
		--rs-radius: 0px !important;
		--rs-thumb-radius: 0px !important;
	}
</style>
