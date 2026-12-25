/**
 * The state behind the global quick search and command overlay
 * (`CommandLine.svelte`). It opens from any page, in every theme, with
 * Ctrl/Cmd+K, `/` or the command button in the path strip.
 */
const KNOWN_KEY = 'hh-command-known';

class QuickOpen {
	open = $state(false);
	/** Text put on the line when it opens. */
	seed = $state('');
	/** Whether the command button has been found once in this browser. */
	known = $state(true);

	readKnown() {
		try {
			this.known = localStorage.getItem(KNOWN_KEY) === '1';
		} catch {
			this.known = true;
		}
	}

	show(seed = '') {
		this.seed = seed;
		this.open = true;
		if (!this.known) {
			this.known = true;
			try {
				localStorage.setItem(KNOWN_KEY, '1');
			} catch {
				// Private browsing: marked fresh again next time.
			}
		}
	}

	hide() {
		this.open = false;
	}
}

export const quickOpen = new QuickOpen();

/** The keyboard shortcuts dialog (`ShortcutsDialog.svelte`). */
class ShortcutSheet {
	open = $state(false);
	show() {
		this.open = true;
	}
	hide() {
		this.open = false;
	}
}

export const shortcutSheet = new ShortcutSheet();
