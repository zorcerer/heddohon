<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto, refreshAll } from '$app/navigation';
	import { passkeyFailure, passkeysAvailable, usePasskey } from '#lib/client/webauthn.ts';
	import { onMount, untrack } from 'svelte';
	import { forgetSavedOutput } from '#lib/client/output.svelte.ts';
	import { page } from '$app/state';
	import { applyArtworkColor, holdArtworkColor, randomArtworkColor } from '#lib/client/artwork.ts';
	import { prefersReducedMotion } from '#lib/client/sleeve-transition.svelte.ts';
	import Icon from '#lib/components/Icon.svelte';
	import Logo from '#lib/components/Logo.svelte';
	import type { ActionData, PageData } from './$types';

	const SOURCE_URL = 'https://github.com/zorcerer/heddohon';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// Seeded once: after that the radio group owns the value.
	let selected = $state(untrack(() => form?.backend ?? data.servers[0]?.kind ?? 'subsonic'));
	let submitting = $state(false);

	/*
	 * Where this page is in its coming and going. It starts covered, which is
	 * what the server renders, so a fresh load fades up. Signing out is a form
	 * post, so it arrives here as a browser navigation and fades up too.
	 */
	let phase = $state<'arriving' | 'idle' | 'leaving'>('arriving');
	const leaving = $derived(phase === 'leaving');

	const selectedServer = $derived(data.servers.find((server) => server.kind === selected));

	/*
	 * Going out.
	 *
	 * The page blurs and fades before the navigation is applied, not across it.
	 * Across would be a view transition, and the root cross-fade is switched
	 * off in `app.css`: a glass surface painted from a snapshot has no backdrop
	 * to blur, which put black rectangles over the rail on iPadOS and Windows.
	 *
	 * So the dissolve finishes first, with the app underneath. The ambient
	 * field is not part of it: the app paints the same one, at the colour this
	 * page chose.
	 */
	const LEAVE_MS = 380;

	/**
	 * Opens the page the sign-in was for. SvelteKit 3's `goto` refuses an
	 * address that is no page of the app, where SvelteKit 2 loaded it whole; a
	 * `next` can be any path of this server, so such a one is loaded whole here.
	 */
	async function arrive(next: string | undefined): Promise<void> {
		const to = next ?? '/';
		await goto(to, { refreshAll: true }).catch(() => location.assign(to));
	}

	async function leave(): Promise<void> {
		phase = 'leaving';
		// The global motion rule reduces the animation to nothing, so there is
		// nothing to wait for.
		if (prefersReducedMotion()) return;
		await new Promise((resolve) => setTimeout(resolve, LEAVE_MS));
	}

	/*
	 * A different colour every time this page is opened.
	 *
	 * The app takes its colour from what is playing, written onto the document
	 * root as `--art-*`. Nothing plays here, so a hue is drawn. The ambient
	 * field, the crest and the accent on the button already read those
	 * properties.
	 *
	 * It goes on the document root: `--accent` is composed at `:root`, and a
	 * custom property inherits its substituted value. An override further down
	 * reaches the ambience and the glass, which compose their own hsl() where
	 * they are read, and misses every control.
	 *
	 * The root carries a 900ms transition on those properties, so the page
	 * blooms into its colour.
	 */
	onMount(() => {
		forgetSavedOutput();
		const root = document.documentElement;
		holdArtworkColor(root, randomArtworkColor());
		// What was written, which is not the hue drawn: the applier unwinds it so
		// the fade takes the short way round the wheel.
		const held = root.style.getPropertyValue('--art-h');

		return () => {
			// Back to frost on the way out, only if the room still shows this
			// page's colour. Signing in destroys this component and tints from the
			// restored queue's cover in the same update, in either order. If the
			// cover got there first, the colour on the root is a record's.
			if (root.style.getPropertyValue('--art-h') === held) applyArtworkColor(root, null);
		};
	});

	/*
	 * Quick Connect. The server starts the request and keeps its secret. This
	 * page holds only the code, and asks every 3 seconds whether it has been
	 * approved. Jellyfin expires a request after 10 minutes, and the page stops
	 * asking then.
	 */
	const POLL_MS = 3000;
	type QuickConnectView =
		| { step: 'idle' }
		| { step: 'starting' }
		| { step: 'waiting'; code: string }
		| { step: 'expired' }
		| { step: 'signed-in' };
	let quickConnect = $state<QuickConnectView>({ step: 'idle' });
	let quickConnectError = $state<string | null>(null);
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let expiryTimer: ReturnType<typeof setTimeout> | undefined;

	function stopPolling() {
		clearTimeout(pollTimer);
		clearTimeout(expiryTimer);
		pollTimer = expiryTimer = undefined;
	}

	$effect(() => stopPolling);

	async function startQuickConnect() {
		stopPolling();
		quickConnectError = null;
		quickConnect = { step: 'starting' };
		let body: { code?: string; expiresIn?: number; error?: string } | null = null;
		try {
			const response = await fetch('/login/quick-connect', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ backend: selected })
			});
			body = await response.json().catch(() => null);
			if (!response.ok || !body?.code) throw new Error(body?.error ?? '');
		} catch (err) {
			quickConnectError =
				(err instanceof Error && err.message) || 'Could not start Quick Connect. Try again shortly.';
			quickConnect = { step: 'idle' };
			return;
		}
		const code = body.code;
		quickConnect = { step: 'waiting', code };
		expiryTimer = setTimeout(
			() => {
				stopPolling();
				quickConnect = { step: 'expired' };
			},
			(body.expiresIn ?? 600) * 1000
		);
		pollTimer = setTimeout(() => poll(code), POLL_MS);
	}

	async function poll(code: string) {
		let body: { state?: string; next?: string } | null = null;
		try {
			const response = await fetch('/login/quick-connect/poll', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ code, next })
			});
			body = await response.json().catch(() => null);
		} catch {
			// A dropped request is asked again on the next tick.
		}
		// Cancelled or restarted while this request was out.
		if (quickConnect.step !== 'waiting' || quickConnect.code !== code) return;

		if (body?.state === 'signed-in') {
			stopPolling();
			quickConnect = { step: 'signed-in' };
			await leave();
			await arrive(body.next);
			return;
		}
		if (body?.state === 'expired') {
			stopPolling();
			quickConnect = { step: 'expired' };
			return;
		}
		if (body?.state === 'second-step') {
			// The account has a second factor: the page reloads its data and asks
			// for it, as after a password.
			stopPolling();
			quickConnect = { step: 'idle' };
			await refreshAll();
			return;
		}
		pollTimer = setTimeout(() => poll(code), POLL_MS);
	}

	function cancelQuickConnect() {
		stopPolling();
		quickConnect = { step: 'idle' };
		quickConnectError = null;
		// Drops the sealed request from this browser. Jellyfin expires its own copy.
		fetch('/login/quick-connect', { method: 'DELETE' }).catch(() => undefined);
	}

	/*
	 * Passkeys: as the second step after a password (`step`), or alone
	 * (`sign-in`). The server hands out a challenge, the browser asks the
	 * authenticator to sign it, and the server checks the answer and signs in.
	 * Offered only where both ends can: the browser has WebAuthn, and the
	 * server is on an address a passkey can be made for (`data.passkeys`).
	 */
	let canPasskey = $state(false);
	let passkeyBusy = $state(false);
	let passkeyError = $state<string | null>(null);
	/** A numeric keypad for the app's code; letters for a recovery code. */
	let recovery = $state(false);
	let stepBusy = $state(false);

	onMount(() => {
		canPasskey = passkeysAvailable();
	});

	async function signInWithPasskey(purpose: 'step' | 'sign-in') {
		passkeyBusy = true;
		passkeyError = null;
		const post = (body: unknown) =>
			fetch('/login/passkey', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify(body)
			});
		try {
			const asked = await post({ action: 'options', for: purpose });
			const options = await asked.json().catch(() => null);
			if (!asked.ok) throw new Error(options?.error ?? 'Passkeys are not available here.');
			const credential = await usePasskey(options);
			const answered = await post({ action: 'verify', for: purpose, credential, next });
			const body = await answered.json().catch(() => null);
			if (!answered.ok || body?.state !== 'signed-in') {
				if (body?.restart) await refreshAll();
				throw new Error(body?.error ?? 'The passkey was not accepted.');
			}
			await leave();
			await arrive(body.next);
		} catch (err) {
			passkeyError = passkeyFailure(err);
		} finally {
			passkeyBusy = false;
		}
	}

	// The page the user was trying to reach before being redirected here. Parsed
	// against a throwaway origin and kept only if it stayed there: a prefix test
	// admits `/\evil.example`, which the URL parser resolves to `evil.example`.
	// The server checks it again, the same way, on submit.
	const next = $derived.by(() => {
		const raw = page.url.searchParams.get('next');
		if (!raw) return '/';
		try {
			const url = new URL(raw, 'http://heddohon.invalid');
			if (url.origin !== 'http://heddohon.invalid') return '/';
			// `/.//evil.example` stays on the origin and parses to `//evil.example`.
			if (url.pathname.startsWith('//')) return '/';
			return `${url.pathname}${url.search}${url.hash}`;
		} catch {
			return '/';
		}
	});
</script>

<svelte:head>
	<title>Sign in · {data.appName}</title>
</svelte:head>

<!--
	The layout renders the login page bare, so the ambient field is painted
	here. It reads the same `--art-*`, which this page draws a hue for on mount.
-->
<div class="hh-ambience" aria-hidden="true"></div>

<!--
	The crest at the size of the page, where the panel covers most of it.

	It gives the glass a subject. Elsewhere a pane is translucent over artwork.
	The login page has none, so the panel blurred an even wash. A shape with
	edges behind the panel is what the blur needs.
-->
{#if phase !== 'idle'}
	<!--
		The veil. It repeats the page's own ground, so fading it out reveals the
		crest and the panel over a field that never moved.

		It carries the whole opacity change, both ways. The panel is glass, and
		an ancestor below opacity 1 is a backdrop root, as a filter is: fading
		the stage would strip the pane's blur and its brightness(0.5) on the
		first frame and return them on the last. A sibling over the top leaves
		every surface under it at opacity 1.
	-->
	<div
		class="veil hh-ambience"
		class:closing={leaving}
		aria-hidden="true"
		onanimationend={() => {
			if (phase === 'arriving') phase = 'idle';
		}}
	></div>
{/if}

<div class="crest-field" class:leaving aria-hidden="true">
	<Logo size={640} />
</div>

<main class="stage">
	<!-- The class goes on the column and not on the stage: the stage is the
	     panel's ancestor, and a filter there would form a backdrop root. This
	     column holds no glass. -->
	<aside class="intro" class:leaving>
		<!-- Crest and name as one lockup. Stacked, the mark read as an
		     illustration above a heading. -->
		<div class="lockup">
			<Logo size={52} />
			<h1 class="wordmark">{data.appName}</h1>
		</div>
	</aside>

	<div class="panel hh-glass hh-float">
		<header>
			<h2>Sign in{data.servers.length === 1 ? ` to ${data.servers[0].label}` : ''}</h2>
		</header>

		{#if quickConnectError ?? passkeyError ?? form?.error ?? data.oidcProblem}
			<p class="alert" role="alert">{quickConnectError ?? passkeyError ?? form?.error ?? data.oidcProblem}</p>
		{/if}

		{#if data.step}
			<!-- The music server accepted the sign-in; the account has a second
			     factor. The code posts to the same action as the password. -->
			<section class="second-step" aria-live="polite">
				<form
					method="POST"
					use:enhance={() => {
						stepBusy = true;
						return async ({ result, update }) => {
							if (result.type === 'redirect') await leave();
							await update();
							stepBusy = false;
						};
					}}
				>
					<label class="field">
						<span class="hh-eyebrow label">{data.step.totp && !recovery ? 'Code from your app' : 'Recovery code'}</span>
						<!-- svelte-ignore a11y_autofocus -->
						<input
							class="hh-input code-input"
							name="code"
							autocomplete="one-time-code"
							inputmode={data.step.totp && !recovery ? 'numeric' : 'text'}
							maxlength="64"
							required
							autofocus
							autocapitalize="none"
							spellcheck="false"
						/>
					</label>
					<input type="hidden" name="next" value={next} />
					<button class="hh-button hh-button--primary submit" class:busy={stepBusy} type="submit" disabled={stepBusy}>
						{stepBusy ? 'Checking…' : 'Verify'}
					</button>
				</form>

				{#if data.step.passkey && canPasskey}
					<div class="divider" aria-hidden="true"><span class="hh-eyebrow">or</span></div>
					<button
						class="hh-button quick"
						class:busy={passkeyBusy}
						type="button"
						onclick={() => signInWithPasskey('step')}
						disabled={passkeyBusy || stepBusy}
					>
						{passkeyBusy ? 'Waiting for your passkey…' : 'Use a passkey'}
					</button>
				{/if}

				<div class="step-links">
					{#if data.step.totp}
						<button class="hh-button hh-button--ghost" type="button" onclick={() => (recovery = !recovery)}>
							{recovery ? 'Use the app’s code' : 'Use a recovery code'}
						</button>
					{/if}
					<form method="POST" use:enhance={() => async ({ update }) => update()}>
						<input type="hidden" name="cancel" value="1" />
						<button class="hh-button hh-button--ghost" type="submit">Start again</button>
					</form>
				</div>
			</section>
		{:else if quickConnect.step === 'idle' || quickConnect.step === 'starting'}
			<form
				method="POST"
				use:enhance={() => {
					submitting = true;
					return async ({ result, update }) => {
						// Only a redirect is leaving. A failed sign-in stays on this page
						// with an error to show.
						if (result.type === 'redirect') await leave();
						await update({ reset: false });
						submitting = false;
					};
				}}
			>
				{#if data.servers.length > 1}
					<fieldset class="servers">
						<legend class="hh-eyebrow">Music server</legend>
						{#each data.servers as server (server.kind)}
							<label class="server" class:selected={selected === server.kind}>
								<input
									type="radio"
									name="backend"
									value={server.kind}
									bind:group={selected}
									class="hh-visually-hidden"
								/>
								<span class="server-name">{server.label}</span>
							</label>
						{/each}
					</fieldset>
				{:else if data.servers.length === 1}
					<!-- The server is named in the panel header, so this only carries
					     the value. -->
					<input type="hidden" name="backend" value={data.servers[0].kind} />
				{/if}

				<!-- The server's answer is the field's default, not its `value`: Svelte
				     sets a `value` as the page hydrates, over what was typed while
				     its code ran, which on a slow phone emptied the field. -->
				<label class="field">
					<span class="hh-eyebrow label">Username</span>
					<input
						class="hh-input"
						name="username"
						autocomplete="username"
						required
						autocapitalize="none"
						spellcheck="false"
						defaultValue={form?.username ?? ''}
					/>
				</label>

				<label class="field">
					<span class="hh-eyebrow label">Password</span>
					<input
						class="hh-input"
						type="password"
						name="password"
						autocomplete="current-password"
						required
					/>
				</label>

				<input type="hidden" name="next" value={next} />

				<button
					class="hh-button hh-button--primary submit"
					class:busy={submitting}
					type="submit"
					disabled={submitting}
				>
					{submitting ? 'Checking with the server…' : 'Sign in'}
				</button>
			</form>

			{#if selectedServer?.quickConnect}
				<div class="divider" aria-hidden="true"><span class="hh-eyebrow">or</span></div>
				<button
					class="hh-button quick"
					class:busy={quickConnect.step === 'starting'}
					type="button"
					onclick={startQuickConnect}
					disabled={quickConnect.step === 'starting' || submitting}
				>
					{quickConnect.step === 'starting' ? 'Asking the server for a code…' : 'Sign in with Quick Connect'}
				</button>
			{/if}

			{#if data.passkeys && canPasskey}
				{#if !selectedServer?.quickConnect}
					<div class="divider" aria-hidden="true"><span class="hh-eyebrow">or</span></div>
				{/if}
				<button
					class="hh-button quick passkey"
					class:busy={passkeyBusy}
					type="button"
					onclick={() => signInWithPasskey('sign-in')}
					disabled={passkeyBusy || submitting}
				>
					{passkeyBusy ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
				</button>
			{/if}

			{#if data.oidc}
				{#if !selectedServer?.quickConnect && !(data.passkeys && canPasskey)}
					<div class="divider" aria-hidden="true"><span class="hh-eyebrow">or</span></div>
				{/if}
				<!-- A link, not a form: see `routes/login/oidc`. A full navigation, since it
				     goes on to the provider's site. -->
				<a class="hh-button quick oidc" href="/login/oidc?next={encodeURIComponent(next)}" data-sveltekit-reload>
					Sign in with {data.oidc}
				</a>
			{/if}
		{:else}
			<section class="quick-connect" aria-live="polite">
				{#if quickConnect.step === 'waiting'}
					<span class="hh-eyebrow">Quick Connect code for {selectedServer?.label ?? 'Jellyfin'}</span>
					<p class="code">{quickConnect.code}</p>
				{:else if quickConnect.step === 'expired'}
					<p class="alert" role="alert">The code expired before it was approved.</p>
					<button class="hh-button hh-button--primary submit" type="button" onclick={startQuickConnect}>
						Get a new code
					</button>
				{:else}
					<p class="hh-muted note">Signed in. Opening your library…</p>
				{/if}
				{#if quickConnect.step !== 'signed-in'}
					<button class="hh-button hh-button--ghost" type="button" onclick={cancelQuickConnect}>
						Use a password instead
					</button>
				{/if}
			</section>
		{/if}

		{#if data.hint}
			<footer>
				<p class="hh-muted note">{data.hint}</p>
			</footer>
		{/if}
	</div>

	<footer class="colophon">
		<!-- `noreferrer` as well as `noopener`: the referrer would carry the
		     `next` query parameter, which names a page inside this deployment,
		     to a third party. -->
		<a class="source" href={SOURCE_URL} target="_blank" rel="noopener noreferrer">
			<Icon name="github" size={18} />
			<span>Source on GitHub</span>
		</a>
	</footer>
</main>

<style>
	/*
	 * Two columns at rest: what the app is on the left, the way into it on the
	 * right, so the panel holds only the controls.
	 *
	 * Both tracks are capped, not fractional. A form field wider than about
	 * 26rem is harder to read back, and the stage is centred in what is left.
	 */
	.stage {
		position: relative;
		z-index: 1;
		min-height: 100vh;
		display: grid;
		align-content: center;
		justify-content: center;
		gap: var(--space-6) var(--space-7);
		padding: var(--space-6) var(--space-5);
		padding-top: var(--bare-top);
		grid-template-columns: minmax(0, 23rem) minmax(0, 25rem);
		grid-template-areas:
			'intro panel'
			'. colophon';
	}

	/*
	 * Fixed, and centred on the right-hand column, so the crest's edges (the
	 * ring, the band and the two earcups) fall across the panel.
	 *
	 * Faint enough to read as a watermark, at the level where it is still
	 * legible through the panel: the pane carries a brightness multiplier as
	 * well as the blur.
	 */
	/*
	 * The dissolve on the way to the app.
	 *
	 * The blur goes on what is behind the glass, not on an ancestor of it.
	 * `filter` on an ancestor makes it the backdrop root, so the panel would
	 * stop sampling the crest and the ambient field when the animation started:
	 * it loses its brightness(0.5), and the crest shows in focus through 48% of
	 * transparent fill for the first frame. Softening the backdrop reaches the
	 * same picture, since `backdrop-filter` samples what the crest layer has
	 * become.
	 *
	 * Nothing here uses a transform. The panel carries a `backdrop-filter`, and
	 * the pair has caused compositing artefacts on iOS, which is also why
	 * `.hh-button:active` changes its surface instead of scaling.
	 */
	/*
	 * Resting at 0 and animated from 1, both ways, so a browser that never runs
	 * the animation is not left under an opaque sheet. The z-index has to
	 * outrank `.hh-ambience`, hence both classes.
	 */
	.veil.hh-ambience {
		z-index: 60;
		opacity: 0;
		animation: veil-out var(--dur-travel) var(--ease-out) forwards;
	}

	.veil.closing {
		animation: veil-in var(--dur-state) var(--ease-out) forwards;
	}

	@keyframes veil-out {
		from {
			opacity: 1;
		}
		to {
			opacity: 0;
		}
	}

	@keyframes veil-in {
		to {
			opacity: 1;
		}
	}

	/* The two layers that carry the blur. Neither holds glass. The panel is
	   softened by the crest going out of focus behind it, which its own
	   `backdrop-filter` samples. */
	.crest-field.leaving,
	.intro.leaving {
		animation: soften var(--dur-state) var(--ease-out) both;
	}

	@keyframes soften {
		to {
			filter: blur(16px);
		}
	}

	/* The wrapper is the viewport exactly, so the part of the crest past the
	   right-hand edge is clipped and adds no scroll. */
	.crest-field {
		position: fixed;
		inset: 0;
		z-index: 0;
		overflow: hidden;
		pointer-events: none;
		color: var(--accent);
		opacity: 0.14;
		/*
		 * Faded out before it reaches the left-hand column. The crest lifts the
		 * ground under it, and the muted text there depends on sitting close to
		 * its background, so a lighter ground costs it contrast. Behind the
		 * panel the pane is between the two.
		 */
		-webkit-mask-image: linear-gradient(to right, transparent 0%, #000 38%);
		mask-image: linear-gradient(to right, transparent 0%, #000 38%);
	}

	/*
	 * The component writes its width and height inline, from a pixel prop,
	 * which suits an icon and not a watermark measured against the viewport. An
	 * inline style is reachable from a stylesheet only with `!important`. The
	 * `size` in the markup is what the server renders before this applies.
	 */
	.crest-field :global(svg) {
		position: absolute;
		top: 50%;
		left: 68%;
		translate: -50% -50%;
		width: clamp(28rem, 62vw, 50rem) !important;
		height: auto !important;
	}

	/* On paper the mark is a dark shape on a pale ground, and the same opacity
	   reads heavier. */
	:global([data-theme='light']) .crest-field {
		opacity: 0.09;
	}

	.intro {
		grid-area: intro;
		align-self: center;
		display: grid;
		justify-items: start;
		gap: var(--space-4);
	}

	/* The crest takes the accent, the artwork hue. With no artwork here, that is
	   the idle tint from the tokens. */
	.lockup {
		display: flex;
		align-items: center;
		gap: var(--space-4);
		color: var(--accent);
	}

	.wordmark {
		margin: 0;
		font-family: var(--font-display);
		font-weight: var(--display-weight);
		letter-spacing: var(--display-tracking);
		font-size: clamp(2.5rem, 6vw, 3.5rem);
		line-height: 1;
		color: var(--text-strong);
	}

	/* The radius, the edge and the lift all come from `.hh-float`. */
	.panel {
		grid-area: panel;
		padding: var(--space-6);
	}

	header {
		margin-bottom: var(--space-5);
	}

	h2 {
		font-size: 1.375rem;
		margin: 0;
	}

	.alert {
		background: color-mix(in srgb, var(--danger) 14%, var(--bg-sunken));
		border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
		border-radius: var(--r-sm);
		padding: var(--space-3) var(--space-4);
		font-size: 0.875rem;
		color: var(--text-strong);
		margin: 0 0 var(--space-4);
	}

	form {
		display: grid;
		gap: var(--space-4);
	}

	.servers {
		border: none;
		padding: 0;
		margin: 0;
		display: grid;
		gap: var(--space-2);
	}

	.servers legend {
		margin-bottom: var(--space-2);
		padding: 0;
	}

	.server {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-3);
		padding: 0.625rem 0.875rem;
		border: 1px solid var(--field-edge);
		border-radius: var(--r-sm);
		background: var(--field-face);
		-webkit-backdrop-filter: var(--field-blur);
		backdrop-filter: var(--field-blur);
		cursor: pointer;
		transition:
			border-color var(--transition),
			background var(--transition);
	}

	.server:hover {
		border-color: var(--border-strong);
	}

	.server.selected {
		border-color: var(--accent);
		background: color-mix(in srgb, var(--accent) 10%, var(--bg-sunken));
	}

	.server-name {
		font-weight: 600;
		color: var(--text-strong);
	}

	.field {
		display: grid;
		gap: var(--space-2);
	}

	/*
	 * The label takes the room's colour while the field has the caret. The
	 * input's border goes to the accent on focus too, so the field reads as one
	 * object.
	 */
	.label {
		transition: color var(--transition);
	}

	.field:focus-within .label {
		color: var(--accent);
	}

	/*
	 * A ring that grows out of the border. Transitioning the spread from zero
	 * animates it, and at 20% of the accent it is a halo on the field.
	 *
	 * `box-shadow` and not `outline`: an outline is drawn outside the border box
	 * and would sit over the field below it in the grid.
	 */
	.field :global(.hh-input) {
		box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 20%, transparent);
		transition:
			border-color var(--transition),
			background var(--transition),
			box-shadow var(--transition);
	}

	.field :global(.hh-input:focus) {
		box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 20%, transparent);
	}

	.submit {
		margin-top: var(--space-2);
		padding: 0.7rem 1rem;
		border-radius: var(--r-md);
	}

	.submit:disabled {
		opacity: 0.65;
		cursor: progress;
	}

	/*
	 * Waiting on the server: an indeterminate bar along the bottom edge, since
	 * the page does not know how long the upstream will take.
	 *
	 * Drawn on a pseudo-element, so what is animated is a plain opaque bar.
	 * Animating the button would put a transform on an element with a
	 * `backdrop-filter`, a pair that has caused artefacts on iOS.
	 */
	.busy {
		position: relative;
		overflow: hidden;
	}

	.busy::after {
		content: '';
		position: absolute;
		left: 0;
		bottom: 0;
		width: 40%;
		height: 2px;
		background: var(--accent);
		animation: sweep 1.15s cubic-bezier(0.65, 0, 0.35, 1) infinite;
	}

	/* On the primary button the bar sits on the accent, so it takes the label's
	   colour. */
	.hh-button--primary.busy::after {
		background: var(--accent-contrast);
		opacity: 0.6;
	}

	@keyframes sweep {
		from {
			transform: translateX(-100%);
		}
		to {
			transform: translateX(350%);
		}
	}

	.divider {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		margin: var(--space-4) 0;
	}

	.divider::before,
	.divider::after {
		content: '';
		flex: 1;
		border-top: 1px solid var(--border-hairline);
	}

	.quick {
		width: 100%;
		padding: 0.7rem 1rem;
		border-radius: var(--r-md);
	}

	.quick:disabled {
		opacity: 0.65;
		cursor: progress;
	}

	.quick-connect {
		display: grid;
		gap: var(--space-3);
	}

	.quick + .passkey,
	.quick + .oidc {
		margin-top: var(--space-2);
	}

	.second-step {
		display: grid;
		gap: var(--space-3);
	}

	.code-input {
		font-family: var(--font-mono);
		letter-spacing: 0.15em;
	}

	.step-links {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: var(--space-2);
	}

	.code {
		margin: 0;
		font-family: var(--font-mono);
		font-size: 2.25rem;
		font-weight: 600;
		letter-spacing: 0.2em;
		color: var(--text-strong);
		user-select: all;
	}

	footer {
		margin-top: var(--space-5);
		padding-top: var(--space-4);
		border-top: 1px solid var(--border-hairline);
		display: grid;
		gap: var(--space-1);
	}

	.note {
		font-size: 0.8125rem;
		margin: 0;
	}

	/* Under the panel, centred on it. */
	.colophon {
		grid-area: colophon;
		margin: 0;
		padding: 0;
		border: none;
		justify-items: center;
	}

	.source {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		font-size: 0.8125rem;
		color: var(--text-faint);
		text-decoration: none;
		padding: var(--space-2) var(--space-3);
		border-radius: var(--r-pill);
		transition:
			color var(--transition),
			text-shadow var(--transition);
	}

	.source:hover,
	.source:focus-visible {
		color: var(--glow-color);
		text-shadow: var(--glow-text);
	}

	/*
	 * One column below the width where two 23rem tracks and the gap fit. The
	 * crest and the name stay above the panel.
	 */
	@media (max-width: 56rem) {
		.stage {
			grid-template-columns: minmax(0, 25rem);
			grid-template-areas:
				'intro'
				'panel'
				'colophon';
			gap: var(--space-5);
			align-content: start;
			padding-top: var(--bare-top);
		}

		.wordmark {
			font-size: 2.25rem;
		}

		.lockup {
			gap: var(--space-3);
		}

		/* One column puts the panel in the middle, so the crest goes with it. It
		   is the whole background here, so it is fainter. The fade turns with
		   the layout: the type is above the panel now, not beside it. */
		.crest-field {
			opacity: 0.1;
			-webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 32%);
			mask-image: linear-gradient(to bottom, transparent 0%, #000 32%);
		}

		.crest-field :global(svg) {
			left: 50%;
			top: 46%;
			width: min(34rem, 128vw) !important;
		}
	}

	/* ── Terminal ────────────────────────────────────────────────────────────── */

	/* The sign-in ground is flat. The large crest and its soften are Liquid's
	   atmospheric layers, not part of Terminal. */
	:global([data-theme='terminal']) .hh-ambience {
		background: var(--bg-base);
	}

	:global([data-theme='terminal']) .crest-field {
		display: none;
		filter: none;
	}

	:global([data-theme='terminal']) .crest-field.leaving,
	:global([data-theme='terminal']) .intro.leaving {
		animation: none;
		filter: none;
	}

	:global([data-theme='terminal']) .lockup,
	:global([data-theme='terminal']) .field:focus-within .label {
		color: var(--accent-text);
	}

	:global([data-theme='terminal']) .server {
		color: var(--text-default-raised);
	}

	:global([data-theme='terminal']) .server-name {
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .server.selected {
		border-color: var(--accent);
		background: var(--accent-selected);
	}

	:global([data-theme='terminal']) .alert {
		border-color: var(--danger-raised);
		color: var(--text-strong-raised);
	}

	:global([data-theme='terminal']) .source:hover,
	:global([data-theme='terminal']) .source:focus-visible {
		color: var(--accent-text);
		text-shadow: none;
	}
</style>
