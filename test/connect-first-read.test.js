'use strict';
/**
 * A connection is ready only once its first zone read works. Keys that pass Porkbun's /ping or Cloudflare's
 * /user/tokens/verify but whose domain list is refused (a request-validation answer, a missing Zone: Read, an upstream
 * that is down) are refused in words, and nothing is saved: no Network secret, no connection, no zones. When the list
 * works, the connection is saved as active with its zones. A 200 that carries no list at all is not an empty account: it
 * is refused like an upstream failure, while a real empty list ([] with total_count 0) still connects.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers');
const { startNetwork } = require('./helpers/network');
const { fakePorkbun } = require('./helpers/fake-porkbun');
const { fakeCloudflare } = require('./helpers/fake-cloudflare');
const { createPorkbun } = require('../server/panel/porkbun');
const { createCloudflare } = require('../server/panel/cloudflare');

const API_KEY = 'pk1_example-not-a-real-key-cccccccc';
const SECRET_KEY = 'sk1_example-not-a-real-key-dddddddd';
const CF_TOKEN = 'cf-test-token-first-read-0123456789abcdef';
const STUB = { tlds: async () => ({ tlds: [] }), tld: async () => null, prices: async () => null, lists: async () => ({}), history: async () => null, check: async () => null };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

(async () => {
    const network = await startNetwork();
    const pb = fakePorkbun({ apikey: API_KEY, secretapikey: SECRET_KEY, domains: [{ domain: 'example.com' }] });
    const cf = fakeCloudflare({ token: CF_TOKEN, zones: [{ id: 'z1', name: 'example.org' }] });
    // What the list answers, set per check: null passes through to the stand-in account.
    let pbList = null;
    let cfList = null;
    const pbFetch = (input, init) => (pbList && String(input).endsWith('/domain/listAll') ? pbList() : pb.fetch(input, init));
    const cfFetch = (input, init) => (cfList && new URL(String(input)).pathname === '/client/v4/zones' ? cfList() : cf.fetch(input, init));
    const t = await boot({ host: STUB, tools: STUB, network, providers: { porkbun: createPorkbun({ fetchImpl: pbFetch }), cloudflare: createCloudflare({ fetchImpl: cfFetch }) } });
    const ada = network.addUser('ada');
    const cookie = t.signIn(ada);
    const db = t.store.db;
    const nothingSaved = async () => {
        assert.strictEqual(network.state.secrets.size, 0, 'a secret was stored');
        assert.strictEqual(await db.value('SELECT count(*)::int FROM domains_connections'), 0, 'a connection was saved');
        assert.strictEqual(await db.value('SELECT count(*)::int FROM domains_zones'), 0, 'zones were saved');
    };
    const porkbun = { provider: 'porkbun', label: 'Main', apikey: API_KEY, secretapikey: SECRET_KEY };
    const cloudflare = { provider: 'cloudflare', label: 'Main', token: CF_TOKEN };

    await check('Porkbun keys that pass /ping but whose domain list is refused are not saved, and the page says why', async () => {
        pbList = () => json(400, { status: 'ERROR', message: 'Invalid request: start must be a number.' });
        const r = await t.get('/panel/connect', { cookie, form: porkbun });
        assert.strictEqual(r.status, 422, r.text);
        assert.match(r.text, /Porkbun accepted these keys but did not list your domains: Invalid request/);
        assert.match(r.text, /Nothing was saved\./);
        assert.ok(!r.text.includes(SECRET_KEY) && !r.text.includes(API_KEY));
        await nothingSaved();
    });

    await check('a Cloudflare token that verifies but cannot read zones is not saved', async () => {
        cfList = () => json(403, { success: false, errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }], result: null });
        const r = await t.get('/panel/connect', { cookie, form: cloudflare });
        assert.strictEqual(r.status, 422, r.text);
        assert.match(r.text, /Cloudflare accepted these keys but did not list your domains/);
        assert.match(r.text, /Zone: Read/);
        await nothingSaved();
    });

    await check('a domain list that fails upstream is not saved as ready either', async () => {
        pbList = () => json(503, { status: 'ERROR', message: 'Service unavailable.' });
        const r = await t.get('/panel/connect', { cookie, form: porkbun });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /did not list your domains/);
        await nothingSaved();
    });

    await check('connect-first-read::malformed-list: a Cloudflare 200 without a zone list is no list, and nothing is saved', async () => {
        pbList = null;
        cfList = () => json(200, { success: true, result: null, result_info: { total_count: 1 } });
        const r = await t.get('/panel/connect', { cookie, form: cloudflare });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /Cloudflare accepted these keys but did not list your domains: Cloudflare answered without a list of zones\./);
        assert.match(r.text, /Nothing was saved\./);
        await nothingSaved();
    });

    await check('a Porkbun SUCCESS without a domains array is no list either, and nothing is saved', async () => {
        cfList = null;
        pbList = () => json(200, { status: 'SUCCESS', count: 1 });
        const r = await t.get('/panel/connect', { cookie, form: porkbun });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /Porkbun accepted these keys but did not list your domains: Porkbun answered without a list of domains\./);
        await nothingSaved();
    });

    await check('connect-first-read::duplicate-zone: a zone list naming one zone id twice is refused before anything is saved', async () => {
        pbList = null;
        const zone = { id: 'z1', name: 'example.org', status: 'active', name_servers: [], plan: null };
        cfList = () => json(200, { success: true, errors: [], result: [zone, zone], result_info: { page: 1, per_page: 50, total_pages: 1, count: 2, total_count: 2 } });
        const r = await t.get('/panel/connect', { cookie, form: cloudflare });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /Cloudflare accepted these keys but did not list your domains: Cloudflare listed the same domain twice/);
        assert.match(r.text, /Nothing was saved\./);
        await nothingSaved();
    });

    await check('connect-first-read::duplicate-zone: the same zone id on two pages is refused too', async () => {
        let page = 0;
        cfList = () => json(200, { success: true, errors: [], result: [{ id: 'z1', name: 'example.org' }], result_info: { page: ++page, per_page: 1, total_pages: 2, count: 1, total_count: 2 } });
        const r = await t.get('/panel/connect', { cookie, form: cloudflare });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(page, 2);
        assert.match(r.text, /listed the same domain twice/);
        await nothingSaved();
    });

    await check('connect-first-read::missing-domain: a Porkbun row without a domain name is refused, not dropped', async () => {
        cfList = null;
        pbList = () => json(200, { status: 'SUCCESS', count: 1, domains: [{}] });
        const r = await t.get('/panel/connect', { cookie, form: porkbun });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /Porkbun accepted these keys but did not list your domains: Porkbun listed a domain without its name\./);
        await nothingSaved();
    });

    await check('connect-first-read::missing-domain: a Cloudflare zone without an id is refused as well', async () => {
        pbList = null;
        cfList = () => json(200, { success: true, errors: [], result: [{ name: 'example.org' }], result_info: { page: 1, per_page: 50, total_pages: 1, count: 1, total_count: 1 } });
        const r = await t.get('/panel/connect', { cookie, form: cloudflare });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /Cloudflare listed a domain without its id\./);
        await nothingSaved();
    });

    await check('connect-first-read::missing-domain: a real empty Porkbun list (domains [] and count 0) still connects', async () => {
        cfList = null;
        pbList = () => json(200, { status: 'SUCCESS', count: 0, domains: [] });
        const r = await t.get('/panel/connect', { cookie, form: { ...porkbun, label: 'PB empty' } });
        assert.strictEqual(r.status, 303, r.text);
        const row = await db.maybe("SELECT id, c.status, (SELECT count(*)::int FROM domains_zones z WHERE z.connection_id = c.id) AS zones FROM domains_connections c WHERE c.label = 'PB empty'");
        assert.deepStrictEqual([row.status, row.zones], ['active', 0]);
        assert.strictEqual(network.state.secrets.size, 1);
        // Leave the checks below the account they expect: this connection and its secret go again.
        await db.exec('DELETE FROM domains_connections WHERE id = $1', [row.id]);
        network.state.secrets.clear();
        pbList = null;
    });

    await check('connect-first-read::duplicate-zone: two distinct zone ids connect with both zones', async () => {
        cfList = () => json(200, { success: true, errors: [], result: [{ id: 'z1', name: 'example.org' }, { id: 'z2', name: 'example.net' }], result_info: { page: 1, per_page: 50, total_pages: 1, count: 2, total_count: 2 } });
        const r = await t.get('/panel/connect', { cookie, form: { ...cloudflare, label: 'Two' } });
        assert.strictEqual(r.status, 303, r.text);
        const rows = await db.many("SELECT z.zone_id FROM domains_zones z JOIN domains_connections c ON c.id = z.connection_id WHERE c.label = 'Two' ORDER BY z.zone_id");
        assert.deepStrictEqual(rows.map((x) => x.zone_id), ['z1', 'z2']);
        const row = await db.maybe("SELECT id FROM domains_connections WHERE label = 'Two'");
        await db.exec('DELETE FROM domains_connections WHERE id = $1', [row.id]);
        network.state.secrets.clear();
        cfList = null;
    });

    await check('connect-first-read::duplicate-zone: a sync listing a zone twice keeps the zones it had', async () => {
        const a = await t.get('/panel/connect', { cookie, form: { ...cloudflare, label: 'Sync twice' } });
        assert.strictEqual(a.status, 303, a.text);
        const conn = await db.maybe("SELECT id FROM domains_connections WHERE label = 'Sync twice'");
        const zone = { id: 'z9', name: 'example.info' };
        cfList = () => json(200, { success: true, errors: [], result: [zone, zone], result_info: { page: 1, per_page: 50, total_pages: 1, count: 2, total_count: 2 } });
        const r = await t.get(`/panel/c/${conn.id}/sync`, { cookie, form: {} });
        assert.notStrictEqual(r.headers.get('location'), '/panel?done=synced', r.text);
        const rows = await db.many('SELECT z.zone_id, c.status FROM domains_zones z JOIN domains_connections c ON c.id = z.connection_id WHERE c.id = $1', [conn.id]);
        assert.deepStrictEqual(rows.map((x) => [x.zone_id, x.status]), [['z1', 'active']]);
        await db.exec('DELETE FROM domains_connections WHERE id = $1', [conn.id]);
        network.state.secrets.clear();
        cfList = null;
    });

    await check('once the list works, the connection is saved as active with its zones', async () => {
        pbList = null;
        cfList = null;
        const a = await t.get('/panel/connect', { cookie, form: porkbun });
        assert.strictEqual(a.status, 303, a.text);
        const b = await t.get('/panel/connect', { cookie, form: cloudflare });
        assert.strictEqual(b.status, 303, b.text);
        const rows = await db.many('SELECT c.provider, c.status, z.name FROM domains_connections c JOIN domains_zones z ON z.connection_id = c.id ORDER BY c.provider');
        assert.deepStrictEqual(rows.map((x) => [x.provider, x.status, x.name]), [['cloudflare', 'active', 'example.org'], ['porkbun', 'active', 'example.com']]);
        assert.strictEqual(network.state.secrets.size, 2);
        assert.deepStrictEqual([...pb.leaks, ...cf.leaks], []);
    });

    await check('a sync whose list comes back without an array keeps the zones it had', async () => {
        const conn = await db.maybe("SELECT id FROM domains_connections WHERE provider = 'cloudflare'");
        cfList = () => json(200, { success: true, result: null, result_info: { total_count: 1 } });
        const r = await t.get(`/panel/c/${conn.id}/sync`, { cookie, form: {} });
        assert.notStrictEqual(r.headers.get('location'), '/panel?done=synced', r.text);
        const rows = await db.many('SELECT z.name, c.status FROM domains_zones z JOIN domains_connections c ON c.id = z.connection_id WHERE c.id = $1', [conn.id]);
        assert.deepStrictEqual(rows.map((x) => [x.name, x.status]), [['example.org', 'active']]);
        cfList = null;
    });

    await check('an account that really has no zones (result [] and total_count 0) still connects', async () => {
        cfList = () => json(200, { success: true, errors: [], result: [], result_info: { page: 1, per_page: 50, total_pages: 0, count: 0, total_count: 0 } });
        const r = await t.get('/panel/connect', { cookie, form: { ...cloudflare, label: 'Empty' } });
        assert.strictEqual(r.status, 303, r.text);
        const row = await db.maybe("SELECT c.status, (SELECT count(*)::int FROM domains_zones z WHERE z.connection_id = c.id) AS zones FROM domains_connections c WHERE c.label = 'Empty'");
        assert.deepStrictEqual([row.status, row.zones], ['active', 0]);
        assert.strictEqual(network.state.secrets.size, 3);
        cfList = null;
    });

    await check('a Cloudflare records page without a result array is refused, not shown as an empty zone', async () => {
        const client = createCloudflare({ fetchImpl: async () => json(200, { success: true, result: null }) });
        await assert.rejects(client.records(CF_TOKEN, 'z1'), (err) => err.code === 'provider.malformed' && err.status === 502);
    });

    await t.close();
    await network.close();
    done();
})();
