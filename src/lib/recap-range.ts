/**
 * The period a recap covers, read from its address: a calendar year
 * (`?year=2025`), a month of one (`?year=2025&month=10`), or any span of days
 * (`?from=2025-03-01&to=2025-05-31`, both days included), and the span it is
 * measured against. The current year where nothing is asked or what is asked
 * cannot be read.
 *
 * The bounds are in UTC, as the stats page's "This year" is: the server does
 * not know the listener's time zone. Shared by the recap page and its story,
 * and run by `tests/e2e/recap-range.test.mjs` as it is.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface RecapRange {
	kind: 'year' | 'month' | 'days';
	/** The first moment covered, and the first one after it. */
	from: number;
	to: number;
	year: number;
	/** 1 to 12 for a month, otherwise null. */
	month: number | null;
	/** The span measured against: the year or month before, or as many days just before. */
	before: { from: number; to: number };
	/** The query that asks for this period again, with its leading `?`. */
	query: string;
}

/** A `YYYY-MM-DD` day as the UTC midnight that starts it, or null where it is not a real day. */
export function dayStart(value: string | null): number | null {
	const parts = value ? DAY.exec(value) : null;
	if (!parts) return null;
	const [year, month, day] = parts.slice(1).map(Number);
	if (year < 1970) return null;
	const at = Date.UTC(year, month - 1, day);
	// 2025-02-30 is 2 March to `Date.UTC`, and is refused.
	const back = new Date(at);
	return back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day ? at : null;
}

/** A UTC midnight as `YYYY-MM-DD`. */
export function dayOf(at: number): string {
	return new Date(at).toISOString().slice(0, 10);
}

export function recapRange(params: URLSearchParams, now = Date.now()): RecapRange {
	const first = dayStart(params.get('from'));
	const last = dayStart(params.get('to'));
	// A span of days, both included, no later than today.
	if (first !== null && last !== null && first <= last && first <= now) {
		// Today is the latest last day: the end of it, not this moment and a day on.
		const to = Math.min(last, Math.floor(now / DAY_MS) * DAY_MS) + DAY_MS;
		const length = to - first;
		return {
			kind: 'days',
			from: first,
			to,
			year: new Date(first).getUTCFullYear(),
			month: null,
			before: { from: first - length, to: first },
			query: `?from=${dayOf(first)}&to=${dayOf(to - DAY_MS)}`
		};
	}

	const asked = (name: string, low: number, high: number) => {
		const value = Number(params.get(name));
		return params.has(name) && Number.isInteger(value) && value >= low && value <= high ? value : null;
	};
	const year = asked('year', 1970, 9999) ?? new Date(now).getUTCFullYear();
	const month = asked('month', 1, 12);
	if (month === null) {
		return {
			kind: 'year',
			from: Date.UTC(year, 0, 1),
			to: Date.UTC(year + 1, 0, 1),
			year,
			month: null,
			before: { from: Date.UTC(year - 1, 0, 1), to: Date.UTC(year, 0, 1) },
			query: `?year=${year}`
		};
	}
	// 1 to 12 in the address, 0 to 11 as `Date` counts them.
	const index = month - 1;
	return {
		kind: 'month',
		from: Date.UTC(year, index, 1),
		to: Date.UTC(year, index + 1, 1),
		year,
		month,
		before: { from: Date.UTC(year, index - 1, 1), to: Date.UTC(year, index, 1) },
		query: `?year=${year}&month=${month}`
	};
}
