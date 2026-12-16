/* The downloads window. `preload.js` gives it `heddohonDownloads`; `main.js` runs the downloads. */
const api = window.heddohonDownloads;
const list = document.getElementById('list');
const empty = document.getElementById('empty');
const problem = document.getElementById('problem');
const folder = document.getElementById('folder');

function size(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
	return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

function say(message) {
	problem.textContent = message ?? '';
	problem.hidden = !message;
}

function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function button(label, action) {
	const node = element('button', '', label);
	node.type = 'button';
	node.addEventListener('click', action);
	return node;
}

function statusOf(item) {
	if (item.state === 'progressing') {
		const percent = item.total > 0 ? Math.min(100, Math.floor((item.received / item.total) * 100)) : null;
		return percent === null ? size(item.received) : `${percent}% of ${size(item.total)}`;
	}
	if (item.state === 'completed') return 'Completed';
	if (item.state === 'cancelled') return 'Cancelled';
	if (item.state === 'missing') return 'File moved or deleted';
	return item.error || 'Failed';
}

function render(state) {
	if (!state) return;
	const items = Array.isArray(state.downloads) ? state.downloads : [];
	folder.title = state.folder ? `Saved to ${state.folder}` : 'Choose where downloads are saved';
	empty.hidden = items.length > 0;
	list.replaceChildren(
		...items.map((item) => {
			const row = element('li', 'download');
			const head = element('div', 'head');
			head.append(element('span', 'name', item.name));
			head.append(element('span', item.state === 'failed' ? 'status failed' : 'status', statusOf(item)));
			row.append(head);
			if (item.state === 'progressing') {
				const bar = element('progress');
				bar.max = 100;
				if (item.total > 0) bar.value = Math.min(100, Math.floor((item.received / item.total) * 100));
				else bar.removeAttribute('value');
				row.append(bar);
			}
			const actions = element('div', 'actions');
			if (item.state === 'progressing') {
				actions.append(
					button('Cancel', () => {
						say(null);
						void api.cancel(item.id);
					})
				);
			}
			if (item.state === 'completed') {
				actions.append(
					button('Open', () => {
						say(null);
						void api.open(item.id).then((result) => result?.error && say(result.error));
					}),
					button('Show in folder', () => {
						say(null);
						void api.reveal(item.id).then((ok) => {
							if (ok === false) say('That file is no longer there.');
						});
					}),
					button('Save as…', () => {
						say(null);
						void api.saveAs(item.id).then((result) => result?.error && say(result.error));
					})
				);
			}
			row.append(actions);
			return row;
		})
	);
}

api.onChange(render);
api.state().then(render);
folder.addEventListener('click', () => {
	say(null);
	void api.chooseFolder();
});
