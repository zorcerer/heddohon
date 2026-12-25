<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { contrast, mix } from '#lib/colour.ts';
	import { TERMINAL_SCHEMES, type SchemePolarity } from '#lib/commands.ts';

	const ACCENTS = ['green', 'amber', 'cyan', 'violet', 'rose', 'white'] as const;
	type Accent = (typeof ACCENTS)[number];
	type OptionalColour =
		| 'text'
		| 'surface'
		| 'sunken'
		| 'hover'
		| 'active'
		| 'muted'
		| 'faint'
		| 'hairline'
		| 'border'
		| 'positive'
		| 'danger';

	interface EditorDocument {
		id: string;
		heddohon: 2;
		name: string;
		base: 'terminal';
		polarity: SchemePolarity;
		ground: string;
		raised: string;
		foreground: string;
		text?: string;
		surface?: string;
		sunken?: string;
		hover?: string;
		active?: string;
		muted?: string;
		faint?: string;
		hairline?: string;
		border?: string;
		positive?: string;
		danger?: string;
		accents: Partial<Record<Accent, string>>;
	}

	interface SavedScheme {
		id: string;
		name: string;
		base: string;
		polarity: SchemePolarity;
		ground: string;
		document: Record<string, unknown>;
	}

	interface Props {
		schemes: SavedScheme[];
		maxBytes: number;
		hidden: boolean;
	}

	interface DerivedScheme {
		root: Record<string, string>;
		accents: Record<string, Record<string, string>>;
	}

	let { schemes, maxBytes, hidden }: Props = $props();

	const REQUIRED_COLOURS = [
		['ground', 'Ground'],
		['raised', 'Raised'],
		['foreground', 'Foreground']
	] as const;
	const PREVIEW_SURFACES = [
		['sunken', 'Sunken'],
		['raised', 'Raised'],
		['hover', 'Hover'],
		['active', 'Active']
	] as const;
	const OPTIONAL: { key: OptionalColour; label: string }[] = [
		{ key: 'text', label: 'Text' },
		{ key: 'surface', label: 'Surface' },
		{ key: 'sunken', label: 'Sunken' },
		{ key: 'hover', label: 'Hover' },
		{ key: 'active', label: 'Active' },
		{ key: 'muted', label: 'Muted' },
		{ key: 'faint', label: 'Faint' },
		{ key: 'hairline', label: 'Hairline' },
		{ key: 'border', label: 'Border' },
		{ key: 'positive', label: 'Positive' },
		{ key: 'danger', label: 'Danger' }
	];
	const DARK_ACCENTS: Record<Accent, string> = {
		green: '#9ccfd8',
		amber: '#f6c177',
		cyan: '#9ccfd8',
		violet: '#c4a7e7',
		rose: '#ebbcba',
		white: '#e0def4'
	};

	function startingDocument(polarity: SchemePolarity): Record<string, unknown> {
		if (polarity === 'dark') {
			return {
				ground: '#191724',
				raised: '#26233a',
				foreground: '#e0def4',
				accents: DARK_ACCENTS
			};
		}
		const registered = TERMINAL_SCHEMES.find((scheme) => scheme.id === 'heddohon-light');
		return { ...(registered?.input ?? {}), ground: registered?.ground ?? '#f4f5f6' };
	}

	/** Preserve an import's omissions. Only a new document takes a starting point. */
	function editorDocument(input: Record<string, unknown>, fallbackId = ''): EditorDocument {
		if (input.heddohon !== 1 && input.heddohon !== 2) throw new Error('"heddohon" is not a supported version');
		if (input.heddohon === 2 && input.base === undefined) throw new Error('"base" is missing');
		if (input.heddohon === 2 && input.base !== undefined && input.base !== 'terminal') {
			throw new Error('the editor reads Terminal schemes only');
		}
		if (input.heddohon === 2 && input.polarity !== undefined && input.polarity !== 'dark' && input.polarity !== 'light') {
			throw new Error('"polarity" is not "dark" or "light"');
		}
		if (typeof input.name !== 'string') throw new Error('"name" is missing or is not a string');
		const name = input.name.trim();
		if (!name || name.length > 40) throw new Error('"name" is missing or longer than 40 characters');
		if (input.id !== undefined && typeof input.id !== 'string') throw new Error('"id" is not a string');
		for (const key of ['ground', 'raised', 'foreground', ...OPTIONAL.map((entry) => entry.key)]) {
			if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(`"${key}" is not a colour string`);
		}
		for (const key of ['ground', 'raised', 'foreground']) {
			if (typeof input[key] !== 'string') throw new Error(`"${key}" is missing or is not a colour string`);
		}
		const givenAccents = input.accents ?? {};
		if (typeof givenAccents !== 'object' || givenAccents === null || Array.isArray(givenAccents)) {
			throw new Error('"accents" is not an object');
		}
		for (const [key, value] of Object.entries(givenAccents)) {
			if (typeof value !== 'string') throw new Error(`"accents.${key}" is not a colour string`);
		}
		return {
			...input,
			id: typeof input.id === 'string' ? input.id : fallbackId,
			heddohon: 2,
			name,
			base: 'terminal',
			polarity: input.heddohon === 2 && input.polarity === 'light' ? 'light' : 'dark',
			ground: input.ground,
			raised: input.raised,
			foreground: input.foreground,
			accents: { ...givenAccents }
		} as EditorDocument;
	}

	function newDocument(polarity: SchemePolarity): EditorDocument {
		return editorDocument(
			{ ...startingDocument(polarity), id: 'my-scheme', heddohon: 2, name: 'My scheme', base: 'terminal', polarity },
			'my-scheme'
		);
	}

	let draft = $state<EditorDocument>(newDocument('dark'));
	let selectedId = $state('');
	let savedId = $state<string | null>(null);
	let lastSaved = $state<string | null>(null);
	let previewAccent = $state<Accent>('green');
	let previewData = $state<DerivedScheme | null>(null);
	let valid = $state(false);
	let checking = $state(false);
	let busy = $state(false);
	let warnings = $state<string[]>([]);
	let notice = $state('');
	let failure = $state('');
	let validationSerial = 0;
	let validationTimer: ReturnType<typeof setTimeout> | undefined;
	let validationController: AbortController | null = null;

	const dirty = $derived(lastSaved === null || JSON.stringify(draft) !== lastSaved);
	const previewStyle = $derived.by(() => {
		if (!previewData) return '';
		const values = { ...previewData.root, ...(previewData.accents[previewAccent] ?? {}) };
		// A custom property that contains var() is resolved where it is declared.
		// The root's selected colour would otherwise stay dark inside this light
		// preview. Declare these two where the preview's own colours can read them.
		values['--accent-selected'] = mix(values['--bg-raised'], values['--accent'], 0.14);
		values['--accent-wash'] = mix(values['--bg-surface'], values['--accent'], 0.08);
		return Object.entries(values)
			.map(([token, value]) => `${token}:${value}`)
			.join(';');
	});

	function declarations(body: string): Record<string, string> {
		return Object.fromEntries(
			[...body.matchAll(/(--[\w-]+|color-scheme)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()])
		);
	}

	/** Read the engine's answer, not a second set of colour derivations. */
	function parseDerived(css: string): DerivedScheme {
		const root = /:root\[data-theme='terminal'\]\[data-scheme='[a-z0-9-]+'\]\s*\{([^}]+)\}/.exec(css);
		if (!root) throw new Error('the derived Terminal rule is missing');
		const accents: Record<string, Record<string, string>> = {};
		for (const match of css.matchAll(
			/:root\[data-theme='terminal'\]\[data-scheme='[a-z0-9-]+'\]\[data-accent='([^']+)'\]\s*\{([^}]+)\}/g
		)) {
			accents[match[1]] = declarations(match[2]);
		}
		return { root: declarations(root[1]), accents };
	}

	/** Check the returned hex tokens on their neutral and fixed-accent surfaces. */
	function contrastWarnings(scheme: DerivedScheme): string[] {
		const found: string[] = [];
		const root = scheme.root;
		const ordinary: [string, string][] = [['surface', root['--bg-surface']]];
		const raised: [string, string][] = [
			['sunken surface', root['--bg-sunken']],
			['raised surface', root['--bg-raised']],
			['hover surface', root['--bg-hover']],
			['active surface', root['--bg-active']]
		];
		const rootRaised = [
			['--text-strong-raised', 'raised strong text'],
			['--text-default-raised', 'raised default text'],
			['--text-muted-raised', 'raised muted text'],
			['--text-faint-raised', 'raised faint text'],
			['--positive-raised', 'raised positive'],
			['--danger-raised', 'raised danger']
		];
		const hex = /^#[0-9a-f]{6}$/i;
		const check = (colour: string | undefined, surfaces: [string, string][], label: string, ratio = 4.5) => {
			if (!colour) {
				found.push(`${label} has no derived colour`);
				return;
			}
			for (const [name, ground] of surfaces) {
				if (!ground || !hex.test(colour) || !hex.test(ground)) continue;
				const ratioFound = contrast(colour, ground);
				if (ratioFound < ratio) {
					found.push(`${label} holds ${ratioFound.toFixed(1)}:1 on the ${name}, under ${ratio}:1`);
				}
			}
		};
		for (const [role, ratio] of [
			['strong', 7],
			['default', 4.6],
			['muted', 4.5],
			['faint', 4.5]
		] as const) {
			check(root[`--text-${role}`], ordinary, `${role} text`, ratio);
		}
		for (const signal of ['positive', 'danger']) check(root[`--${signal}`], ordinary, signal);
		for (const [token, label] of rootRaised) check(root[token], raised, label);
		for (const [accent, values] of Object.entries(scheme.accents)) {
			check(values['--accent-text'], ordinary, `${accent} accent text`);
			check(values['--accent-text-raised'], raised, `raised ${accent} accent text`);
			for (const token of ['--accent', '--accent-strong']) {
				check(root['--accent-contrast'], [[`${accent} ${token} fill`, values[token]]], `${accent} fill label`);
			}
			const fill = values['--accent'];
			const raisedGround = root['--bg-raised'];
			let selectedGround = '';
			if (fill && raisedGround && hex.test(fill) && hex.test(raisedGround)) {
				selectedGround = mix(raisedGround, fill, 0.14);
			}
			const selected: [string, string][] = [[`${accent} selected surface`, selectedGround]];
			for (const [token, label] of rootRaised) check(root[token], selected, label, 4.6);
			check(values['--accent-text-raised'], selected, `raised ${accent} accent text`, 4.6);
		}
		return found;
	}

	async function validate(text: string, serial: number) {
		validationController?.abort();
		const controller = new AbortController();
		validationController = controller;
		try {
			const response = await fetch('/api/schemes/validate', {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: text,
				signal: controller.signal
			});
			const body = (await response.json()) as {
				valid?: boolean;
				css?: string;
				message?: string;
				error?: { message?: string };
			};
			if (serial !== validationSerial) return;
			if (!response.ok || body.valid !== true || !body.css) {
				previewData = null;
				valid = false;
				warnings = [body.error?.message ?? body.message ?? 'The scheme was not valid.'];
				return;
			}
			const parsed = parseDerived(body.css);
			const found = contrastWarnings(parsed);
			previewData = parsed;
			warnings = found;
			valid = found.length === 0;
		} catch (err) {
			if (controller.signal.aborted || serial !== validationSerial) return;
			previewData = null;
			valid = false;
			warnings = [err instanceof Error ? err.message : 'The scheme could not be validated.'];
		} finally {
			if (serial === validationSerial) checking = false;
		}
	}

	$effect(() => {
		const text = JSON.stringify(draft);
		const serial = ++validationSerial;
		valid = false;
		checking = true;
		previewData = null;
		warnings = [];
		failure = '';
		notice = '';
		validationController?.abort();
		clearTimeout(validationTimer);
		validationTimer = setTimeout(() => void validate(text, serial), 300);
		return () => clearTimeout(validationTimer);
	});

	function loadNew(polarity: SchemePolarity) {
		selectedId = '';
		savedId = null;
		lastSaved = null;
		draft = newDocument(polarity);
	}

	function loadSaved(id: string) {
		const scheme = schemes.find((entry) => entry.id === id);
		if (!scheme) return loadNew('dark');
		selectedId = id;
		savedId = id;
		draft = editorDocument(scheme.document, id);
		lastSaved = JSON.stringify(draft);
	}

	function setOptional(key: OptionalColour, value: string) {
		if (value === '') delete draft[key];
		else draft[key] = value;
	}

	function setAccent(key: Accent, value: string) {
		if (value === '') delete draft.accents[key];
		else draft.accents[key] = value;
	}

	function readFile(file: File): Promise<string> {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result ?? ''));
			reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
			reader.readAsText(file);
		});
	}

	async function importScheme(input: HTMLInputElement) {
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		const serial = ++validationSerial;
		validationController?.abort();
		try {
			if (file.size > maxBytes) throw new Error(`A scheme document is at most ${maxBytes} bytes.`);
			const text = await readFile(file);
			if (serial !== validationSerial) return;
			if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error(`A scheme document is at most ${maxBytes} bytes.`);
			const parsed = JSON.parse(text) as unknown;
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('The file is not a JSON object.');
			const raw = parsed as Record<string, unknown>;
			const id = typeof raw.id === 'string' ? raw.id : file.name.replace(/\.json$/i, '');
			// Normalize first. A refused import leaves the saved selection, its
			// clean snapshot and the current draft exactly as they were.
			const next = editorDocument(raw, id);
			if (serial !== validationSerial) return;
			valid = false;
			checking = true;
			previewData = null;
			failure = '';
			notice = '';
			selectedId = '';
			savedId = null;
			lastSaved = null;
			warnings = [];
			draft = next;
		} catch (err) {
			if (serial !== validationSerial) return;
			checking = false;
			warnings = [err instanceof Error ? err.message : 'The file could not be imported.'];
		}
	}

	async function save() {
		if (!valid || checking || busy || !dirty) return;
		busy = true;
		failure = '';
		notice = '';
		const text = JSON.stringify(draft);
		try {
			const response = await fetch(`/api/schemes/${encodeURIComponent(draft.id)}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: text
			});
			const body = (await response.json()) as { id?: string; message?: string };
			if (!response.ok || !body.id) throw new Error(body.message ?? 'The scheme was not saved.');
			savedId = body.id;
			selectedId = body.id;
			lastSaved = text;
			notice = 'Scheme saved.';
			await refreshAll().catch(() => undefined);
		} catch (err) {
			failure = err instanceof Error ? err.message : 'The scheme was not saved.';
		} finally {
			busy = false;
		}
	}

	async function remove() {
		if (!savedId || busy) return;
		if (!window.confirm(`Delete ${savedId}?`)) return;
		busy = true;
		failure = '';
		notice = '';
		try {
			const response = await fetch(`/api/schemes/${encodeURIComponent(savedId)}`, {
				method: 'DELETE',
				headers: { accept: 'application/json' }
			});
			const body = (await response.json()) as { message?: string };
			if (!response.ok) throw new Error(body.message ?? 'The scheme was not deleted.');
			loadNew('dark');
			await refreshAll().catch(() => undefined);
			notice = 'Scheme deleted.';
		} catch (err) {
			failure = err instanceof Error ? err.message : 'The scheme was not deleted.';
		} finally {
			busy = false;
		}
	}
</script>

<section
	class="hh-card hh-glass group editor"
	id="scheme-editor"
	data-settings-tab="appearance"
	{hidden}
	aria-busy={busy || checking}
>
	<div class="group-head">
		<h2>Scheme editor</h2>
	</div>

	<fieldset disabled={busy}>
		<div class="chooser">
			<label class="field">
				<span class="label">Custom scheme</span>
				<select value={selectedId} onchange={(event) => loadSaved(event.currentTarget.value)} aria-label="Custom scheme">
					<option value="">New scheme</option>
					{#each schemes as scheme (scheme.id)}
						<option value={scheme.id}>{scheme.name}</option>
					{/each}
				</select>
			</label>
			<button class="hh-button" type="button" onclick={() => loadNew('dark')}>New dark</button>
			<button class="hh-button" type="button" onclick={() => loadNew('light')}>New light</button>
		</div>

		<div class="fields">
			<label class="field">
				<span class="label">Id</span>
				<input bind:value={draft.id} required maxlength="40" pattern={'[a-z0-9][a-z0-9-]{0,39}'} autocomplete="off" />
			</label>
			<label class="field">
				<span class="label">Name</span>
				<input bind:value={draft.name} required maxlength="40" autocomplete="off" />
			</label>
			<label class="field">
				<span class="label">Polarity</span>
				<select bind:value={draft.polarity} aria-label="Polarity">
					<option value="dark">Dark</option>
					<option value="light">Light</option>
				</select>
			</label>
		</div>

		<div class="fields colours">
			{#each REQUIRED_COLOURS as [key, label] (key)}
				<label class="field">
					<span class="label">{label}</span>
					<input bind:value={draft[key]} required minlength="7" maxlength="7" pattern={'#[0-9a-fA-F]{6}'} spellcheck="false" />
				</label>
			{/each}
			{#each OPTIONAL as { key, label } (key)}
				<label class="field">
					<span class="label">{label}</span>
					<input
						value={draft[key] ?? ''}
						oninput={(event) => setOptional(key, event.currentTarget.value)}
						minlength="7"
						maxlength="7"
						pattern={'#[0-9a-fA-F]{6}'}
						spellcheck="false"
					/>
				</label>
			{/each}
			{#each ACCENTS as accent (accent)}
				<label class="field">
					<span class="label">{accent[0].toUpperCase()}{accent.slice(1)} accent</span>
					<input
						value={draft.accents[accent] ?? ''}
						oninput={(event) => setAccent(accent, event.currentTarget.value)}
						minlength="7"
						maxlength="7"
						pattern={'#[0-9a-fA-F]{6}'}
						spellcheck="false"
					/>
				</label>
			{/each}
		</div>

		<label class="field import-field">
			<span class="label">Import scheme</span>
			<input type="file" accept=".json,application/json" onchange={(event) => void importScheme(event.currentTarget)} />
		</label>
	</fieldset>

	<div class="actions">
		<button class="hh-button" type="button" disabled={!valid || checking || busy || !dirty} onclick={() => void save()}>Save</button>
		{#if savedId && !dirty && valid && !busy}
			<a class="hh-button" href="/api/schemes/{savedId}/export" download="{savedId}.json" data-sveltekit-reload>Export</a>
		{:else}
			<button class="hh-button" type="button" disabled>Export</button>
		{/if}
		<button class="hh-button danger" type="button" disabled={!savedId || busy} onclick={() => void remove()}>Delete</button>
	</div>

	{#if failure}<p class="failure" role="alert">{failure}</p>{/if}
	{#if notice}<p class="notice" role="status">{notice}</p>{/if}
	{#if warnings.length}
		<ul class="warnings" aria-label="Scheme warnings" aria-live="polite">
			{#each warnings as warning (warning)}
				<li data-scheme-warning>{warning}</li>
			{/each}
		</ul>
	{/if}

	{#if previewData}
		<div class="preview-heading">
			<h3>Preview</h3>
			<label>
				<span class="hh-visually-hidden">Preview accent</span>
				<select bind:value={previewAccent} aria-label="Preview accent">
					{#each ACCENTS as accent (accent)}
						<option value={accent}>{accent[0].toUpperCase()}{accent.slice(1)}</option>
					{/each}
				</select>
			</label>
		</div>
		<div class="scheme-preview" data-scheme-preview data-preview-accent={previewAccent} style={previewStyle}>
			<div class="preview-ordinary" data-preview="ordinary">
				<strong>Ordinary surface</strong>
				<span>Default text</span>
				<span class="preview-muted">Muted text</span>
			</div>
			<div class="preview-surfaces">
				{#each PREVIEW_SURFACES as [surface, label] (surface)}
					<div class="preview-surface {surface}" data-preview={surface}>{label} surface</div>
				{/each}
			</div>
			<div class="preview-raised" data-preview="raised-panel">
				<div class="preview-primary" data-preview="primary">Primary fill and label</div>
				<div class="preview-current" data-preview="current">Current row</div>
				<div class="preview-field" data-preview="field">Current field</div>
			</div>
		</div>
	{/if}
</section>

<style>
	.editor {
		display: grid;
		gap: var(--space-4);
		min-width: 0;
		padding: var(--space-5);
	}

	.editor[hidden] {
		display: none !important;
	}

	.group-head {
		display: grid;
		gap: 0.2rem;
		border-bottom: 1px solid var(--border-hairline);
		padding-bottom: var(--space-3);
	}

	.group-head h2 {
		margin: 0;
		font-size: 1rem;
		font-weight: 600;
	}

	.label {
		color: var(--text-default);
		font-size: 0.875rem;
		font-weight: 500;
	}

	fieldset {
		display: grid;
		gap: var(--space-4);
		min-width: 0;
		margin: 0;
		border: 0;
		padding: 0;
	}

	.chooser,
	.actions,
	.preview-heading {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--space-2);
	}

	.chooser .field {
		flex: 1 1 14rem;
	}

	.fields {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
		gap: var(--space-3);
	}

	.field {
		display: grid;
		gap: var(--space-1);
		min-width: 0;
	}

	.field input,
	.field select,
	.preview-heading select {
		width: 100%;
		min-width: 0;
		border: 1px solid var(--border-strong);
		border-radius: var(--r-sm);
		background: var(--field-face);
		padding: 0.45rem 0.55rem;
		color: var(--text-strong);
		font: inherit;
	}

	.field input:focus-visible,
	.field select:focus-visible,
	.preview-heading select:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	.colours input {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
	}

	.import-field {
		max-width: 28rem;
	}

	.actions {
		align-items: center;
	}

	.actions a {
		text-decoration: none;
	}

	.danger {
		color: var(--danger);
	}

	.failure,
	.notice {
		margin: 0;
	}

	.failure,
	.warnings {
		color: var(--danger);
	}

	.warnings {
		display: grid;
		gap: var(--space-1);
		margin: 0;
		padding-left: 1.25rem;
	}

	.preview-heading {
		justify-content: space-between;
		align-items: center;
	}

	.preview-heading h3 {
		margin: 0;
		font-size: 1rem;
	}

	.preview-heading select {
		width: auto;
	}

	.scheme-preview {
		display: grid;
		gap: var(--space-3);
		border: 1px solid var(--border-strong);
		border-radius: var(--r-md);
		background: var(--bg-base);
		padding: var(--space-4);
		color: var(--text-default);
	}

	.preview-ordinary,
	.preview-raised,
	.preview-surface,
	.preview-primary,
	.preview-current,
	.preview-field {
		display: grid;
		gap: var(--space-2);
		border-radius: var(--r-sm);
		padding: var(--space-3);
	}

	.preview-ordinary {
		background: var(--bg-surface);
		color: var(--text-default);
	}

	.preview-ordinary strong {
		color: var(--text-strong);
	}

	.preview-muted {
		color: var(--text-muted);
	}

	.preview-surfaces {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(7rem, 1fr));
		gap: var(--space-2);
	}

	.preview-surface {
		color: var(--text-default-raised);
	}

	.preview-surface.sunken {
		background: var(--bg-sunken);
	}

	.preview-surface.raised {
		background: var(--bg-raised);
	}

	.preview-surface.hover {
		background: var(--bg-hover);
	}

	.preview-surface.active {
		background: var(--bg-active);
	}

	.preview-raised {
		background: var(--bg-raised);
		color: var(--text-default-raised);
	}

	.preview-primary {
		background: var(--accent);
		color: var(--accent-contrast);
		font-weight: 600;
	}

	.preview-current {
		border: 1px solid var(--accent);
		background: var(--accent-selected, var(--bg-active));
		color: var(--accent-text-raised, var(--accent));
	}

	.preview-field {
		border: 1px solid var(--border-strong);
		background: var(--bg-sunken);
		color: var(--text-default-raised);
	}
</style>
