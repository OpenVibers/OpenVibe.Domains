'use strict';

/**
 * Price rows from OpenVibe.Host's catalog (register, renew, transfer, three_year, five_year,
 * registrars, price_sources, prices_checked_at, currency, checked_at, tld, display, kind) into
 * what a visitor compares:
 *
 *   y1    first year                 = register
 *   y3    three years                = register + 2 * renew for one registrar's own row;
 *                                      the catalog's three_year for a row across registrars
 *   y5    five years                 = the catalog's five_year when it has one and the row has
 *                                      both prices, else register + 4 * renew for one registrar's own row
 *   trap  renew >= 2 * register and renew - register >= 5: the cheap first year whose
 *         renewal is the real price
 *   as_of the row's oldest price check (prices_checked_at), else checked_at
 *
 * A row across registrars (no `registrar`, `registrars` > 1) holds each price's cheapest at any
 * registrar, so its first year and renewal can be two registrars' prices: adding them gives a
 * total nobody sells. Its y3/y5 are Host's totals at one registrar, or null when Host has none.
 * A price of 0 is missing. Host's totals count only on a row whose first year and renewal are both prices: one made
 * from a 0 or an absent price (Host puts the first year in for an absent renewal) is missing too.
 *
 * Only USD rows are compared; other currencies are kept after them and flagged
 * `currency_other: true`. Sorted by y3 ascending, rows without a y3 last, stable otherwise.
 * Every money value is rounded to cents.
 */

const num = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};
// A tiny half-cent nudge absorbs binary floating point (1.005 + 2 * 2.005 is 5.014999… in IEEE
// 754, but a registrar's decimal total is 5.015, and money rounds half up).
const cents = (n) => Math.round((n + 1e-9) * 100) / 100;

function priceRows(rows) {
    const list = (Array.isArray(rows) ? rows : []).map((row, index) => {
        const r = row && typeof row === 'object' ? row : {};
        // A price of 0 means the registrar does not sell that ending: treat it as missing.
        const registerRaw = num(r.register);
        const renewRaw = num(r.renew);
        const threeYearRaw = num(r.three_year);
        const fiveYearRaw = num(r.five_year);
        const register = registerRaw === 0 ? null : registerRaw;
        const renew = renewRaw === 0 ? null : renewRaw;
        const across = typeof r.registrar !== 'string' && Number(r.registrars) > 1;
        // Host's totals are made from a first year and renewals. A 0 one is in them (11.08 + 2 * 0 is an $11.08
        // "three years" nobody sells), and so is a missing one: Host puts the first year in for an absent renewal
        // (9.20 + 2 * 9.20 is a $27.60 the registrar never offered). So a row keeps Host's totals only when both its
        // first year and its renewal are prices. A one-registrar total across registrars also cannot be below the
        // cheapest first year plus the cheapest renewals; one that is came from an invalid price, and is missing
        // until Host's is valid.
        const complete = register != null && renew != null;
        const hostTotal = (raw, renewals) => {
            if (raw == null || raw === 0 || !complete) return null;
            if (across && cents(raw) < cents(register + renewals * renew)) return null;
            return raw;
        };
        const threeYear = hostTotal(threeYearRaw, 2);
        const fiveYear = hostTotal(fiveYearRaw, 4);
        const own = !across && complete;
        const y1 = register == null ? null : cents(register);
        const y3 = across ? (threeYear == null ? null : cents(threeYear))
            : (own ? cents(register + 2 * renew) : null);
        const y5 = fiveYear != null ? cents(fiveYear) : (own ? cents(register + 4 * renew) : null);
        const trap = register != null && renew != null && renew >= 2 * register && renew - register >= 5;
        const out = { ...r, y1, y3, y5, trap, as_of: r.prices_checked_at || r.checked_at || null, _index: index };
        // Only the rows that are not compared carry the flag; a USD row is the normal case.
        if (r.currency !== 'USD') out.currency_other = true;
        return out;
    });

    list.sort((a, b) => {
        // USD first. Only USD rows are compared on y3; other currencies keep the host's order after them.
        if (a.currency_other !== b.currency_other) return a.currency_other ? 1 : -1;
        if (a.currency_other) return a._index - b._index;
        const ay = a.y3 == null ? Infinity : a.y3;
        const by = b.y3 == null ? Infinity : b.y3;
        if (ay !== by) return ay < by ? -1 : 1;
        return a._index - b._index;
    });

    return list.map(({ _index, ...row }) => row);
}

module.exports = { priceRows };
