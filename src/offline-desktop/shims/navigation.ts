/** No SvelteKit router runs in the bundled offline page, so navigation is local and inert. */
type Callback = (navigation: never) => void;

export function afterNavigate(callback: Callback) {
	void callback;
}

export function beforeNavigate(callback: Callback) {
	void callback;
}

export function onNavigate(callback: Callback) {
	void callback;
}

export async function goto(url: string): Promise<void> {
	void url;
}

export async function preloadCode(...paths: string[]): Promise<void> {
	void paths;
}

export async function preloadData(url: URL | string): Promise<void> {
	void url;
}

export async function invalidate(url: URL | string): Promise<void> {
	void url;
}

export async function invalidateAll(): Promise<void> {}

export async function refreshAll(): Promise<void> {}
