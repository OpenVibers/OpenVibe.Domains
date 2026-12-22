'use strict';
/**
 * Server request analytics wiring (plan-analytics-1219 P1, Domains): with ANALYTICS_INGEST_URL unset the
 * collector builder returns null and nothing is mounted; configured, requests are counted with the
 * service token scoped network.analytics.ingest, visitors are salted hashes (never a raw address) and
 * no account is named; a half-configured env (ingest without a visitor key) stays off instead of
 * throwing at boot.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const { createAnalyticsCollector } = require('../server/analytics');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const CONFIG = { baseUrl: 'https://openvibe.domains', oauth: { clientId: 'domains', clientSecret: 'shh' }, networkInternalUrl: 'http://network.test' };
const silent = { warn() {}, log() {}, error() {} };

function fakeFetch(calls) {
    return async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) {
            calls.tokens.push({ url: u, body: String(init.body || '') });
            return new Response(JSON.stringify({ access_token: 'svc-token-1', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        calls.ingest.push({
            url: u,
            auth: init.headers && typeof init.headers.get === 'function' ? init.headers.get('authorization') : (init.headers || {}).authorization,
            body: JSON.parse(String(init.body || '{}')),
        });
        return new Response(null, { status: 202 });
    };
}

function builder(over = {}) {
    return createAnalyticsCollector({ config: CONFIG, log: silent, ...over });
}

async function get(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
    });
}

(async () => {
    const saved = { url: process.env.ANALYTICS_INGEST_URL, key: process.env.ANALYTICS_VISITOR_KEY };
    try {
        delete process.env.ANALYTICS_INGEST_URL;
        delete process.env.ANALYTICS_VISITOR_KEY;
        assert.strictEqual(builder(), null, 'no ingest URL: no collector');

        const warns = [];
        process.env.ANALYTICS_INGEST_URL = 'https://network.test/api/v1/analytics/ingest';
        assert.strictEqual(createAnalyticsCollector({ config: CONFIG, log: { warn: (m) => warns.push(String(m)), log() {}, error() {} } }), null, 'ingest without a visitor key: no collector');
        assert.ok(warns.length >= 1, 'the half-configured env is logged');

        process.env.ANALYTICS_VISITOR_KEY = VISITOR_KEY;
        const noCredsWarns = [];
        assert.strictEqual(createAnalyticsCollector({
            config: { ...CONFIG, oauth: { clientId: 'domains', clientSecret: '' } },
            log: { warn: (m) => noCredsWarns.push(String(m)), log() {}, error() {} },
        }), null, 'configured without OAuth secret: no collector mounted');
        assert.ok(noCredsWarns.length >= 1, 'missing service credentials are warned about');
        assert.strictEqual(createAnalyticsCollector({
            config: { ...CONFIG, networkInternalUrl: '' },
            log: silent,
        }), null, 'configured without Network internal URL: no collector mounted');
        const calls = { tokens: [], ingest: [] };
        const collector = builder({ fetchImpl: fakeFetch(calls) });
        assert.ok(collector, 'configured env: collector built');
        const app = express();
        app.set('trust proxy', 2);
        app.use(collector);
        const api = express.Router();
        api.get('/search', (req, res) => res.send('api ok'));
        app.use('/api/v1', api);
        app.get('/api/v1/domains/:name', (req, res) => res.send('ok'));
        app.get('/search', (req, res) => res.send('page ok'));
        const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        const UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0';
        const proxied = (ip, extra = {}) => ({ 'x-forwarded-for': ip, 'user-agent': UA, ...extra });
        try {
            assert.strictEqual(await get(server.address().port, '/api/v1/domains/example', proxied('203.0.113.10')), 200);
            assert.strictEqual(await get(server.address().port, '/api/v1/search?q=secret', proxied('203.0.113.10')), 200);
            assert.strictEqual(await get(server.address().port, '/search?q=private', proxied('203.0.113.10')), 200);
            assert.strictEqual(await get(server.address().port, '/search?q=second', proxied('203.0.113.99')), 200);
            assert.strictEqual(await get(server.address().port, '/search?q=direct', { 'user-agent': UA }), 200);
            assert.strictEqual(await get(server.address().port, '/search', proxied('203.0.113.11', { 'user-agent': 'MysteryClient/1.0' })), 200);
            assert.strictEqual(await get(server.address().port, '/search', proxied('203.0.113.12', { dnt: '1' })), 200);
            assert.strictEqual(await get(server.address().port, '/search', proxied('203.0.113.13', { 'sec-gpc': '1' })), 200);
            assert.strictEqual(await get(server.address().port, '/nope/secret?token=raw'), 404);
            await collector.flush();
            await collector.stop();
        } finally { server.close(); }
        assert.strictEqual(calls.tokens.length, 1, 'one service token fetched');
        assert.ok(calls.tokens[0].body.includes('network.analytics.ingest'), `token scoped to ingest: ${calls.tokens[0].body}`);
        assert.strictEqual(calls.ingest.length, 1, 'one ingest batch');
        assert.strictEqual(calls.ingest[0].url, 'https://network.test/api/v1/analytics/ingest');
        assert.strictEqual(calls.ingest[0].auth, 'Bearer svc-token-1');
        const events = calls.ingest[0].body.events;
        assert.strictEqual(events.length, 9, 'all nine events in the batch');
        const [e, apiSearch, pageSearch, otherVisitor, direct, unknown, dnt, gpc, unmatched] = events;
        assert.strictEqual(e.site, 'openvibe.domains', 'canonical host (the collector rejects short site names)');
        assert.strictEqual(e.route, '/api/v1/domains/:name', 'full route template, not the requested name');
        assert.strictEqual(e.method, 'GET');
        assert.strictEqual(e.status, 200);
        assert.match(e.visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
        assert.strictEqual(e.account, null, 'no account named by the collector alone');
        assert.strictEqual(apiSearch.route, '/api/v1/search', 'mount prefix kept on the API search template');
        assert.strictEqual(pageSearch.route, '/search', 'page search keeps its own template');
        assert.strictEqual(apiSearch.visitor, pageSearch.visitor, 'same trusted client and user agent: same daily hash');
        assert.notStrictEqual(otherVisitor.visitor, pageSearch.visitor, 'different trusted clients with the same user agent stay distinct');
        assert.match(otherVisitor.visitor, /^[0-9a-f]{64}$/);
        assert.strictEqual(direct.visitor, null, 'untrusted direct request: no visitor id invented from loopback');
        assert.strictEqual(direct.session, null, 'untrusted direct request: no session id');
        assert.strictEqual(unknown.client_class, 'unknown', 'unknown user agent stays unknown');
        assert.strictEqual(unknown.account, null);
        assert.strictEqual(dnt.anonymous, true, 'DNT:1 is anonymous');
        assert.strictEqual(dnt.visitor, null);
        assert.strictEqual(dnt.session, null);
        assert.strictEqual(gpc.anonymous, true, 'Sec-GPC:1 is anonymous');
        assert.strictEqual(gpc.visitor, null);
        assert.strictEqual(gpc.session, null);
        assert.strictEqual(unmatched.route, null, 'unmatched route has no raw path');
        assert.strictEqual(unmatched.status, 404);
        const raw = JSON.stringify(calls.ingest[0].body);
        assert.ok(!raw.includes('127.0.0.1') && !raw.includes('203.0.113'), 'no raw address in the batch');
        assert.ok(!raw.includes('q=secret') && !raw.includes('q=private') && !raw.includes('token=raw') && !raw.includes('/nope/secret'), 'no raw path or query in the batch');
        console.log('analytics-collect: env-gated Domains collector trusts only proxied client addresses, keeps templates, honors DNT/GPC, and never emits raw paths; unset or half-configured stays off');
    } finally {
        if (saved.url === undefined) delete process.env.ANALYTICS_INGEST_URL; else process.env.ANALYTICS_INGEST_URL = saved.url;
        if (saved.key === undefined) delete process.env.ANALYTICS_VISITOR_KEY; else process.env.ANALYTICS_VISITOR_KEY = saved.key;
    }
})().catch((e) => { console.error(e); process.exit(1); });
