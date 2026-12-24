<script lang="ts">
	/**
	 * The keyboard shortcuts, opened with `?` or from the quick search panel.
	 * Mounted once in the root layout; `client/quick-open.svelte.ts` holds the
	 * state.
	 */
	import { shortcutSheet } from '#lib/client/quick-open.svelte.ts';
	import Icon from './Icon.svelte';

	let dialog = $state<HTMLDialogElement | null>(null);

	const GROUPS = [
		{
			title: 'Playback',
			keys: [
				['Space', 'Play or pause'],
				['Shift + ←', 'Previous track'],
				['Shift + →', 'Next track'],
				['Q', 'Show or hide the queue'],
				['L', 'Show or hide the lyrics'],
				['M', 'Mute or unmute']
			]
		},
		{
			title: 'Find and go',
			keys: [
				['Ctrl / ⌘ + K', 'Search and commands'],
				['/', 'Search the library'],
				[':', 'Commands'],
				['?', 'This list']
			]
		},
		{
			title: 'Lists and menus',
			keys: [
				['Enter', 'Play the focused track'],
				['Shift + ↑ / ↓', 'Pick rows'],
				['Ctrl / ⌘ + A', 'Pick the whole list'],
				['Menu key / Shift + F10', 'Open the row or card menu'],
				['Esc', 'Close the top layer']
			]
		}
	];

	$effect(() => {
		if (!dialog) return;
		if (shortcutSheet.open && !dialog.open) dialog.showModal();
		else if (!shortcutSheet.open && dialog.open) dialog.close();
	});
</script>

<dialog
	bind:this={dialog}
	class="shortcuts hh-glass"
	aria-labelledby="shortcuts-title"
	onclose={() => shortcutSheet.hide()}
	oncancel={(event) => {
		event.preventDefault();
		shortcutSheet.hide();
	}}
>
	<header>
		<h2 id="shortcuts-title">Keyboard shortcuts</h2>
		<button class="close" type="button" onclick={() => shortcutSheet.hide()} aria-label="Close">
			<Icon name="close" size={18} />
		</button>
	</header>
	<div class="groups">
		{#each GROUPS as group (group.title)}
			<section>
				<h3 class="hh-eyebrow">{group.title}</h3>
				<dl>
					{#each group.keys as [keys, action] (action)}
						<div>
							<dt>{action}</dt>
							<dd><kbd>{keys}</kbd></dd>
						</div>
					{/each}
				</dl>
			</section>
		{/each}
	</div>
</dialog>

<style>
	.shortcuts {
		width: min(40rem, calc(100vw - 2rem));
		max-height: min(80vh, 36rem);
		padding: 0;
		border-radius: var(--r-xl);
	}

	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-4);
		padding: var(--space-4) var(--space-5);
		border-bottom: 1px solid var(--border-hairline);
	}

	h2 {
		margin: 0;
		font-size: 1.125rem;
	}

	.close {
		display: grid;
		place-items: center;
		width: 2rem;
		height: 2rem;
		border-radius: var(--r-sm);
		color: var(--text-muted);
	}

	.close:hover {
		color: var(--text-strong);
		background: var(--bg-hover);
	}

	.groups {
		display: grid;
		gap: var(--space-5);
		padding: var(--space-5);
		overflow-y: auto;
	}

	section h3 {
		margin: 0 0 var(--space-2);
	}

	dl {
		margin: 0;
		display: grid;
		gap: 0.45rem;
	}

	dl > div {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-4);
		padding-bottom: 0.4rem;
		border-bottom: 1px solid var(--border-hairline);
	}

	dl > div:last-child {
		border-bottom: none;
		padding-bottom: 0;
	}

	dt {
		color: var(--text-default);
	}

	dd {
		margin: 0;
		flex: none;
	}

	kbd {
		display: inline-block;
		padding: 0.1rem 0.45rem;
		border: 1px solid var(--border-hairline);
		border-radius: var(--r-sm);
		background: var(--bg-raised);
		color: var(--text-strong);
		font-family: var(--font-mono);
		font-size: 0.75rem;
	}

	:global([data-theme='terminal']) .shortcuts {
		background: var(--bg-surface);
		border: 1px solid var(--border-hairline);
	}
</style>
