'use strict';
/**
 * Entry-level validation in each provider's zone list: a bad entry (a null row, an empty object, a row mixed in
 * with good ones) is provider.malformed, refused whole — never a generic crash, never a zone with an empty id,
 * never quietly dropped. A real empty list and a good entry still come through unchanged.
 */
const assert = require('assert');
const { check, done } = require('./helpers');
const { createCloudflare } = require('../server/panel/cloudflare');
const { createPorkbun } = require('../server/panel/porkbun');

const CF_TOKEN = 'cf-test-token-zone-entries-0123456789';
const PB_TOKEN = JSON.stringify({ apikey: 'pk1_example-not-a-real-key-cccccccc', secretapikey: 'sk1_example-not-a-real-key-dddddddd' });
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const cfWith = (result) => createCloudflare({
    fetchImpl: async () => json({ success: true, errors: [], result, result_info: { page: 1, per_page: 50, total_pages: 1, count: result.length, total_count: result.length } }),
});
const pbWith = (domains) => createPorkbun({
    fetchImpl: async () => json({ status: 'SUCCESS', count: domains.length, domains }),
});
const malformed = (err) => err && err.code === 'provider.malformed' && err.status === 502;

(async () => {
    await check('a null Cloudflare zone entry is provider.malformed, not a generic crash', async () => {
        await assert.rejects(cfWith([null]).zones(CF_TOKEN), malformed);
    });

    await check('an empty Cloudflare zone entry is provider.malformed, not a zone with an empty id', async () => {
        await assert.rejects(cfWith([{}]).zones(CF_TOKEN), malformed);
        await assert.rejects(cfWith([{ id: 'z1', name: 'example.org' }, null]).zones(CF_TOKEN), malformed);
    });

    await check('a null Porkbun domain entry is provider.malformed, not a nameless zone', async () => {
        await assert.rejects(pbWith([null]).zones(PB_TOKEN), malformed);
    });

    await check('an empty Porkbun domain entry is provider.malformed, not a nameless zone', async () => {
        await assert.rejects(pbWith([{}]).zones(PB_TOKEN), malformed);
        await assert.rejects(pbWith([{ domain: 'example.com' }, {}]).zones(PB_TOKEN), malformed);
    });

    await check('good zone entries and a real empty list still come through unchanged', async () => {
        assert.deepStrictEqual(await cfWith([]).zones(CF_TOKEN), []);
        const cf = await cfWith([{ id: 'z1', name: 'Example.ORG', status: 'active', name_servers: ['ada.ns.cloudflare.com'], plan: { name: 'Free' } }]).zones(CF_TOKEN);
        assert.deepStrictEqual(cf, [{ id: 'z1', name: 'example.org', status: 'active', name_servers: ['ada.ns.cloudflare.com'], plan: 'Free' }]);
        assert.deepStrictEqual(await pbWith([]).zones(PB_TOKEN), []);
        const pb = await pbWith([{ domain: 'Example.com.', status: 'ACTIVE' }]).zones(PB_TOKEN);
        assert.deepStrictEqual(pb, [{ id: 'example.com', name: 'example.com', status: 'ACTIVE', name_servers: [], plan: null }]);
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
