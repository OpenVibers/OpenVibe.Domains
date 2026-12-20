'use strict';
// Domains' public pages described once with openvibe-shared/seo-types (plan-seo-agents §1 adoption): each answer is
// plain and under 160 characters with reading ease 60+, each page has one absolute https canonical, the home carries
// WebSite + Organization JSON-LD, the endings are CollectionPages and the API page is TechArticle + HowTo, the
// Markdown twins and Link headers name the indexable pages, the sitemap comes from the same descriptions, and the
// noindex search page names no twin.
//   node test/seo-types-conformance.test.js
const assert = require('assert');
const { describe, readingEase } = require('openvibe-shared/seo-types');
const seoPages = require('../server/seo-pages');
const { boot } = require('./helpers');

const jsonLdTypes = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1])['@type']);

const LIST = [
    { tld: 'com', display: '.com', kind: 'generic', currency: 'USD', register: 9.2, renew: 11.08, transfer: 9.2, five_year: 55.4, registrars: 2, checked_at: '2026-10-22T15:16:02.303Z' },
    { tld: 'dev', display: '.dev', kind: 'generic', currency: 'USD', register: 8.75, renew: 12.87, transfer: 12.87, five_year: 60.23, registrars: 2, checked_at: '2026-10-22T15:16:02.303Z' },
];
const PRICES = [
    { registrar: 'Porkbun', registrar_slug: 'porkbun', tld: 'dev', display: '.dev', kind: 'generic', currency: 'USD', register: 8.75, renew: 12.87, transfer: 12.87, five_year: 60.23, checked_at: '2026-10-22T15:16:02.303Z' },
];
const HISTORY = {
    ok: true, domain: 'example.com',
    snapshots: [{
        facts: { registrar: 'Example Registrar', created: '1995-08-14T04:00:00.000Z', expires: '2026-08-13T04:00:00.000Z', status: ['client transfer prohibited'] },
        first_seen: '2026-10-01T00:00:00.000Z', last_seen: '2026-10-28T00:00:00.000Z', seen: 2,
    }],
    changes: [], lookups: 42, first_seen: '2026-10-01T00:00:00.000Z',
};
const host = {
    async tlds() { return { tlds: LIST, next_cursor: null }; },
    async tld(t) {
        if (t !== 'dev' && t !== 'com') return null;
        return { tld: t, display: `.${t}`, kind: 'generic', currency: 'USD', prices: PRICES.filter((p) => p.tld === t), history: [] };
    },
    async check(name) {
        return {
            label: String(name).split('.')[0], labelDisplay: String(name).split('.')[0], tld: 'dev', name: String(name), display: String(name),
            status: 'available', registrar: null, created: null, expires: null, server: null, reason: null, cached: false, prices: PRICES,
        };
    },
};
const tools = {
    async history(domain) { return { ...HISTORY, domain }; },
    async lists() { return { most_looked_up: [] }; },
};
const fakeRelease = () => {
    const full = { release: 'abc1234', released_at: '2026-10-28T12:00:00.000Z' };
    return {
        release: full.release,
        full: () => full,
        mount(app) {
            app.get('/release.json', (_req, res) => res.json(full));
            app.post('/release-metrics', (_req, res) => res.status(204).end());
        },
    };
};

const STATIC_MODES = [
    ['home', ['WebSite', 'Organization']],
    ['endings', ['CollectionPage']],
    ['developers', ['TechArticle', 'HowTo']],
];

(async () => {
    // The type system's rules, for every described page (static, dynamic and noindex).
    for (const [mode, types] of STATIC_MODES) {
        const page = seoPages.pageOf(mode);
        assert.ok(page, `${mode} is described`);
        assert.deepStrictEqual(page.problems, [], `${mode}: ${JSON.stringify(page.problems)}`);
        assert.deepStrictEqual(describe(seoPages.INPUTS[mode]).problems, [], `${mode} is deterministic`);
        assert.ok(page.answer.length <= 160, `${mode} answer length`);
        assert.ok(readingEase(page.answer) >= 60, `${mode} answer reading ease ${readingEase(page.answer)}`);
        assert.match(page.url, /^https:\/\/openvibe\.domains\//, `${mode} canonical`);
        assert.ok(page.head.includes('rel="canonical"'), `${mode} head canonical`);
        assert.ok(page.linkHeader.includes('rel="alternate"; type="text/markdown"'), `${mode} link header twin`);
        assert.ok(page.sitemap && page.sitemap.loc === page.url, `${mode} sitemap entry`);
        for (const type of types) assert.ok(page.jsonLd.some((x) => x['@type'] === type), `${mode} JSON-LD ${type}`);
    }
    const dynamic = [
        ['tld', seoPages.tldPage({ tld: 'dev', display: '.dev', updated: '2026-10-28' }), 'index, follow'],
        ['domain', seoPages.domainPage({ id: 'example.com', titleName: 'example.com', indexable: true }), 'index, follow'],
        ['domain-no-history', seoPages.domainPage({ id: 'example.com', titleName: 'example.com', indexable: false }), 'noindex, follow'],
        ['search', seoPages.searchPage({ full: 'sushitruck.com' }), 'noindex, follow'],
    ];
    for (const [name, page, robots] of dynamic) {
        assert.deepStrictEqual(page.problems, [], `${name}: ${JSON.stringify(page.problems)}`);
        assert.ok(page.answer.length <= 160 && readingEase(page.answer) >= 60, `${name} answer is plain and short`);
        assert.match(page.url, /^https:\/\/openvibe\.domains\//, `${name} canonical`);
        assert.strictEqual(page.robots, robots, `${name} robots`);
    }
    assert.strictEqual(seoPages.pageOf('private'), null, 'an unknown mode has no description');
    assert.strictEqual(seoPages.domainPage({ id: 'example.com', indexable: false }).indexable, false, 'a domain with no history is not indexed');
    assert.ok(seoPages.sitemapEntries({ endings: LIST, updated: '2026-10-28' }).map((x) => x.loc).includes(seoPages.tldPage({ tld: 'dev', display: '.dev' }).sitemap.loc), 'sitemap entries cover every ending');

    const t = await boot({ host, tools, release: fakeRelease() });
    try {
        const cases = [
            ['/', seoPages.pageOf('home'), 'index, follow', ['WebSite', 'Organization']],
            ['/tld', seoPages.pageOf('endings'), 'index, follow', ['CollectionPage']],
            ['/developers', seoPages.pageOf('developers'), 'index, follow', ['TechArticle', 'HowTo']],
            ['/tld/dev', seoPages.tldPage({ tld: 'dev', display: '.dev' }), 'index, follow', ['CollectionPage']],
            ['/d/example.com', seoPages.domainPage({ id: 'example.com', titleName: 'example.com', indexable: true }), 'index, follow', ['WebPage']],
        ];
        for (const [path, page, robots, types] of cases) {
            const r = await t.get(path);
            assert.strictEqual(r.status, 200, `${path}: status`);
            assert.equal((r.text.match(/<title>/g) || []).length, 1, `${path}: one title`);
            // seo.headTags appends the site suffix only while the whole title fits in 60 characters.
            const title = `${page.title}${page.title.length + ' · OpenVibe.Domains'.length <= 60 ? ' · OpenVibe.Domains' : ''}`;
            assert.ok(r.text.includes(`<title>${title}</title>`), `${path}: described title`);
            assert.ok(r.text.includes(`<meta name="description" content="${page.answer}">`), `${path}: answer is the description`);
            assert.ok(r.text.includes(`<link rel="canonical" href="${page.url}">`), `${path}: described canonical`);
            assert.equal((r.text.match(/<link rel="canonical"/g) || []).length, 1, `${path}: one canonical`);
            assert.ok(r.text.includes(`<meta name="robots" content="${robots}">`), `${path}: described robots`);
            for (const type of types) assert.ok(jsonLdTypes(r.text).includes(type), `${path}: ${type} JSON-LD`);
            const link = r.headers.get('link') || '';
            assert.ok(link.includes(page.linkHeader), `${path}: Link header from the description`);
            const twinUrl = new URL(page.url);
            const twinPath = twinUrl.pathname === '/' ? '/index.md' : `${twinUrl.pathname}.md`;
            assert.ok(r.text.includes(`<link rel="alternate" type="text/markdown" href="https://openvibe.domains${twinPath}">`), `${path}: head twin link`);
            const twin = await t.get(twinPath);
            assert.strictEqual(twin.status, 200, `${path}: Markdown twin`);
            assert.match(twin.headers.get('content-type') || '', /^text\/markdown/);
            const md = twin.text;
            assert.ok(md.startsWith('---\n') && md.includes(`canonical: "${page.url}"`), `${path}: twin front matter`);
            assert.ok(md.includes('## For AI agents'), `${path}: twin carries the agent block`);
        }

        // The name lookup is noindex: it names no twin in its head or Link header, and its description stays off the sitemap.
        const search = await t.get('/search?q=sushitruck');
        assert.strictEqual(search.status, 200);
        assert.ok(search.text.includes('<meta name="robots" content="noindex, follow">'), 'search stays noindex');
        assert.ok(!search.text.includes('rel="alternate" type="text/markdown"'), 'search names no Markdown twin in its head');
        assert.ok(!(search.headers.get('link') || '').includes('text/markdown'), 'search names no Markdown twin in its Link header');

        const sm = await t.get('/sitemap.xml');
        assert.strictEqual(sm.status, 200);
        for (const loc of ['https://openvibe.domains/', 'https://openvibe.domains/tld', 'https://openvibe.domains/developers', 'https://openvibe.domains/tld/dev']) {
            assert.ok(sm.text.includes(`<loc>${loc}</loc>`), `sitemap has ${loc}`);
        }
        assert.ok(sm.text.includes('<lastmod>2026-10-28</lastmod>'), 'lastmod comes from the release day');
        assert.ok(!sm.text.includes('/search</loc>'), 'the noindex lookup page is not in the sitemap');
        console.log('seo-types conformance: Domains pages described once, twins and sitemap from the same objects: passed');
    } finally { await t.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
