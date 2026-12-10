import type { PageServerLoad } from './$types';
import { historySpan, listeningStats } from '#lib/server/history.ts';
import { recapRange } from '#lib/recap-range.ts';

/**
 * A recap of a calendar year (`?year=2025`), a month of one
 * (`?year=2025&month=10`) or any span of days (`?from=2025-03-01&to=2025-05-31`),
 * the current year unless asked, against the year, month or as many days
 * before; see `recap-range.ts`. Read from this server's database alone.
 */
export const load: PageServerLoad = async ({ locals, url }) => {
	const accountId = locals.session!.account.id;
	const now = new Date();
	const range = recapRange(url.searchParams, now.getTime());

	const [stats, span] = await Promise.all([listeningStats(accountId, range.from, range.before, range.to), historySpan(accountId)]);
	const years: number[] = [];
	if (span) for (let y = new Date(span.last).getUTCFullYear(); y >= new Date(span.first).getUTCFullYear(); y--) years.push(y);
	return {
		kind: range.kind,
		year: range.year,
		month: range.month,
		from: range.from,
		to: range.to,
		query: range.query,
		first: span?.first ?? null,
		stats,
		years,
		now: now.getTime()
	};
};
