/**
 * Whether the wide-screen navigation rail shows its labels. Kept in this
 * browser: a layout preference, like the command line having been opened once.
 */
const KEY = 'heddohon:rail-expanded';

class NavigationState {
	expanded = $state(false);

	read() {
		try {
			this.expanded = localStorage.getItem(KEY) === '1';
		} catch {
			this.expanded = false;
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
