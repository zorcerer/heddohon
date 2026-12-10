/** The sound analysis worker's file, as a URL (`serverWorker` in `vite.config.ts`). */
declare module 'virtual:analysis-worker' {
	const url: URL;
	export default url;
}

/** The karaoke worker's file, as a URL (`serverWorker` in `vite.config.ts`). */
declare module 'virtual:karaoke-worker' {
	const url: URL;
	export default url;
}
