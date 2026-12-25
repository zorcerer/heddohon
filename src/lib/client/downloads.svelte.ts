/**
 * The desktop app's ordinary downloads, for the Downloads tab. `preload.js`
 * gives the saved server's page `heddohonDownloads`; in a browser it is absent
 * and every method does nothing.
 */
import { browser } from '$app/env';

export interface DesktopDownload {
	id: number;
	name: string;
	state: 'progressing' | 'completed' | 'cancelled' | 'missing' | 'failed';
	received: number;
	total: number;
	error: string | null;
}

export interface DesktopDownloadsState {
	downloads: DesktopDownload[];
	folder: string | null;
}

export interface DownloadResult {
	error?: string;
}

interface DownloadsBridge {
	state(): Promise<DesktopDownloadsState | null>;
	cancel(id: number): Promise<boolean>;
	open(id: number): Promise<DownloadResult | null>;
	reveal(id: number): Promise<boolean>;
	saveAs(id: number): Promise<DownloadResult | null>;
	chooseFolder(): Promise<boolean>;
	onChange(callback: (state: DesktopDownloadsState) => void): void;
	onOpen?(callback: () => void): void;
}

const EMPTY: DesktopDownloadsState = { downloads: [], folder: null };

class DesktopDownloads {
	#bridge: DownloadsBridge | null = browser
		? ((globalThis as { heddohonDownloads?: DownloadsBridge }).heddohonDownloads ?? null)
		: null;
	state = $state<DesktopDownloadsState>(EMPTY);

	constructor() {
		if (!this.#bridge) return;
		this.#bridge.onChange((state) => {
			if (state) this.state = state;
		});
	}

	get available(): boolean {
		return this.#bridge !== null;
	}

	onOpen(callback: () => void) {
		this.#bridge?.onOpen?.(callback);
	}

	async refresh(): Promise<void> {
		if (!this.#bridge) return;
		const state = await this.#bridge.state();
		if (state) this.state = state;
	}

	async cancel(id: number): Promise<boolean> {
		return this.#bridge ? this.#bridge.cancel(id) : false;
	}

	async open(id: number): Promise<DownloadResult> {
		return this.#bridge ? ((await this.#bridge.open(id)) ?? { error: 'Not allowed.' }) : { error: 'Not allowed.' };
	}

	async reveal(id: number): Promise<boolean> {
		return this.#bridge ? this.#bridge.reveal(id) : false;
	}

	async saveAs(id: number): Promise<DownloadResult> {
		return this.#bridge ? ((await this.#bridge.saveAs(id)) ?? { error: 'Not allowed.' }) : { error: 'Not allowed.' };
	}

	async chooseFolder(): Promise<boolean> {
		return this.#bridge ? this.#bridge.chooseFolder() : false;
	}
}

export const downloads = new DesktopDownloads();
