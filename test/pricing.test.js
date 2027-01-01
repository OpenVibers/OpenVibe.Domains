'use strict';

/** Price rows: y1/y3/y5, the five-year fallback, the renewal trap, rounding, USD order. */
const assert = require('assert');
const { priceRows } = require('../server/pricing');
const { check, done } = require('./helpers');

(async () => {
    await check('totals and the five-year fallback', () => {
        const [row] = priceRows([{ register: 10, renew: 20, transfer: 10, five_year: 90, currency: 'USD', tld: 'com', registrar: 'A' }]);
        assert.strictEqual(row.y1, 10);
        assert.strictEqual(row.y3, 50);
        assert.strictEqual(row.y5, 90);
        assert.strictEqual(row.trap, true);
        const [fallback] = priceRows([{ register: 5, renew: 6, currency: 'USD', tld: 'dev' }]);
        assert.strictEqual(fallback.y3, 17);
        assert.strictEqual(fallback.y5, 29);
        assert.strictEqual(fallback.trap, false);
    });

    await check('a missing price makes the total null, never NaN', () => {
        const [row] = priceRows([{ register: 5, currency: 'USD' }]);
        assert.strictEqual(row.y3, null);
        assert.strictEqual(row.y5, null);
        assert.strictEqual(row.trap, false);
    });

    await check('money is rounded to cents', () => {
        const [row] = priceRows([{ register: 1.005, renew: 2.005, five_year: 9.999, currency: 'USD' }]);
        assert.strictEqual(row.y1, 1.01);
        assert.strictEqual(row.y3, 5.02);
        assert.strictEqual(row.y5, 10);
    });

    await check('the renewal trap needs both halves of the rule', () => {
        const rows = priceRows([
            { register: 10, renew: 19, currency: 'USD', id: 'below double' },
            { register: 10, renew: 14.99, currency: 'USD', id: 'not 5 more' },
            { register: 8, renew: 16, currency: 'USD', id: 'exactly both' },
        ]);
        const by = Object.fromEntries(rows.map((r) => [r.id, r.trap]));
        assert.strictEqual(by['below double'], false);
        assert.strictEqual(by['not 5 more'], false);
        assert.strictEqual(by['exactly both'], true);
    });

    await check('sorted by y3 ascending, rows without y3 last', () => {
        const rows = priceRows([
            { register: 10, renew: 20, currency: 'USD', id: '50' },
            { register: 5, renew: 6, currency: 'USD', id: '17' },
            { register: 8, renew: 9, currency: 'USD', id: '26' },
            { register: 8, currency: 'USD', id: 'missing' },
        ]);
        assert.deepStrictEqual(rows.map((r) => r.id), ['17', '26', '50', 'missing']);
    });

    await check('non-USD rows are flagged, stay after every USD row and keep their own order', () => {
        const rows = priceRows([
            { register: 1, renew: 1, currency: 'EUR', id: 'eur-30' },
            { register: 9, renew: 9, currency: 'USD', id: 'usd-27' },
            { register: 20, renew: 20, currency: 'GBP', id: 'gbp-60' },
        ]);
        assert.deepStrictEqual(rows.map((r) => r.id), ['usd-27', 'eur-30', 'gbp-60']);
        assert.strictEqual(rows[0].currency_other, undefined);
        assert.strictEqual(rows[1].currency_other, true);
        assert.strictEqual(rows[2].currency_other, true);
    });

    await check('the input rows are not mutated', () => {
        const input = [{ register: 10, renew: 20, currency: 'USD' }];
        const [row] = priceRows(input);
        assert.strictEqual(input[0].y1, undefined);
        assert.strictEqual(row.register, 10);
    });

    // Host's row across registrars (plan 103): the cheapest first year is OVHcloud's, the cheapest renewal Porkbun's,
    // and three years at one registrar is Porkbun's $33.24, not the $31.36 nobody sells.
    const src = (registrar, day) => ({ registrar, registrar_slug: registrar.toLowerCase(), source_url: `https://${registrar.toLowerCase()}.example/prices`, checked_at: `2026-10-${day}T00:00:00.000Z` });
    const MIXED = {
        tld: 'com', display: '.com', currency: 'USD', register: 9.2, renew: 11.08, transfer: 9.2, three_year: 33.24, five_year: 55.4, registrars: 2,
        checked_at: '2026-10-20T00:00:00.000Z', prices_checked_at: '2026-10-16T00:00:00.000Z',
        price_sources: { register: src('OVHcloud', 20), renew: src('Porkbun', 16), transfer: src('OVHcloud', 20), three_year: src('Porkbun', 16), five_year: src('Porkbun', 16) },
    };

    await check('a row across registrars takes Host\'s three_year and is dated by its oldest price', () => {
        const [row] = priceRows([MIXED]);
        assert.strictEqual(row.y1, 9.2);
        assert.strictEqual(row.y3, 33.24);
        assert.strictEqual(row.y5, 55.4);
        assert.strictEqual(row.as_of, '2026-10-16T00:00:00.000Z');
        assert.strictEqual(row.price_sources.three_year.registrar, 'Porkbun');
        const sorted = priceRows([MIXED, { tld: 'net', currency: 'USD', register: 11, renew: 11, three_year: 33, five_year: 55, registrars: 2 }]);
        assert.deepStrictEqual(sorted.map((r) => r.tld), ['net', 'com'], 'sorted on the one-registrar total');
    });

    await check('a row across registrars without Host\'s totals has none: the mixed sum is never made', () => {
        const [row] = priceRows([{ tld: 'com', currency: 'USD', register: 9.2, renew: 11.08, registrars: 2, checked_at: '2026-10-20T00:00:00.000Z' }]);
        assert.strictEqual(row.y1, 9.2);
        assert.strictEqual(row.y3, null);
        assert.strictEqual(row.y5, null);
        assert.strictEqual(row.as_of, '2026-10-20T00:00:00.000Z', 'an older row without prices_checked_at keeps checked_at');
        const [one] = priceRows([{ tld: 'com', currency: 'USD', register: 9.2, renew: 11.08, registrars: 1 }]);
        assert.strictEqual(one.y3, 31.36, 'one registrar\'s own first year and renewals still add up');
        assert.strictEqual(one.y5, 53.52);
        const [zero] = priceRows([{ ...MIXED, three_year: 0 }]);
        assert.strictEqual(zero.y3, null, 'a 0 total is missing, like a 0 price');
    });

    await check('the price table names each price\'s registrar and the row\'s oldest date; the sum picture skips a mixed row', () => {
        const views = require('../server/views');
        const rows = priceRows([MIXED]);
        const html = views.search({ name: { label: 'sushitruck', ascii: 'sushitruck', display: 'sushitruck' }, check: null, rows, available: 'available' });
        assert.ok(html.includes('$33.24 <small class="dm-at">at Porkbun</small>'), '3 years at Porkbun');
        assert.ok(html.includes('$9.20 <small class="dm-at">at OVHcloud</small>'), 'first year at OVHcloud');
        assert.ok(html.includes('$11.08 <small class="dm-at">at Porkbun</small>'), 'renewal at Porkbun');
        assert.ok(html.includes('<small class="dm-asof">Checked Oct 16, 2026</small>'), 'the row is dated by its oldest price');
        assert.ok(html.includes('Prices checked Oct 16, 2026'), 'the page line too');
        assert.ok(!html.includes('$31.36'), 'never the mixed total');
        const single = views.search({ name: { label: 'x', ascii: 'x', display: 'x' }, check: null, rows: priceRows([{ tld: 'dev', currency: 'USD', register: 8.75, renew: 12.87, registrars: 1, checked_at: '2026-10-22T00:00:00.000Z' }]), available: 'available' });
        assert.ok(!single.includes('class="dm-at"'), 'one registrar needs no "at"');
        const home = views.home({ endings: { tlds: [MIXED, { tld: 'dev', display: '.dev', currency: 'USD', register: 8.75, renew: 12.87, three_year: 34.49, five_year: 60.23, registrars: 2 }] } });
        assert.ok(!home.includes('How three years of .com add up'), 'first year + 2 renewals of two registrars is not drawn as .com\'s total');
        assert.ok(home.includes('How three years of .dev add up'), 'a row whose own numbers add up is drawn instead');
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
