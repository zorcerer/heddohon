/**
 * The shelves of the home page under its lead (the newest release and Jump
 * back in), which an account can hide and put in an order of its own (issue
 * #386). Shared by the server, which stores the choice and asks only for the
 * shelves shown, and the browser, which draws them and offers the choice
 * under Settings.
 */

/** Every shelf, in the order an account that has chosen none sees them. */
export const HOME_SHELVES = [
	'recentlyAdded',
	'onRepeat',
	'rediscover',
	'onThisDay',
	'mixes',
	'newReleases',
	'favourites',
	'discover'
] as const;

export type HomeShelf = (typeof HOME_SHELVES)[number];

/** Each shelf's name, as its heading on the home page has it. */
export const HOME_SHELF_NAMES: Record<HomeShelf, string> = {
	recentlyAdded: 'Recently added',
	onRepeat: 'On repeat',
	rediscover: 'Rediscover',
	onThisDay: 'On this day',
	mixes: 'Made for you',
	newReleases: 'New releases',
	favourites: 'Favourites',
	discover: 'Something different'
};

/**
 * Every shelf once, in the order given: the known names in `order` first, each
 * the first time it comes, then any it leaves out in their usual place. A
 * shelf added in a later version so comes in at the end of a stored order.
 */
export function shelfOrder(order: readonly unknown[]): HomeShelf[] {
	const known = order.filter((id): id is HomeShelf => (HOME_SHELVES as readonly unknown[]).includes(id));
	return [...new Set([...known, ...HOME_SHELVES])];
}

/** The hidden shelves among `hidden`, each once, in the usual order. */
export function hiddenShelves(hidden: readonly unknown[]): HomeShelf[] {
	return HOME_SHELVES.filter((id) => hidden.includes(id));
}
