/* The Downloads window. `preload.js` gives it `heddohonDownloads`; `main.js` runs the downloads. */
const api = window.heddohonDownloads;
const list = document.getElementById('list');
const empty = document.getElementById('empty');
const problem = document.getElementById('problem');
const folder = document.getElementById('folder');
const reconnect = document.getElementById('reconnect');
const filesSection = document.getElementById('files-section');
const offlineMode = new URLSearchParams(location.search).has('offline');
const musicEmpty = document.getElementById('music-empty');
const musicSize = document.getElementById('music-size');
const musicList = document.getElementById('music-list');
const kindTabs = document.getElementById('kind-tabs');
const kindEmpty = document.getElementById('kind-empty');
const jobsList = document.getElementById('jobs');
const player = document.getElementById('player');
const audio = document.getElementById('audio');
const cover = document.getElementById('cover');
const nowTitle = document.getElementById('now-title');
const nowArtist = document.getElementById('now-artist');
const playButton = document.getElementById('play');
const previousButton = document.getElementById('previous');
const nextButton = document.getElementById('next');
const seek = document.getElementById('seek');
const timeLabel = document.getElementById('time');
const durationLabel = document.getElementById('duration');

const KINDS = [
	{ id: 'album', label: 'Albums' },
	{ id: 'playlist', label: 'Playlists' },
	{ id: 'track', label: 'Singles' }
];

let music = { collections: [], jobs: [], totalBytes: 0 };
let selectedKind = 'album';
let pickedKind = false;
let queue = [];
let index = 0;
let currentCollection = null;

function size(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
	return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

function time(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
	const whole = Math.floor(seconds);
	const minutes = Math.floor(whole / 60);
	return `${minutes}:${String(whole % 60).padStart(2, '0')}`;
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

function qualityLabel(quality) {
	if (!quality) return 'Original';
	return `${String(quality.codec).toUpperCase()} ${quality.bitrateKbps} kbps`;
}

function renderFiles(state) {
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

function updatePlayButton() {
	const playing = !audio.paused && !audio.ended;
	playButton.classList.toggle('playing', playing);
	playButton.setAttribute('aria-label', playing ? 'Pause' : 'Play');
	playButton.title = playing ? 'Pause' : 'Play';
}

function showCurrent() {
	const song = queue[index];
	if (!song) {
		player.hidden = true;
		nowTitle.textContent = '';
		nowArtist.textContent = '';
		cover.hidden = true;
		cover.removeAttribute('src');
		updatePlayButton();
		return;
	}
	player.hidden = false;
	nowTitle.textContent = song.title;
	nowArtist.textContent = [song.artist, song.album].filter(Boolean).join(' · ');
	const collection = music.collections.find((entry) => entry.id === currentCollection);
	if (collection?.cover) {
		cover.src = collection.cover;
		cover.hidden = false;
	} else {
		cover.hidden = true;
		cover.removeAttribute('src');
	}
	seek.value = 0;
	timeLabel.textContent = '0:00';
	durationLabel.textContent = time(song.duration);
	updatePlayButton();
}

function loadCurrent(autoplay = true) {
	const song = queue[index];
	if (!song) {
		audio.pause();
		audio.removeAttribute('src');
		audio.load();
		showCurrent();
		return;
	}
	audio.src = song.src;
	audio.load();
	showCurrent();
	if (autoplay) {
		void audio.play().catch(() => {
			updatePlayButton();
			say('That track could not be played offline.');
		});
	}
}

function playCollection(collection, start = 0) {
	say(null);
	queue = collection.songs;
	index = Math.min(Math.max(0, start), Math.max(0, queue.length - 1));
	currentCollection = collection.id;
	if (queue.length === 0) {
		say('That download has no playable tracks.');
		return;
	}
	loadCurrent(true);
}

function step(by) {
	if (queue.length === 0) return;
	if (by < 0 && audio.currentTime > 3) {
		audio.currentTime = 0;
		return;
	}
	const next = index + by;
	if (next < 0) {
		audio.currentTime = 0;
		return;
	}
	if (next >= queue.length) {
		audio.pause();
		audio.currentTime = 0;
		updatePlayButton();
		return;
	}
	index = next;
	loadCurrent(true);
}

function collectionNode(collection) {
	const row = element('li', 'collection');
	const top = element('div', 'top');
	if (collection.cover) {
		const image = element('img', 'cover');
		image.src = collection.cover;
		image.alt = '';
		image.loading = 'lazy';
		top.append(image);
	} else {
		top.append(element('span', 'cover'));
	}
	const text = element('div');
	text.append(element('span', 'name', collection.title));
	text.append(element('span', 'small', collection.subtitle || collection.kind));
	top.append(text);
	const actions = element('div', 'actions');
	actions.append(
		button('Play', () => playCollection(collection, 0)),
		button('Remove', () => {
			say(null);
			void api.offlineRemove(collection.id).then((result) => result?.error && say(result.error));
		})
	);
	top.append(actions);
	row.append(top);
	const meta = element(
		'span',
		'meta small',
		`${collection.songs.length} track${collection.songs.length === 1 ? '' : 's'} · ${size(collection.size)} · ${qualityLabel(collection.quality)}`
	);
	row.append(meta);
	if (collection.songs.length > 1) {
		const details = element('details');
		const summary = element('summary', 'small', `Tracks (${collection.songs.length})`);
		details.append(summary);
		const tracks = element('ol', 'tracks');
		collection.songs.forEach((song, at) => {
			const line = element('li');
			line.append(
				button(song.title, () => {
					if (currentCollection === collection.id && queue === collection.songs) {
						index = at;
						loadCurrent(true);
					} else {
						playCollection(collection, at);
					}
				})
			);
			tracks.append(line);
		});
		details.append(tracks);
		row.append(details);
	}
	return row;
}

function renderMusic(state) {
	if (!state) return;
	music = {
		collections: Array.isArray(state.collections) ? state.collections : [],
		jobs: Array.isArray(state.jobs) ? state.jobs : [],
		totalBytes: state.totalBytes ?? 0
	};
	musicEmpty.hidden = music.collections.length > 0;
	musicSize.textContent = music.totalBytes > 0 ? size(music.totalBytes) : '';
	jobsList.replaceChildren(
		...music.jobs.map((job) => {
			const row = element('li', 'job');
			const head = element('div', 'head');
			head.append(element('span', 'name', job.title));
			head.append(element('span', job.state === 'error' ? 'status failed' : 'status', job.state === 'error' ? job.error || 'Failed' : `${job.done} of ${job.total} tracks`));
			row.append(head);
			if (job.state === 'queued' || job.state === 'downloading') {
				const bar = element('progress');
				bar.max = Math.max(1, job.total);
				bar.value = job.done;
				row.append(bar);
				row.append(
					button('Cancel', () => {
						say(null);
						void api.offlineCancel(job.id);
					})
				);
			} else if (job.state === 'done') {
				row.append(element('span', 'small', 'Downloaded'));
			}
			return row;
		})
	);

	const counts = Object.fromEntries(KINDS.map((kind) => [kind.id, music.collections.filter((collection) => collection.kind === kind.id).length]));
	if (!pickedKind || !music.collections.some((collection) => collection.kind === selectedKind)) {
		selectedKind = KINDS.find((kind) => counts[kind.id] > 0)?.id ?? 'album';
	}
	kindTabs.hidden = music.collections.length === 0;
	kindTabs.replaceChildren(
		...KINDS.map((kind) => {
			const tab = button(`${kind.label} (${counts[kind.id]})`, () => {
				pickedKind = true;
				selectedKind = kind.id;
				renderMusic(music);
			});
			tab.className = 'kind-tab';
			tab.dataset.kind = kind.id;
			tab.setAttribute('aria-pressed', selectedKind === kind.id ? 'true' : 'false');
			return tab;
		})
	);
	const visible = music.collections.filter((collection) => collection.kind === selectedKind);
	const kindLabel = KINDS.find((kind) => kind.id === selectedKind)?.label.toLowerCase() ?? '';
	kindEmpty.hidden = music.collections.length === 0 || visible.length > 0;
	kindEmpty.textContent = `No ${kindLabel} downloaded.`;
	musicList.replaceChildren(...visible.map(collectionNode));

	if (currentCollection && !music.collections.some((collection) => collection.id === currentCollection)) {
		audio.pause();
		queue = [];
		currentCollection = null;
		loadCurrent(false);
	}
}

audio.addEventListener('timeupdate', () => {
	const length = Number.isFinite(audio.duration) ? audio.duration : 0;
	if (length > 0) {
		seek.value = String(Math.round((audio.currentTime / length) * 1000));
		durationLabel.textContent = time(length);
	}
	timeLabel.textContent = time(audio.currentTime);
});
audio.addEventListener('loadedmetadata', () => {
	if (Number.isFinite(audio.duration)) durationLabel.textContent = time(audio.duration);
});
audio.addEventListener('play', updatePlayButton);
audio.addEventListener('pause', updatePlayButton);
audio.addEventListener('ended', () => step(1));
audio.addEventListener('error', () => {
	updatePlayButton();
	if (queue.length > 0) say('That track could not be played offline.');
});
playButton.addEventListener('click', () => {
	say(null);
	if (audio.paused) {
		if (!audio.src && queue.length > 0) loadCurrent(true);
		else void audio.play().catch(() => say('That track could not be played offline.'));
	} else audio.pause();
});
previousButton.addEventListener('click', () => step(-1));
nextButton.addEventListener('click', () => step(1));
seek.addEventListener('input', () => {
	if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
	audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
	timeLabel.textContent = time(audio.currentTime);
});

api.onChange(renderFiles);
api.onOfflineChange(renderMusic);
api.state().then(renderFiles);
api.offlineState().then(renderMusic);
folder.addEventListener('click', () => {
	say(null);
	void api.chooseFolder();
});

if (offlineMode) {
	folder.hidden = true;
	filesSection.hidden = true;
	reconnect.hidden = false;
	document.title = 'Downloads · Offline · Heddohon';
} else {
	reconnect.hidden = true;
}

reconnect.addEventListener('click', () => {
	say(null);
	reconnect.disabled = true;
	reconnect.textContent = 'Reconnecting…';
	void api.reconnect().then((ok) => {
		if (ok) return;
		reconnect.disabled = false;
		reconnect.textContent = 'Reconnect';
		say('No server is saved.');
	});
});
