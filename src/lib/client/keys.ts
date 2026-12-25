/**
 * Keys for keyed lists that may hold the same id twice, such as a playlist
 * or the queue. Each item is keyed by its id and how many times that id has
 * come before it: duplicate ids stay distinct, and removing, inserting or
 * moving another row leaves the remaining rows' keys alone.
 */
export function occurrenceKeys<T extends { id: string }>(items: readonly T[]): string[] {
	const seen = new Map<string, number>();
	return items.map((item) => {
		const count = seen.get(item.id) ?? 0;
		seen.set(item.id, count + 1);
		return `${item.id}#${count}`;
	});
}
