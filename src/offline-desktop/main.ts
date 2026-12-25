/** The desktop app's offline Downloads page, built from the app's own layout and player. */
import { mount } from 'svelte';
import OfflineApp from './OfflineApp.svelte';
import { page } from '$app/state';

type Bridge = { state(): Promise<{ account: { id: string; backend: string; username: string | null; label: string | null } | null } | null> };
const bridge = (window as { heddohonOffline?: Bridge }).heddohonOffline;
const offlineState = await bridge?.state?.().catch(() => null);
if (offlineState?.account) {
	const data = page.data as Record<string, unknown>;
	data.account = { ...offlineState.account, username: offlineState.account.username ?? '', remoteUserId: null, deviceEpoch: 0 };
	data.serverLabel = offlineState.account.label ?? '';
}

// Only the Downloads view exists offline; links to the served app stay put.
document.addEventListener(
	'click',
	(event) => {
		const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
		if (!link) return;
		const href = link.getAttribute('href') ?? '';
		if (href === '' || href.startsWith('/')) {
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	},
	true
);

mount(OfflineApp, { target: document.getElementById('app')! });
