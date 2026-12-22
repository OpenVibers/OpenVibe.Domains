'use strict';
/**
 * One description per public Domains page (openvibe-shared/seo-types): the head, JSON-LD, Markdown twin links and
 * sitemap entry all come from the same object. The answers are plain sentences under 160 characters; tests assert
 * `problems` is empty and every page is served with its described title, description, canonical and robots.
 */
const { describe } = require('openvibe-shared/seo-types');
const rooms = require('openvibe-shared/rooms');

const SITE = 'domains';
const ROOM_LINE = rooms.get('domains').line;
const DEFAULT_BASE = 'https://openvibe.domains';
const baseOf = (baseUrl) => String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '') || DEFAULT_BASE;

const INPUTS = Object.freeze({
    home: Object.freeze({
        type: 'home',
        site: SITE,
        path: '/',
        title: ROOM_LINE,
        answer: 'Price any domain name at every registrar. See the real cost for one, three and five years, and spot renewal traps.',
        searchUrl: 'https://openvibe.domains/search?q={q}',
    }),
    endings: Object.freeze({
        type: 'listing',
        site: SITE,
        path: '/tld',
        title: 'Every ending, cheapest to keep',
        answer: 'See every domain ending we price, sorted by what three years really cost. Prices come from each registrar.',
    }),
    developers: Object.freeze({
        type: 'doc',
        site: SITE,
        path: '/developers',
        title: 'The Domains API',
        answer: 'Read domain prices, availability and history as open JSON. There is no key and no sign-in.',
        steps: Object.freeze([
            Object.freeze({ name: 'Price a name', text: 'Send GET /api/v1/search?q=sushitruck for availability and every ending.' }),
            Object.freeze({ name: 'Read one ending', text: 'Send GET /api/v1/tlds/dev for each registrar and its price history.' }),
            Object.freeze({ name: 'Read one domain', text: 'Send GET /api/v1/domains/example.com for its public history and prices.' }),
        ]),
    }),
});

/** Describe one input with its robots rule kept beside the described page's head, JSON-LD and sitemap entry. */
function build(input, baseUrl = DEFAULT_BASE) {
    const robots = input.robots || 'index, follow';
    const siteUrl = baseOf(baseUrl);
    const withSite = { ...input, siteUrl };
    if (input.type === 'home') withSite.searchUrl = `${siteUrl}/search?q={q}`;
    const page = describe({ ...withSite, robots });
    return { ...page, robots, indexable: robots.startsWith('index') };
}

function staticPages() {
    const out = {};
    for (const [mode, input] of Object.entries(INPUTS)) out[mode] = build(input);
    return Object.freeze(out);
}

const PAGES = staticPages();
const pageCache = new Map();

/** The described static public page for a mode ('home', 'endings', 'developers'), on the configured base URL. */
function pageOf(mode, baseUrl = DEFAULT_BASE) {
    if (!Object.prototype.hasOwnProperty.call(INPUTS, mode)) return null;
    const base = baseOf(baseUrl);
    if (base === DEFAULT_BASE) return PAGES[mode];
    if (!pageCache.has(base)) {
        const out = {};
        for (const [m, input] of Object.entries(INPUTS)) out[m] = build(input, base);
        pageCache.set(base, Object.freeze(out));
    }
    return pageCache.get(base)[mode] || null;
}

/** One domain ending's page: every registrar's prices and their history. */
function tldPage({ tld, display = '', updated = null } = {}, baseUrl = DEFAULT_BASE) {
    const name = display || `.${tld}`;
    return build({
        type: 'listing',
        site: SITE,
        path: `/tld/${encodeURIComponent(String(tld || ''))}`,
        title: `${name} domain prices: every registrar, 1, 3 and 5 years`,
        answer: 'See what this ending costs at every registrar. Compare the first year, renewal and the real three-year total.',
        ...(updated ? { updated } : {}),
    }, baseUrl);
}

/** A name lookup result: not indexed, and no twin is named for it. */
function searchPage({ full = '' } = {}, baseUrl = DEFAULT_BASE) {
    return build({
        type: 'item',
        site: SITE,
        path: '/search',
        title: `${full}: price and availability`,
        answer: 'Check whether a domain name is free and compare what every ending costs to register and keep.',
        robots: 'noindex, follow',
    }, baseUrl);
}

/** One domain's public record and history; search engines index it only when there is a history to read. */
function domainPage({ id, titleName = '', indexable = false, updated = null } = {}, baseUrl = DEFAULT_BASE) {
    const full = titleName || id || '';
    return build({
        type: 'item',
        site: SITE,
        path: `/d/${encodeURIComponent(String(id || ''))}`,
        title: `${full}: public record and history`,
        answer: 'Read the public record and history of a domain name. See what its ending costs at each registrar.',
        robots: indexable ? 'index, follow' : 'noindex, follow',
        ...(updated ? { updated } : {}),
    }, baseUrl);
}

/** Sitemap entries built from the same descriptions: home, every ending listing, developers and each ending. */
function sitemapEntries({ endings = [], updated = null, baseUrl = DEFAULT_BASE } = {}) {
    const extra = updated ? { updated } : {};
    const base = baseOf(baseUrl);
    const described = [
        [build({ ...INPUTS.home, ...extra }, base), { changefreq: 'daily', priority: 1.0 }],
        [build({ ...INPUTS.endings, ...extra }, base), { changefreq: 'weekly', priority: 0.8 }],
        [build({ ...INPUTS.developers, ...extra }, base), { changefreq: 'monthly', priority: 0.5 }],
        ...(endings || []).filter((t) => t && typeof t.tld === 'string' && t.tld).map((t) => [
            tldPage({ tld: t.tld, display: t.display, updated }, base),
            { changefreq: 'weekly', priority: 0.8 },
        ]),
    ];
    return described.map(([page, hints]) => ({ ...page.sitemap, ...hints }));
}

module.exports = { SITE, ROOM_LINE, DEFAULT_BASE, INPUTS, PAGES, pageOf, tldPage, searchPage, domainPage, sitemapEntries };
