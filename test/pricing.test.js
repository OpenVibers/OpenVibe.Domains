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

    // pricing::zero-renewal-source. Host keeps a 0 renewal: OVHcloud $9.20/$12 and Porkbun $11.08/$0 come back as renew 0
    // and three years $11.08 at Porkbun (11.08 + 2 * 0). That is no offer; once the 0 is gone (Porkbun $11.08/$11.08,
    // OVHcloud $9.20/$13) Porkbun's $33.24 is.
    await check('pricing::zero-renewal-source: a total made from a 0 price is missing until Host\'s is valid', () => {
        const ZERO = {
            tld: 'com', display: '.com', currency: 'USD', register: 9.2, renew: 0, transfer: 9.2, three_year: 11.08, five_year: 11.08, registrars: 2,
            checked_at: '2026-10-20T00:00:00.000Z', prices_checked_at: '2026-10-16T00:00:00.000Z',
            price_sources: { register: src('OVHcloud', 20), renew: src('Porkbun', 16), transfer: src('OVHcloud', 20), three_year: src('Porkbun', 16), five_year: src('Porkbun', 16) },
        };
        const [row] = priceRows([ZERO]);
        assert.strictEqual(row.y1, 9.2);
        assert.strictEqual(row.y3, null, 'no $11.08 for three years');
        assert.strictEqual(row.y5, null, 'no $11.08 for five years');
        const sorted = priceRows([ZERO, { tld: 'net', currency: 'USD', register: 11, renew: 11, three_year: 33, five_year: 55, registrars: 2 }]);
        assert.deepStrictEqual(sorted.map((r) => r.tld), ['net', 'com'], 'the invalid total never ranks first');
        // Host drops the 0 from its cheapest renewal but still ranks the 0-made total: below the floor, still missing.
        const [floor] = priceRows([{ ...ZERO, renew: 12, price_sources: { ...ZERO.price_sources, renew: src('OVHcloud', 20) } }]);
        assert.strictEqual(floor.y3, null, '$11.08 is below $9.20 + 2 × $12');
        assert.strictEqual(floor.y5, null);
        // Valid again: Porkbun $11.08/$11.08, OVHcloud $9.20/$13.
        const [valid] = priceRows([{ ...ZERO, renew: 11.08, three_year: 33.24, five_year: 55.4 }]);
        assert.strictEqual(valid.y3, 33.24);
        assert.strictEqual(valid.y5, 55.4);

        const views = require('../server/views');
        const html = views.search({ name: { label: 'sushitruck', ascii: 'sushitruck', display: 'sushitruck' }, check: null, rows: priceRows([ZERO]), available: 'available' });
        assert.ok(!html.includes('$11.08'), 'no $11.08 offer in the table');
        assert.ok(!html.includes('$0.00'), 'a 0 renewal is a dash, not $0.00');
        assert.ok(!html.includes('at Porkbun'), 'no registrar named beside a missing price');
        assert.ok(html.includes('$9.20 <small class="dm-at">at OVHcloud</small>'), 'the first year still names its registrar');

        // The registrar page: Porkbun's own row with a 0 renewal has no totals (Host's five years 11.08 + 4 × 0 too),
        // OVHcloud's $33.20 is the cheapest to keep.
        const prices = priceRows([
            { registrar: 'Porkbun', currency: 'USD', register: 11.08, renew: 0, five_year: 11.08, checked_at: '2026-10-16T00:00:00.000Z' },
            { registrar: 'OVHcloud', currency: 'USD', register: 9.2, renew: 12, five_year: 57.2, checked_at: '2026-10-20T00:00:00.000Z' },
        ]);
        assert.deepStrictEqual(prices.map((r) => [r.registrar, r.y3, r.y5]), [['OVHcloud', 33.2, 57.2], ['Porkbun', null, null]]);
        const page = views.tld({ tld: { tld: 'com', display: '.com', kind: 'generic', currency: 'USD', prices, history: [] } });
        assert.ok(!page.includes('$0.00'), 'no $0.00 renewal on the registrar page');
        assert.ok(!page.includes('$11.08</span><span role="cell" data-l="5 years">') && !/data-l="5 years">\$11\.08/.test(page), 'no $11.08 five years');
        assert.ok(/data-l="3 years" class="dm-y3">\$33\.20/.test(page), 'OVHcloud $33.20 for three years');
    });

    // pricing::missing-renewal-source. OVHcloud $9.20 and Porkbun $11.08 first years, neither states a renewal: Host's
    // row has renew null, and its three years is OVHcloud's 9.20 + 2 × 9.20 (the first year put in for the renewal),
    // $27.60, an offer OVHcloud's own page never makes. A total needing a missing price is null; with an explicit $9.20
    // renewal, $27.60 is OVHcloud's real three years.
    await check('pricing::missing-renewal-source: a Host total made without a renewal is missing', () => {
        const NO_RENEW = {
            tld: 'com', display: '.com', currency: 'USD', register: 9.2, renew: null, transfer: 9.2, three_year: 27.6, five_year: 46, registrars: 2,
            checked_at: '2026-10-20T00:00:00.000Z', prices_checked_at: '2026-10-16T00:00:00.000Z',
            price_sources: { register: src('OVHcloud', 20), renew: null, transfer: src('OVHcloud', 20), three_year: src('OVHcloud', 20), five_year: src('OVHcloud', 20) },
        };
        const [row] = priceRows([NO_RENEW]);
        assert.strictEqual(row.y1, 9.2);
        assert.strictEqual(row.y3, null, 'no $27.60 for three years');
        assert.strictEqual(row.y5, null, 'no $46.00 for five years');
        const [absent] = priceRows([{ ...NO_RENEW, renew: undefined }]);
        assert.strictEqual(absent.y3, null, 'an absent renewal key is missing too');
        const [noFirst] = priceRows([{ ...NO_RENEW, register: null, renew: 9.2 }]);
        assert.strictEqual(noFirst.y3, null, 'so is a total made without a first year');
        const sorted = priceRows([NO_RENEW, { tld: 'net', currency: 'USD', register: 11, renew: 11, three_year: 33, five_year: 55, registrars: 2 }]);
        assert.deepStrictEqual(sorted.map((r) => r.tld), ['net', 'com'], 'the made-up total never ranks first');

        const views = require('../server/views');
        const html = views.search({ name: { label: 'sushitruck', ascii: 'sushitruck', display: 'sushitruck' }, check: null, rows: priceRows([NO_RENEW]), available: 'available' });
        assert.ok(!html.includes('$27.60'), 'no $27.60 offer in the table');
        assert.ok(!html.includes('$46.00'), 'no $46.00 offer in the table');
        assert.ok(html.includes('$9.20 <small class="dm-at">at OVHcloud</small>'), 'the first year still names its registrar');
        assert.ok(!/data-l="3 years" class="dm-y3">[^<]*<small/.test(html), 'no registrar named beside the missing three years');

        // The registrar page: OVHcloud's own row without a renewal has no five years (Host's 9.20 + 4 × 9.20 = $46).
        const [own] = priceRows([{ registrar: 'OVHcloud', currency: 'USD', register: 9.2, renew: null, three_year: 27.6, five_year: 46, checked_at: '2026-10-20T00:00:00.000Z' }]);
        assert.strictEqual(own.y3, null);
        assert.strictEqual(own.y5, null, 'no five-year estimate from the first year alone');

        // Valid: OVHcloud states a $9.20 renewal, so $27.60 is its three years.
        const [valid] = priceRows([{ ...NO_RENEW, renew: 9.2, price_sources: { ...NO_RENEW.price_sources, renew: src('OVHcloud', 20) } }]);
        assert.strictEqual(valid.y3, 27.6);
        assert.strictEqual(valid.y5, 46);
        const [validOwn] = priceRows([{ registrar: 'OVHcloud', currency: 'USD', register: 9.2, renew: 9.2, five_year: 46 }]);
        assert.deepStrictEqual([validOwn.y3, validOwn.y5], [27.6, 46]);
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
