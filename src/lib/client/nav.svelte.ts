/**
 * Whether the wide-screen navigation rail shows its labels. Kept in this
 * browser: a layout preference, like the command line having been opened once.
 * Labelled by default so the destinations are clear on first use; collapsing
 * is the choice that is remembered.
 */
const KEY = 'heddohon:rail-expanded';

class NavigationState {
	expanded = $state(true);

	read() {
		try {
			this.expanded = localStorage.getItem(KEY) !== '0';
		} catch {
			this.expanded = true;
		}
	}

	set(expanded: boolean) {
		this.expanded = expanded;
		try {
			localStorage.setItem(KEY, expanded ? '1' : '0');
		} catch {
			// Private browsing: it lasts the page.
		}
	}

	toggle() {
		this.set(!this.expanded);
	}
}

export const navigation = new NavigationState();
