'use strict';

/** The two data clients: URL shapes, cache hit/expiry, the cap, a timeout, and a failure as null + one log line. */
const assert = require('assert');
const { createHost } = require('../server/data/host');
const { createTools } = require('../server/data/tools');
const { check, done } = require('./helpers');

const jsonResponse = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const quiet = { warn: () => {} };

(async () => {
    await check('host.tld: one call inside the TTL, two after it', async () => {
        let now = 1_000;
        let calls = 0;
        const urls = [];
        const host = createHost({
            baseUrl: 'http://host.test',
            fetchImpl: async (url) => { calls++; urls.push(String(url)); return jsonResponse({ tld: { tld: 'dev' } }); },
            now: () => now,
            cacheMs: { tld: 1_000 },
            log: quiet,
        });
        assert.strictEqual((await host.tld('dev')).tld, 'dev');
        assert.strictEqual((await host.tld('dev')).tld, 'dev');
        assert.strictEqual(calls, 1);
        assert.strictEqual(urls[0], 'http://host.test/api/v1/catalog/domains/dev');
        now += 1_001;
        await host.tld('dev');
        assert.strictEqual(calls, 2);
    });

    await check('a missing Host ending is asked once per day, including simultaneous readers', async () => {
        const day = 24 * 60 * 60_000;
        let now = 10_000, offered = false, calls = 0;
        const logs = [];
        const host = createHost({
            baseUrl: 'http://host.test', now: () => now,
            fetchImpl: async () => {
                calls++;
                return offered ? jsonResponse({ tld: { tld: 'notreal' } }) : { ok: false, status: 404 };
            },
            log: { warn: (line) => logs.push(line) },
        });
        assert.deepStrictEqual(await Promise.all([host.tld('notreal'), host.tld('.NOTREAL'), host.tld('notreal')]), [null, null, null]);
        assert.strictEqual(calls, 1);
        now += day - 1;
        assert.strictEqual(await host.tld('notreal'), null);
        assert.strictEqual(calls, 1);
        assert.deepStrictEqual(logs, [], 'a 404 is not a Host outage');
        now++;
        offered = true;
        assert.deepStrictEqual(await host.tld('notreal'), { tld: 'notreal' });
        assert.strictEqual(calls, 2, 'look again after the day; a newly offered ending is visible');
        assert.deepStrictEqual(logs, []);
    });

    await check('host.tld asks for the ending it is given; a www label is part of it', async () => {
        const asked = [];
        const host = createHost({
            baseUrl: 'http://host.test', now: () => 1000,
            fetchImpl: async (url) => {
                const ending = decodeURIComponent(String(url).split('/').at(-1));
                asked.push(ending);
                return ending === 'com' ? jsonResponse({ tld: { tld: 'com' } }) : { ok: false, status: 404 };
            },
            log: quiet,
        });
        assert.strictEqual(await host.tld('www.com'), null, 'www.com is not com');
        assert.strictEqual(await host.tld('.WWW.com'), null, 'case and a leading dot share the key');
        assert.deepStrictEqual(asked, ['www.com']);
        assert.deepStrictEqual(await host.tld('com'), { tld: 'com' });
        assert.deepStrictEqual(asked, ['www.com', 'com']);
        assert.strictEqual(await host.tld('not an ending'), null);
        assert.strictEqual(asked.length, 2, 'an invalid ending is not sent to Host');
    });

    await check('name-check traffic does not evict an ending’s negative answer', async () => {
        let calls = 0;
        const host = createHost({
            baseUrl: 'http://host.test', now: () => 1000, maxCacheEntries: 2,
            fetchImpl: async (url) => {
                if (String(url).includes('/check?')) return jsonResponse({ check: { status: 'unknown' } });
                calls++;
                return { ok: false, status: 404 };
            },
            log: quiet,
        });
        assert.strictEqual(await host.tld('notreal'), null);
        await host.check('a');
        await host.check('b');
        await host.check('c');
        assert.strictEqual(await host.tld('notreal'), null);
        assert.strictEqual(calls, 1, 'separate ending cache preserves the day window');
    });

    await check('transient TLD failures retry at growing pauses capped at an hour, and recover', async () => {
        let now = 0, calls = 0, recovered = false;
        const logs = [];
        const host = createHost({
            baseUrl: 'http://host.test', now: () => now, cacheMs: { tld: 1000 },
            fetchImpl: async () => {
                calls++;
                return recovered ? jsonResponse({ tld: { tld: 'dev' } }) : { ok: false, status: 503 };
            },
            log: { warn: (line) => logs.push({ at: now, line }) },
        });
        assert.deepStrictEqual(await Promise.all([host.tld('dev'), host.tld('dev')]), [null, null]);
        assert.strictEqual(calls, 1);
        for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
            const before = calls;
            now += minutes * 60_000 - 1;
            assert.strictEqual(await host.tld('dev'), null);
            assert.strictEqual(calls, before, 'do not ask before the retry boundary');
            now++;
            if (minutes === 60 && before === 8) recovered = true;
            const result = await host.tld('dev');
            assert.strictEqual(calls, before + 1);
            if (recovered) assert.deepStrictEqual(result, { tld: 'dev' });
            else assert.strictEqual(result, null);
        }
        assert.ok(recovered);
        assert.ok(logs.length > 1);
        for (let i = 0; i < logs.length; i++) {
            assert.match(logs[i].line, /Host TLD \.dev failed: HTTP 503/);
            if (i) assert.ok(logs[i].at - logs[i - 1].at >= 60 * 60_000, 'at most one log per ending per hour');
        }
        const before = calls;
        assert.deepStrictEqual(await host.tld('dev'), { tld: 'dev' });
        assert.strictEqual(calls, before, 'success uses its normal cache');
        now += 1000;
        recovered = false;
        await host.tld('dev');
        assert.strictEqual(calls, before + 1);
        now += 59_999;
        await host.tld('dev');
        assert.strictEqual(calls, before + 1);
        now++;
        recovered = true;
        await host.tld('dev');
        assert.strictEqual(calls, before + 2, 'new outage starts at the initial retry pause');
    });

    await check('only a 404 is kept for a day; a 429, other refusal, cut-off body, transport or timeout failure retries, separately by ending', async () => {
        let now = 0;
        const calls = {};
        const logs = [];
        const kinds = ['busy', 'refused', 'invalid', 'network', 'timeout'];
        const host = createHost({
            baseUrl: 'http://host.test', now: () => now, timeoutMs: 10,
            fetchImpl: async (url) => {
                const ending = String(url).split('/').at(-1);
                calls[ending] = (calls[ending] || 0) + 1;
                if (calls[ending] === 1) {
                    if (ending === 'busy') return { ok: false, status: 429 };
                    if (ending === 'refused') return { ok: false, status: 403 };
                    if (ending === 'invalid') return { ok: true, status: 200, text: async () => '{"tld":{"tld":"inv' };
                    if (ending === 'network') throw new Error('fixture transport error');
                    if (ending === 'timeout') return { ok: true, status: 200, text: () => new Promise(() => {}) };
                }
                return jsonResponse({ tld: { tld: ending } });
            },
            log: { warn: (line) => logs.push(line) },
        });
        for (const ending of kinds) assert.strictEqual(await host.tld(ending), null);
        assert.strictEqual(logs.length, kinds.length, 'failure logging is independent per ending');
        assert.match(logs[0], /Host TLD \.busy failed: HTTP 429/);
        now = 59_999;
        for (const ending of kinds) assert.strictEqual(await host.tld(ending), null);
        assert.deepStrictEqual(calls, { busy: 1, refused: 1, invalid: 1, network: 1, timeout: 1 }, 'the back-off pause holds');
        now++;
        for (const ending of kinds) assert.deepStrictEqual(await host.tld(ending), { tld: ending }, `.${ending} is asked again after a minute, not a day`);
        assert.deepStrictEqual(calls, { busy: 2, refused: 2, invalid: 2, network: 2, timeout: 2 });
        assert.strictEqual(logs.length, kinds.length);
    });

    await check('a 429 while a known ending refreshes shows it again after a minute', async () => {
        let now = 0, limited = false, calls = 0;
        const host = createHost({
            baseUrl: 'http://host.test', now: () => now,
            fetchImpl: async () => { calls++; return limited ? { ok: false, status: 429 } : jsonResponse({ tld: { tld: 'com' } }); },
            log: quiet,
        });
        assert.deepStrictEqual(await host.tld('com'), { tld: 'com' });
        now += 10 * 60_000;
        limited = true;
        assert.strictEqual(await host.tld('com'), null, 'the rate-limited request itself fails');
        limited = false;
        now += 60_000;
        assert.deepStrictEqual(await host.tld('com'), { tld: 'com' }, '.com is back once Host has room again');
        assert.strictEqual(calls, 3);
    });

    await check('an evicted 404 is asked again once and stays not found', async () => {
        let calls = 0;
        const host = createHost({
            baseUrl: 'http://host.test', now: () => 1000, maxCacheEntries: 1,
            fetchImpl: async (url) => {
                calls++;
                return String(url).endsWith('/dev') ? jsonResponse({ tld: { tld: 'dev' } }) : { ok: false, status: 404 };
            },
            log: quiet,
        });
        assert.strictEqual(await host.tld('notreal'), null);
        assert.deepStrictEqual(await host.tld('dev'), { tld: 'dev' });
        assert.strictEqual(await host.tld('notreal'), null);
        assert.strictEqual(await host.tld('notreal'), null);
        assert.strictEqual(calls, 3, 'eviction costs one extra call, never a wrong answer');
    });

    await check('host.check: a 2-minute TTL by default', async () => {
        let now = 5_000;
        let calls = 0;
        const host = createHost({
            baseUrl: 'http://host.test',
            fetchImpl: async () => { calls++; return jsonResponse({ check: { status: 'available' } }); },
            now: () => now,
            log: quiet,
        });
        await host.check('sushitruck');
        await host.check('sushitruck');
        assert.strictEqual(calls, 1);
        now += 2 * 60_000 + 1;
        await host.check('sushitruck');
        assert.strictEqual(calls, 2);
    });

    await check('host list and check build the documented URLs', async () => {
        const urls = [];
        const host = createHost({
            baseUrl: 'http://host.test/',
            fetchImpl: async (url) => { urls.push(String(url)); return jsonResponse({ tlds: [], next_cursor: null }); },
            log: quiet,
        });
        await host.tlds({ sort: 'popular' });
        await host.tlds({ q: 'dev', kind: 'generic', sort: 'register', page: 2 });
        await host.check('münchen.de');
        assert.strictEqual(urls[0], 'http://host.test/api/v1/catalog/domains?sort=popular');
        assert.strictEqual(urls[1], 'http://host.test/api/v1/catalog/domains?q=dev&kind=generic&sort=register&cursor=100');
        assert.match(urls[2], /\/api\/v1\/catalog\/domains\/check\?name=m%C3%BCnchen\.de$/);
    });

    await check('host: a failure is null, logged once, and not cached', async () => {
        const logs = [];
        let calls = 0;
        const host = createHost({
            baseUrl: 'http://host.test',
            fetchImpl: async () => { calls++; throw new Error('connection refused'); },
            log: { warn: (line) => logs.push(line) },
        });
        assert.strictEqual(await host.check('example.com'), null);
        assert.strictEqual(await host.check('example.com'), null);
        assert.strictEqual(calls, 2);
        assert.strictEqual(logs.length, 2);
        assert.match(logs[0], /^\[domains\] Host check failed: connection refused/);
    });

    await check('host: a timeout answers null quickly', async () => {
        const host = createHost({
            baseUrl: 'http://host.test',
            fetchImpl: () => new Promise(() => {}),
            timeoutMs: 25,
            log: quiet,
        });
        const started = Date.now();
        assert.strictEqual(await host.check('example.com'), null);
        assert.ok(Date.now() - started < 1_000, 'the timeout did not end the wait');
    });

    await check('the cache keeps its cap, oldest insertion out', async () => {
        let calls = 0;
        const host = createHost({
            baseUrl: 'http://host.test',
            fetchImpl: async () => { calls++; return jsonResponse({ check: { status: 'unknown' } }); },
            now: () => 1,
            cacheMs: { check: 60_000 },
            maxCacheEntries: 2,
            log: quiet,
        });
        await host.check('a');
        await host.check('b');
        await host.check('c');
        assert.strictEqual(calls, 3);
        await host.check('a');
        assert.strictEqual(calls, 4, 'the oldest entry should have been evicted');
    });

    await check('tools.history: normalized domain, cached ten minutes, URL encoded', async () => {
        let now = 10_000;
        let calls = 0;
        const urls = [];
        const tools = createTools({
            baseUrl: 'http://tools.test',
            fetchImpl: async (url) => { calls++; urls.push(String(url)); return jsonResponse({ domain: 'example.com', snapshots: [] }); },
            now: () => now,
            log: quiet,
        });
        assert.strictEqual((await tools.history('Example.COM.')).domain, 'example.com');
        await tools.history('example.com');
        assert.strictEqual(calls, 1);
        assert.strictEqual(urls[0], 'http://tools.test/api/v1/domains/example.com');
        now += 10 * 60_000 + 1;
        await tools.history('example.com');
        assert.strictEqual(calls, 2);
    });

    await check('tools.lists: limit is passed and cached', async () => {
        let calls = 0;
        const urls = [];
        const tools = createTools({
            baseUrl: 'http://tools.test',
            fetchImpl: async (url) => { calls++; urls.push(String(url)); return jsonResponse({ most_looked_up: [], expiring_soon: [] }); },
            log: quiet,
        });
        await tools.lists({ limit: 5 });
        await tools.lists({ limit: 5 });
        assert.strictEqual(calls, 1);
        assert.strictEqual(urls[0], 'http://tools.test/api/v1/domains/?limit=5');
    });

    await check('tools: a failure is null and logged', async () => {
        const logs = [];
        const tools = createTools({
            baseUrl: 'http://tools.test',
            fetchImpl: async () => { throw new Error('bad gateway'); },
            log: { warn: (line) => logs.push(line) },
        });
        assert.strictEqual(await tools.history('example.com'), null);
        assert.strictEqual(logs.length, 1);
        assert.match(logs[0], /^\[domains\] Tools history failed: bad gateway/);
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
