'use strict';

/**
 * Domains is wired to openvibe-sdk's analytics.forService (the SDK has the long test of the collector itself):
 * the real app, configured, counts an API request under its mount prefix (/api/v1/search, never /search) with the
 * Network service token, and the lifecycle's stop delivers it; in a restore drill nothing is mounted.
 */
const assert = require('assert');
const http = require('http');
const configLib = require('../server/config');
const { createLifecycle } = require('../server');
const { boot, check, done } = require('./helpers');
const { startNetwork } = require('./helpers/network');

const LIST = [{ tld: 'dev', display: '.dev', kind: 'generic', currency: 'USD', register: 8.75, renew: 12.87, transfer: 12.87, five_year: 60.23, registrars: 1, checked_at: '2026-10-22T15:16:02.303Z' }];
const host = { tlds: async () => LIST, tld: async () => null, check: async () => ({ status: 'available', prices: [] }) };
const tools = { lists: async () => ({ ok: true, most_looked_up: [], expiring_soon: [], min_lookups: 5 }), history: async () => null };

(async () => {
    const received = [];
    const ingest = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => { received.push({ auth: req.headers.authorization, body: JSON.parse(raw || '{}') }); res.writeHead(202).end(); });
    });
    await new Promise((resolve) => ingest.listen(0, '127.0.0.1', resolve));
    process.env.ANALYTICS_INGEST_URL = `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`;
    process.env.ANALYTICS_VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');

    await check('configured: an API request is counted under /api/v1 and sent on stop', async () => {
        const t = await boot({ host, tools });
        try {
            assert.ok(t.ctx.analytics, 'the collector is mounted');
            const res = await t.get('/api/v1/search?q=example', { headers: { 'x-forwarded-for': '203.0.113.7' } });
            assert.strictEqual(res.status, 200);
            await createLifecycle({ ctx: t.ctx, exit() {}, signals: false }).stop();
            const events = received.flatMap((r) => r.body.events || []);
            const one = events.find((e) => e.route === '/api/v1/search');
            assert.ok(one, `counted as /api/v1/search (got ${JSON.stringify(events.map((e) => e.route))})`);
            assert.strictEqual(one.site, 'openvibe.domains');
            assert.ok(/^Bearer \S+$/.test(received[0].auth), 'sent with the service token');
            assert.ok(!JSON.stringify(events).includes('203.0.113.7') && !JSON.stringify(events).includes('example'), 'no raw address or query');
        } finally {
            await t.close();
        }
    });

    await check('a restore drill mounts nothing', async () => {
        const network = await startNetwork();
        const config = configLib.load({ NODE_ENV: 'test', BASE_URL: 'https://openvibe.domains', DOMAINS_DRILL: '1', OV_NETWORK_URL: network.url, OV_NETWORK_INTERNAL_URL: network.url, OV_OAUTH_CLIENT_SECRET: 'domains-secret' });
        const t = await boot({ config, network, host, tools });
        try {
            assert.strictEqual(t.ctx.analytics, null);
        } finally {
            await t.close();
            await network.close();
        }
    });

    await new Promise((resolve) => ingest.close(resolve));
    done();
})();
