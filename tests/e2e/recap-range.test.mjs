/**
 * The period a recap covers, read from its address (`lib/recap-range.ts`):
 * a year, a month, or any span of days, and the span it is measured against.
 *
 *   node --test tests/e2e/recap-range.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const typescript = Boolean(process.features.typescript);
const skip = typescript ? false : `Node ${process.version} does not strip TypeScript types (22.18 and later do)`;
const { recapRange, dayStart } = typescript ? await import('../../src/lib/recap-range.ts') : {};

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-30T15:00:00Z');
const range = (query) => recapRange(new URLSearchParams(query), NOW);

describe('a recap period', { skip }, () => {
	test('is a span of days with both ends included, against as many days before', () => {
		const spring = range('from=2026-03-01&to=2026-05-31');
		assert.equal(spring.kind, 'days');
		assert.equal(spring.from, Date.UTC(2026, 2, 1));
		assert.equal(spring.to, Date.UTC(2026, 5, 1));
		assert.deepEqual(spring.before, { from: Date.UTC(2026, 2, 1) - 92 * DAY_MS, to: Date.UTC(2026, 2, 1) });
		assert.equal(spring.query, '?from=2026-03-01&to=2026-05-31');

		const one = range('from=2026-07-11&to=2026-07-11');
		assert.equal(one.to - one.from, DAY_MS, 'one day is a span of one');
	});

	test('ends today at the latest, and starts no later than today', () => {
		const ahead = range('from=2026-11-01&to=2027-02-01');
		assert.equal(ahead.to, Date.UTC(2026, 11, 1), 'up to the end of today');
		assert.equal(ahead.query, '?from=2026-11-01&to=2026-11-30');
		assert.equal(range('from=2027-01-01&to=2027-01-31').kind, 'year', 'a span wholly ahead is the current year');
	});

	test('is the current year for a span the wrong way round, a day that is not one, or anything else', () => {
		for (const query of ['from=2026-05-31&to=2026-03-01', 'from=2025-02-30&to=2025-03-10', 'from=1969-12-31&to=1970-01-02', 'from=2026-3-1&to=2026-5-31', 'from=%22%3E&to=2026-01-01', '']) {
			const asked = range(query);
			assert.equal(asked.kind, 'year', query);
			assert.equal(asked.year, 2026, query);
		}
		assert.equal(dayStart('2024-02-29'), Date.UTC(2024, 1, 29), 'a leap day is a day');
		assert.equal(dayStart('2025-02-29'), null, 'and one in another year is not');
	});

	test('is still a year or a month as before, against the one before', () => {
		const year = range('year=2025');
		assert.deepEqual([year.kind, year.from, year.to], ['year', Date.UTC(2025, 0, 1), Date.UTC(2026, 0, 1)]);
		assert.deepEqual(year.before, { from: Date.UTC(2024, 0, 1), to: Date.UTC(2025, 0, 1) });
		const january = range('year=2026&month=1');
		assert.deepEqual([january.kind, january.month, january.from], ['month', 1, Date.UTC(2026, 0, 1)]);
		assert.deepEqual(january.before, { from: Date.UTC(2025, 11, 1), to: Date.UTC(2026, 0, 1) }, 'the December before');
	});
});
