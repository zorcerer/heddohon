<script lang="ts">
	/**
	 * The quality popup for a desktop offline download. Opened from an album,
	 * playlist or song's Download for offline action; the chosen quality is
	 * sent with that collection only and is not a playback setting.
	 */
	import { OFFLINE_BITRATES, OFFLINE_FORMATS, offline, type OfflineFormat, type OfflineQuality } from '#lib/client/offline.svelte.ts';
	import Icon from './Icon.svelte';

	let dialog = $state<HTMLDialogElement | null>(null);
	let format = $state<OfflineFormat>('original');
	let bitrate = $state('192');
	let seeded: string | null = null;

	const pending = $derived(offline.pending);

	$effect(() => {
		if (!dialog) return;
		if (pending && !dialog.open) dialog.showModal();
		else if (!pending && dialog.open) dialog.close();
	});

	$effect(() => {
		const current = pending;
		if (!current || current.key === seeded) return;
		seeded = current.key;
		format = current.defaultQuality?.codec ?? 'original';
		bitrate = String(current.defaultQuality?.bitrateKbps ?? 192);
	});

	function submit(event: SubmitEvent) {
		event.preventDefault();
		const quality: OfflineQuality | null = format === 'original' ? null : { codec: format, bitrateKbps: Number(bitrate) };
		void offline.confirm(quality);
	}
</script>

<dialog bind:this={dialog} onclose={() => offline.cancelPrompt()} class="offline-download hh-glass" aria-labelledby="offline-download-title">
	{#if pending}
		<form onsubmit={submit}>
			<header>
				<div>
					<h2 id="offline-download-title">Download for offline</h2>
					<p class="hh-truncate hh-muted">{pending.title}{#if pending.subtitle} · {pending.subtitle}{/if}</p>
				</div>
				<button class="close" type="button" onclick={() => offline.cancelPrompt()} aria-label="Close">
					<Icon name="close" size={18} />
				</button>
			</header>

			<div class="choices">
				<label class="field">
					<span class="hh-eyebrow">Format</span>
					<select class="hh-input" bind:value={format}>
						{#each OFFLINE_FORMATS as option (option.value)}
							<option value={option.value}>{option.label}</option>
						{/each}
					</select>
				</label>
				{#if format !== 'original'}
					<label class="field">
						<span class="hh-eyebrow">Bitrate</span>
						<select class="hh-input" bind:value={bitrate}>
							{#each OFFLINE_BITRATES as value (value)}
								<option value={String(value)}>{value} kbps</option>
							{/each}
						</select>
					</label>
				{/if}
			</div>

			<footer>
				<button class="hh-button" type="button" onclick={() => offline.cancelPrompt()}>Cancel</button>
				<button class="hh-button hh-button--primary" type="submit">
					<Icon name="download" size={16} />
					Download
				</button>
			</footer>
		</form>
	{/if}
</dialog>

<style>
	.offline-download {
		width: min(24rem, calc(100vw - 2rem));
		padding: 0;
		border: 1px solid var(--glass-edge);
		border-radius: var(--r-lg);
		color: var(--text-default);
		box-shadow: var(--shadow-high);
	}

	.offline-download::backdrop {
		background: rgb(0 0 0 / 0.45);
		backdrop-filter: blur(2px);
	}

	header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-3);
		padding: var(--space-4) var(--space-4) var(--space-3);
		border-bottom: 1px solid var(--border-hairline);
	}

	h2 {
		margin: 0.15rem 0 0;
		font-size: 1.15rem;
	}

	header p {
		margin: 0.25rem 0 0;
		max-width: 18rem;
		font-size: 0.8125rem;
	}

	.close {
		display: grid;
		place-items: center;
		padding: 0.3rem;
		border-radius: var(--r-sm);
		color: var(--text-faint);
		transition:
			color var(--transition),
			background var(--transition);
	}

	.close:hover,
	.close:focus-visible {
		color: var(--glow-color);
	}

	.choices {
		display: grid;
		gap: var(--space-3);
		padding: var(--space-4);
	}

	.field {
		display: grid;
		gap: var(--space-1);
	}

	.field select {
		width: 100%;
	}

	footer {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-2);
		padding: var(--space-3) var(--space-4) var(--space-4);
	}
</style>
