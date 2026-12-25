/**
 * The calls the app's own screens make: the address screen, the basic-auth
 * prompt and the download's progress, all files in this package. The main
 * process checks the caller again (`fromOwnPage` in `main.js`).
 *
 * A web page is given two things for the Discord activity: `heddohonPresence`,
 * which says what plays and returns nothing, and `heddohonDiscord`, the switch
 * that turns it on, which Settings shows; and `heddohonOutput`, which names
 * the computer's audio output for "What you're hearing". File downloads and
 * the offline library are `heddohonDownloads` and `heddohonOffline`. The main
 * process answers each only from the saved server's main frame, so a sign-in
 * page in front of the server that calls them is ignored (`fromSavedServer` in
 * `main.js`).
 */
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('/setup.html')) {
	contextBridge.exposeInMainWorld('heddohonDesktop', {
		state: () => ipcRenderer.invoke('setup:state'),
		connect: (address, headers) => ipcRenderer.invoke('setup:connect', address, headers)
	});
}

if (location.protocol === 'file:' && location.pathname.endsWith('/login.html')) {
	contextBridge.exposeInMainWorld('heddohonLogin', {
		state: () => ipcRenderer.invoke('login:state'),
		submit: (username, password) => ipcRenderer.invoke('login:submit', username, password)
	});
}

if (location.protocol === 'file:' && location.pathname.endsWith('/update.html')) {
	contextBridge.exposeInMainWorld('heddohonUpdate', {
		state: () => ipcRenderer.invoke('update:state'),
		cancel: () => ipcRenderer.invoke('update:cancel'),
		onProgress: (callback) => ipcRenderer.on('update:progress', (_event, progress) => callback(progress))
	});
}

if (location.protocol === 'file:' && location.pathname.endsWith('/downloads.html')) {
	contextBridge.exposeInMainWorld('heddohonDownloads', {
		state: () => ipcRenderer.invoke('downloads:state'),
		cancel: (id) => ipcRenderer.invoke('downloads:cancel', id),
		open: (id) => ipcRenderer.invoke('downloads:open', id),
		reveal: (id) => ipcRenderer.invoke('downloads:reveal', id),
		saveAs: (id) => ipcRenderer.invoke('downloads:saveAs', id),
		chooseFolder: () => ipcRenderer.invoke('downloads:chooseFolder'),
		onChange: (callback) => ipcRenderer.on('downloads:changed', (_event, state) => callback(state)),
		offlineState: () => ipcRenderer.invoke('offline:pageState'),
		offlineRemove: (id) => ipcRenderer.invoke('offline:pageRemove', typeof id === 'string' ? id : ''),
		offlineCancel: (id) => ipcRenderer.invoke('offline:pageCancel', typeof id === 'string' ? id : ''),
		onOfflineChange: (callback) => ipcRenderer.on('offline:changed', (_event, state) => callback(state)),
		reconnect: () => ipcRenderer.invoke('offline:reconnect')
	});
}

if (location.protocol === 'https:' || location.protocol === 'http:') {
	contextBridge.exposeInMainWorld('heddohonPresence', (state) => ipcRenderer.send('presence', state));
	// The switch for it, which the server's Settings shows (This browser): its state, and a change to it.
	// The computer's audio output, for "What you're hearing": by the label of the output chosen, or the default.
	contextBridge.exposeInMainWorld('heddohonOutput', {
		describe: (label) => ipcRenderer.invoke('output:describe', typeof label === 'string' ? label : '')
	});
	contextBridge.exposeInMainWorld('heddohonDiscord', {
		state: () => ipcRenderer.invoke('discord:state'),
		set: (on) => ipcRenderer.invoke('discord:set', on === true)
	});
	contextBridge.exposeInMainWorld('heddohonOffline', {
		identify: (account) => ipcRenderer.invoke('offline:identify', account),
		state: () => ipcRenderer.invoke('offline:state'),
		download: (collection) => ipcRenderer.invoke('offline:download', collection),
		remove: (id) => ipcRenderer.invoke('offline:remove', typeof id === 'string' ? id : ''),
		cancel: (id) => ipcRenderer.invoke('offline:cancel', typeof id === 'string' ? id : ''),
		openLibrary: () => ipcRenderer.invoke('offline:openLibrary'),
		openOfflineMode: () => ipcRenderer.invoke('offline:openOfflineMode'),
		reconnect: () => ipcRenderer.invoke('offline:reconnect'),
		onChange: (callback) => ipcRenderer.on('offline:changed', (_event, state) => callback(state))
	});
	// The saved server's Downloads tab uses the same file-download controls as the app's window.
	contextBridge.exposeInMainWorld('heddohonDownloads', {
		state: () => ipcRenderer.invoke('downloads:state'),
		cancel: (id) => ipcRenderer.invoke('downloads:cancel', id),
		open: (id) => ipcRenderer.invoke('downloads:open', id),
		reveal: (id) => ipcRenderer.invoke('downloads:reveal', id),
		saveAs: (id) => ipcRenderer.invoke('downloads:saveAs', id),
		chooseFolder: () => ipcRenderer.invoke('downloads:chooseFolder'),
		onChange: (callback) => ipcRenderer.on('downloads:changed', (_event, state) => callback(state)),
		onOpen: (callback) => ipcRenderer.on('downloads:open', () => callback())
	});
}

if (location.protocol === 'heddohon-offline:') {
	// The bundled offline Downloads page: the app's own layout and player, in the desktop package.
	contextBridge.exposeInMainWorld('heddohonOutput', {
		describe: (label) => ipcRenderer.invoke('output:describe', typeof label === 'string' ? label : '')
	});
	contextBridge.exposeInMainWorld('heddohonOffline', {
		identify: (account) => ipcRenderer.invoke('offline:identify', account),
		state: () => ipcRenderer.invoke('offline:state'),
		download: (collection) => ipcRenderer.invoke('offline:download', collection),
		remove: (id) => ipcRenderer.invoke('offline:remove', typeof id === 'string' ? id : ''),
		cancel: (id) => ipcRenderer.invoke('offline:cancel', typeof id === 'string' ? id : ''),
		openLibrary: () => ipcRenderer.invoke('offline:openLibrary'),
		openOfflineMode: () => ipcRenderer.invoke('offline:openOfflineMode'),
		reconnect: () => ipcRenderer.invoke('offline:reconnect'),
		onChange: (callback) => ipcRenderer.on('offline:changed', (_event, state) => callback(state))
	});
}
