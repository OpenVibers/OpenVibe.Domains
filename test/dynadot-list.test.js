'use strict';
// Dynadot's domain list (12-09): GET /restful/v2/domains?page=&page_size=, signed over the path and its query with an
// empty request id as an empty line; JSON back. An account with no domains (the saved account, Codex 12-09: HTTP 200 and
// zero domains) is an empty list, not an unreadable answer; more than a page is read to the end.
const assert = require('assert');
const crypto = require('crypto');
const { LISTS } = require('../server/registrar-clients');

const creds = { apiKey: 'dd-key-sentinel', apiSecret: 'dd-secret-sentinel' };
function fakeDynadot(pages) {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
        const u = new URL(String(url));
        calls.push(u.pathname + u.search);
        const want = crypto.createHmac('sha256', creds.apiSecret).update(`${creds.apiKey}\n${u.pathname}${u.search}\n\n`, 'utf8').digest('base64');
        const h = options.headers || {};
        if (u.pathname !== '/restful/v2/domains' || h['x-signature'] !== want) {
            return { ok: false, status: 400, headers: { get: () => 'application/json' }, async text() { return '{"code":400,"message":"Invalid signature"}'; } };
        }
        const page = Number(u.searchParams.get('page'));
        const body = pages[page - 1] || { code: 200, message: 'Success', data: {} };
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, async text() { return JSON.stringify(body); } };
    };
    return { calls, fetchImpl };
}

(async () => {
    const empty = fakeDynadot([{ code: 200, message: 'Success', data: {} }]);
    assert.deepStrictEqual(await LISTS.dynadot(creds, { fetchImpl: empty.fetchImpl }), [], 'no domains is an empty list');

    const full = Array.from({ length: 100 }, (_, i) => ({ domainName: `name${i}.example` }));
    const two = fakeDynadot([{ code: 200, data: { domainInfo: full } }, { code: 200, data: { domainInfo: [{ domainName: 'last.example' }] } }]);
    const names = await LISTS.dynadot(creds, { fetchImpl: two.fetchImpl });
    assert.strictEqual(names.length, 101, 'every page is read');
    assert.deepStrictEqual(two.calls, ['/restful/v2/domains?page=1&page_size=100', '/restful/v2/domains?page=2&page_size=100']);

    const refused = fakeDynadot([{ code: 401, message: 'IP not allowed for this key' }]);
    await assert.rejects(() => LISTS.dynadot(creds, { fetchImpl: refused.fetchImpl }), /IP not allowed for this key/, 'Dynadot\'s own reason is said');
    console.log('dynadot-list: the paged, signed list; no domains is empty; a refusal says why: passed');
})().catch((e) => { console.error(e); process.exit(1); });
