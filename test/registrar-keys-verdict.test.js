'use strict';
/**
 * A registrar row is ready only when its domain list answers (plan new 153, 12-09: Dynadot's account read answered 200
 * while its list answered 400 with the same keys, and the Setup test could not say which half was wrong).
 *
 *   - a refused list stays "failed", even when the keys sign in to the account; the line then says the keys work;
 *   - a refused list whose keys the account read turns down too says to check the keys;
 *   - an account read that cannot tell (5xx, an unreadable answer, no answer) adds nothing, never "the keys work";
 *   - a list that could not be reached, or that answered, makes no account read at all;
 *   - the account read is signed like every Dynadot call, and no key is in the line;
 *   - a list refused so late that the account read would not fit in the test's 15 s makes no account read, so the failed
 *     answer reaches Network before its proxy stops waiting (20 s) and the row's dot reads it.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers');
const { createSettings, TEST_BUDGET_MS } = require('../server/settings');
const { ACCOUNT_TIMEOUT_MS } = require('../server/registrar-clients');

const KEY = 'dd-key-sentinel';
const SECRET = 'dd-secret-sentinel';
const NS = 'domains.registrars';

const reply = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: () => 'application/json' },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
});

/** A stand-in Dynadot: `list` and `account` are what each route answers (a function that throws is no answer). */
function fakeDynadot({ list, account }) {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
        const u = new URL(String(url));
        const path = u.pathname + u.search;
        calls.push(u.pathname);
        const want = crypto.createHmac('sha256', SECRET).update(`${KEY}\n${path}\n\n`, 'utf8').digest('base64');
        if ((options.headers || {})['x-signature'] !== want) return reply(400, { code: 400, message: 'Invalid signature' });
        const answer = u.pathname === '/restful/v2/domains' ? list : u.pathname === '/restful/v2/accounts/info' ? account : null;
        if (!answer) return reply(404, { code: 404, message: 'no such route' });
        return typeof answer === 'function' ? answer() : answer;
    };
    return { calls, fetchImpl };
}

const LIST_REFUSED = reply(400, { code: 400, message: 'The list must be fully qualified' });
const ACCOUNT_OK = reply(200, { code: 200, message: 'Success', data: { account_info: { username: 'someone' } } });

(async () => {
    const t = await boot();
    const env = { DYNADOT_API_KEY: KEY, DYNADOT_API_SECRET: SECRET };
    const run = async (answers, now) => {
        const fake = fakeDynadot(answers);
        const settings = createSettings({ db: t.store.db, env, fetchImpl: fake.fetchImpl, ...(now ? { now } : {}) });
        await settings.ready;
        const out = await settings.test(NS, 'dynadot_api_key');
        for (const secret of [KEY, SECRET]) assert.ok(!out.detail.includes(secret), 'no key in the line');
        assert.ok(!out.detail.includes('\n') && out.detail.length <= 300, 'one line the Setup tab shows whole');
        return { out, calls: fake.calls };
    };

    await check('keys that sign in do not make a refused list ready, and the line says the keys work', async () => {
        const { out, calls } = await run({ list: LIST_REFUSED, account: ACCOUNT_OK });
        assert.strictEqual(out.ok, false, out.detail);
        assert.match(out.detail, /^failed — Dynadot said: Dynadot answered 400: The list must be fully qualified/);
        assert.match(out.detail, /The keys work .* only the domain list was refused, so this is not ready\.$/);
        assert.deepStrictEqual(calls, ['/restful/v2/domains', '/restful/v2/accounts/info'], 'the list, then one signed account read');
    });

    await check('keys the account read turns down too: the line says to check them', async () => {
        for (const account of [reply(401, { code: 401, message: 'IP not allowed' }), reply(200, { code: 403, message: 'Forbidden' })]) {
            const { out } = await run({ list: LIST_REFUSED, account });
            assert.strictEqual(out.ok, false);
            assert.match(out.detail, /Dynadot turned the keys down on its account read too: check them/);
            assert.ok(!/The keys work/.test(out.detail));
        }
    });

    await check('an account read that cannot tell adds nothing', async () => {
        const unsure = [
            reply(500, 'oops'),
            reply(429, { code: 429, message: 'slow down' }),
            reply(200, 'not json'),
            reply(200, { message: 'Success' }),
            () => { throw new Error('socket hang up'); },
        ];
        for (const account of unsure) {
            const { out } = await run({ list: LIST_REFUSED, account });
            assert.strictEqual(out.ok, false);
            assert.strictEqual(out.detail, 'failed — Dynadot said: Dynadot answered 400: The list must be fully qualified', out.detail);
        }
    });

    await check('an unreachable list or a list that answered makes no account read', async () => {
        const gone = await run({ list: () => { throw new Error('ECONNRESET'); }, account: ACCOUNT_OK });
        assert.strictEqual(gone.out.ok, false);
        assert.match(gone.out.detail, /could not be reached\.$/);
        assert.deepStrictEqual(gone.calls, ['/restful/v2/domains']);

        const fine = await run({ list: reply(200, { code: 200, message: 'Success', data: {} }), account: ACCOUNT_OK });
        assert.strictEqual(fine.out.ok, true, fine.out.detail);
        assert.deepStrictEqual(fine.calls, ['/restful/v2/domains']);
    });

    await check('a busy, failing or unreadable list was not refused: no account read, no "the keys work"', async () => {
        const notRefused = [
            [reply(503, 'Service Unavailable'), /^failed — Dynadot said: Dynadot answered 503\.$/],
            [reply(502, { message: 'Bad gateway' }), /^failed — Dynadot said: Dynadot answered 502: Bad gateway$/],
            [reply(429, { code: 429, message: 'Too many requests' }), /^failed — Dynadot said: Dynadot answered 429: Too many requests$/],
            [reply(200, { code: 500, message: 'Internal error' }), /^failed — Dynadot said: Dynadot refused: Internal error$/],
            [reply(200, '<html>maintenance</html>'), /^failed — Dynadot said: Dynadot answered in a shape we cannot read\.$/],
        ];
        for (const [list, line] of notRefused) {
            const { out, calls } = await run({ list, account: ACCOUNT_OK });
            assert.strictEqual(out.ok, false, out.detail);
            assert.match(out.detail, line);
            assert.deepStrictEqual(calls, ['/restful/v2/domains'], `no account read after: ${out.detail}`);
        }
        // A list Dynadot refused by the answer's own code (HTTP 200, code 401) still asks the account read.
        const refused = await run({ list: reply(200, { code: 401, message: 'Unauthorized' }), account: ACCOUNT_OK });
        assert.match(refused.out.detail, /^failed — Dynadot said: Dynadot refused: Unauthorized The keys work/);
        assert.deepStrictEqual(refused.calls, ['/restful/v2/domains', '/restful/v2/accounts/info']);
    });

    await check('a list refused too late for the account read to fit in the test budget makes no account read', async () => {
        // A clock the stand-in list moves on: the list answers 400 after `took` ms of the test.
        const slowList = (took) => {
            const clock = { at: 1_000_000 };
            return { now: () => clock.at, list: () => { clock.at += took; return LIST_REFUSED; } };
        };
        const late = slowList(TEST_BUDGET_MS - ACCOUNT_TIMEOUT_MS + 1);
        const tooLate = await run({ list: late.list, account: ACCOUNT_OK }, late.now);
        assert.strictEqual(tooLate.out.ok, false);
        assert.strictEqual(tooLate.out.detail, 'failed — Dynadot said: Dynadot answered 400: The list must be fully qualified', tooLate.out.detail);
        assert.deepStrictEqual(tooLate.calls, ['/restful/v2/domains'], 'no account read once it cannot finish inside the budget');

        const justInTime = slowList(TEST_BUDGET_MS - ACCOUNT_TIMEOUT_MS);
        const inTime = await run({ list: justInTime.list, account: ACCOUNT_OK }, justInTime.now);
        assert.strictEqual(inTime.out.ok, false);
        assert.match(inTime.out.detail, /The keys work/);
        assert.deepStrictEqual(inTime.calls, ['/restful/v2/domains', '/restful/v2/accounts/info']);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
