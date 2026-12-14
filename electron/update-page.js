/* A download's progress. `preload.js` gives it `heddohonUpdate`; `main.js` does the download. */
const title = document.getElementById('title');
const progress = document.getElementById('progress');
const count = document.getElementById('count');
const cancel = document.getElementById('cancel');

window.heddohonUpdate.state().then((state) => {
	if (state?.version) title.textContent = `Downloading Heddohon ${state.version}`;
});

function size(bytes) {
	return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

window.heddohonUpdate.onProgress(({ received, total }) => {
	if (total > 0) {
		const percent = Math.min(100, Math.floor((received / total) * 100));
		progress.value = percent;
		count.textContent = `${percent}% of ${size(total)}`;
	} else {
		progress.removeAttribute('value');
		count.textContent = size(received);
	}
});

cancel.addEventListener('click', () => {
	cancel.disabled = true;
	void window.heddohonUpdate.cancel();
});
