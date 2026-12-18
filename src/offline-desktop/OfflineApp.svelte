<script lang="ts">
	import Layout from '../routes/+layout.svelte';
	import Downloads from '../routes/downloads/+page.svelte';
	import { page } from '$app/state';
	import type { LayoutData } from '../routes/$types';

	const data = page.data as unknown as LayoutData;
</script>

<Layout data={data}>
	<Downloads />
</Layout>
