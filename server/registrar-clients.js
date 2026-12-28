'use strict';

/**
 * One client per registrar (plan §AB.19): each one can list the domains the account holds, and that list is the test
 * of the row. A read is cheap, changes nothing and costs no money.
 *
 * Every client answers with the same shape: a list of domain names. A failure is an Error whose words say what the
 * registrar said; the caller redacts the key before the words reach the owner or a log.
 *
 *   cloudflare   GET  /client/v4/zones                Bearer <token>
 *   porkbun      POST /domain/listAll                 apikey + secretapikey in the body
 *   namecheap    GET  /xml.response?command=namecheap.domains.getList     ApiUser + ApiKey in the query
 *   gandi        GET  /v5/domain/domains              Bearer <personal access token>
 *   dynadot      GET  /restful/v2/domains?page=&page_size=   Bearer <api key> + an X-Signature the secret makes
 *   spaceship    GET  /api/v1/domains                 X-Api-Key + X-Api-Secret headers
 *
 * The answers are read the way each registrar answers (JSON for most, XML for Namecheap). A registrar that answers in a
 * shape we do not know gives an error that says so, never a wrong list.
 *
 * Only the list makes a row ready. When the list is refused (registrar.refused: not unreachable, busy or unreadable),
 * ACCOUNT_CHECKS (where a registrar has one) makes one more read-only call with the same keys, so the owner learns which
 * half is wrong: the keys, or the list request itself.
 * 12-09: Dynadot's account read answered 200 while its list answered 400 with the same pair; a working account read
 * never stands in for a working list.
 */
const crypto = require('crypto');

const TIMEOUT_MS = 10_000;
const MAX_PAGES = 5;
// The account read runs after a refused list, inside the same Setup test, so it gets less time than a list page.
const ACCOUNT_TIMEOUT_MS = 5_000;
// The answers that mean the keys were turned down; a missing route (404), a busy registrar (429) or a 5xx say nothing.
const KEY_REFUSALS = new Set([400, 401, 403]);

/** An error the owner can act on, with the words the registrar used. */
class RegistrarError extends Error {
    constructor(message, code = 'registrar.refused') {
        super(message);
        this.code = code;
    }
}

/** The names in a JSON answer, whatever shape the registrar used. */
function namesFromJson(data) {
    const list = Array.isArray(data) ? data
        : Array.isArray(data && data.domains) ? data.domains
            : Array.isArray(data && data.items) ? data.items
                : Array.isArray(data && data.result) ? data.result
                    : Array.isArray(data && data.data) ? data.data : null;
    if (!list) return null;
    return list.map((d) => {
        if (typeof d === 'string') return d.trim().toLowerCase();
        if (!d || typeof d !== 'object') return '';
        const name = d.domain || d.name || d.domain_name || (d.domain && d.domain.name) || '';
        return String(name || '').trim().toLowerCase();
    }).filter(Boolean);
}

/**
 * The names in an XML answer. Two shapes are in use: the name is the element's own text (Namecheap's <Domain>),
 * or it sits in a <name> inside the element (Dynadot's <domain><name>). Both are read here.
 */
function namesFromXml(text) {
    const out = [];
    const direct = /<(?:Domain|domainname)>([^<]+)<\/(?:Domain|domainname)>/g;
    let m = direct.exec(text);
    while (m) { out.push(m[1].trim().toLowerCase()); m = direct.exec(text); }
    // A <domain> block carries its name in a <name> element (Dynadot).
    const blocks = /<domain>([\s\S]*?)<\/domain>/g;
    let b = blocks.exec(text);
    while (b) {
        const name = /<name>([^<]+)<\/name>/.exec(b[1]);
        if (name) out.push(name[1].trim().toLowerCase());
        b = blocks.exec(text);
    }
    return out;
}

/** The first error message in an XML answer, if the registrar refused. */
function errorFromXml(text) {
    const m = /<(?:Error1|Error)>([^<]+)<\/(?:Error1|Error)>/.exec(text);
    return m ? m[1].trim() : null;
}

/** A fetch with a timeout that never throws a raw network error at the owner. */
async function get(fetchImpl, url, options = {}, timeoutMs = TIMEOUT_MS) {
    let res;
    try {
        res = await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        throw new RegistrarError(timedOut ? 'The registrar did not answer in time.' : 'The registrar could not be reached.', 'registrar.unreachable');
    }
    return res;
}

/** Cloudflare: the zones of the account, as the domain names. */
async function listCloudflare(creds, { fetchImpl }) {
    const out = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await get(fetchImpl, `https://api.cloudflare.com/client/v4/zones?per_page=50&page=${page}`, {
            headers: { authorization: `Bearer ${creds.apiToken}`, accept: 'application/json' },
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || body.success === false) {
            const first = body && Array.isArray(body.errors) && body.errors[0];
            throw new RegistrarError(first && first.message ? String(first.message).slice(0, 200) : `Cloudflare answered ${res.status}.`);
        }
        const list = Array.isArray(body.result) ? body.result : [];
        out.push(...list.map((z) => String(z && z.name ? z.name : '').trim().toLowerCase()).filter(Boolean));
        const info = body.result_info || {};
        if (!list.length || !info.total_pages || page >= info.total_pages) break;
    }
    return out;
}

/** Porkbun: every domain in the account. */
async function listPorkbun(creds, { fetchImpl }) {
    const res = await get(fetchImpl, 'https://api.porkbun.com/api/json/v3/domain/listAll', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ apikey: creds.apiKey, secretapikey: creds.secretApiKey }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || String(body.status || '').toUpperCase() === 'ERROR') {
        throw new RegistrarError(body && body.message ? String(body.message).slice(0, 200) : `Porkbun answered ${res.status}.`);
    }
    const list = Array.isArray(body.domains) ? body.domains : [];
    return list.map((d) => String(d && d.domain ? d.domain : '').trim().toLowerCase()).filter(Boolean);
}

/** Namecheap: the domains of the account, from the XML API. */
async function listNamecheap(creds, { fetchImpl, clientIp }) {
    const query = new URLSearchParams({
        ApiUser: creds.apiUser, ApiKey: creds.apiKey, UserName: creds.apiUser, Command: 'namecheap.domains.getList',
    });
    // Namecheap asks which address is calling; the account only allows the addresses on its list.
    if (clientIp) query.set('ClientIp', String(clientIp));
    const res = await get(fetchImpl, `https://api.namecheap.com/xml.response?${query.toString()}`, { headers: { accept: 'application/xml' } });
    const text = await res.text();
    if (!res.ok) throw new RegistrarError(`Namecheap answered ${res.status}.`);
    if (/<Status>ERROR<\/Status>/.test(text)) {
        const why = errorFromXml(text) || 'Namecheap refused the request.';
        throw new RegistrarError(why.slice(0, 200));
    }
    const names = namesFromXml(text);
    if (!names) throw new RegistrarError('Namecheap answered in a shape we cannot read.');
    return names;
}

/** Gandi: the domains of the organisation the token belongs to. */
async function listGandi(creds, { fetchImpl }) {
    const res = await get(fetchImpl, 'https://api.gandi.net/v5/domain/domains', {
        headers: { authorization: `Bearer ${creds.apiToken}`, accept: 'application/json' },
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
        const why = body && Array.isArray(body.errors) && body.errors[0] ? body.errors[0].message : null;
        throw new RegistrarError(String(why || `Gandi answered ${res.status}.`).slice(0, 200));
    }
    const names = namesFromJson(body);
    if (!names) throw new RegistrarError('Gandi answered in a shape we cannot read.');
    return names;
}

/** Dynadot's reason in a refusal, JSON ({ message } / { error }) or XML (<error>, <message>), at most 160 characters. */
function dynadotWhy(text) {
    const t = String(text || '');
    try { const j = JSON.parse(t); const m = j && (j.message || j.error || (j.data && j.data.message)); if (m) return String(m).slice(0, 160); } catch { /* not JSON */ }
    const x = /<(?:error|message)>([^<]{1,300})</i.exec(t);
    return x ? x[1].trim().slice(0, 160) : '';
}

/**
 * The headers of a signed Dynadot GET. The secret signs the request: base64 HMAC-SHA256 over
 * "<apiKey>\n<pathAndQuery>\n<X-Request-ID>\n<body>", an absent request id or body being the empty string (Dynadot's
 * API document; until 12-09 the empty request id was signed as the two characters "" and every call answered 400).
 */
function dynadotHeaders(creds, path) {
    const signature = crypto.createHmac('sha256', String(creds.apiSecret || ''))
        .update(`${creds.apiKey}\n${path}\n\n`, 'utf8').digest('base64');
    return { authorization: `Bearer ${creds.apiKey}`, 'x-signature': signature, accept: 'application/json' };
}

/** Dynadot: the domains of the account, from the REST API the secret signs, 100 a page. */
async function listDynadot(creds, { fetchImpl }) {
    const names = [];
    for (let page = 1; page <= 50; page += 1) {
        // 12-09 (Codex on the saved rows): /restful/v2/domains/list answers 400 "The list must be fully qualified";
        // the account's domains are GET /restful/v2/domains?page=&page_size= (signed over the path and its query).
        const path = `/restful/v2/domains?page=${page}&page_size=100`;
        const res = await get(fetchImpl, `https://api.dynadot.com${path}`, { headers: dynadotHeaders(creds, path) });
        const text = await res.text();
        // Dynadot's own words when it refuses (a signature, an IP not on the key's list), so the admin's test says why.
        // A busy (429) or failing (5xx) Dynadot, by HTTP or by the answer's code, did not refuse the request: its code
        // says so, so the Setup test does not read it as a refused list and ask the account read which half is wrong.
        if (!res.ok) throw new RegistrarError(`Dynadot answered ${res.status}${dynadotWhy(text) ? `: ${dynadotWhy(text)}` : '.'}`, res.status === 429 || res.status >= 500 ? 'registrar.busy' : 'registrar.refused');
        let body;
        try { body = JSON.parse(text); } catch { throw new RegistrarError('Dynadot answered in a shape we cannot read.', 'registrar.unreadable'); }
        const code = body && body.code != null ? Number(body.code) : NaN;
        if (code >= 400) throw new RegistrarError(`Dynadot refused: ${dynadotWhy(text) || body.code}`, code === 429 || code >= 500 ? 'registrar.busy' : 'registrar.refused');
        const got = dynadotNames(body);
        if (got === null) throw new RegistrarError('Dynadot answered in a shape we cannot read.', 'registrar.unreadable');
        names.push(...got);
        if (got.length < 100) break;
    }
    return names;
}

/**
 * The names in Dynadot's JSON answer: the first list of domains under the answer or its data (domainInfo, domain_list,
 * domains, list …), each a name string or an object with domainName / domain_name / name / domain. An answer with no
 * list (an account with no domains) is an empty list; a body that is not an object is null.
 */
function dynadotNames(body) {
    if (!body || typeof body !== 'object') return null;
    const nameOf = (d) => (typeof d === 'string' ? d : d && typeof d === 'object' ? (d.domainName || d.domain_name || d.name || (typeof d.domain === 'string' ? d.domain : '') || '') : '');
    const seen = new Set();
    const lists = [];
    const walk = (o, depth) => {
        if (!o || typeof o !== 'object' || depth > 3 || seen.has(o)) return;
        seen.add(o);
        if (Array.isArray(o)) { if (o.some((x) => nameOf(x))) lists.push(o); return; }
        for (const v of Object.values(o)) walk(v, depth + 1);
    };
    walk(body, 0);
    const list = lists[0] || [];
    return list.map((d) => String(nameOf(d)).trim().toLowerCase()).filter(Boolean);
}

/** Spaceship: the domains of the account, 100 a page (take and skip are required: without them Spaceship answers 422,
 * "The take field is required", which read as a key problem in the admin's test, 12-05). */
async function listSpaceship(creds, { fetchImpl }) {
    const names = [];
    for (let skip = 0, page = 0; page < 50; page += 1) {
        const res = await get(fetchImpl, `https://spaceship.dev/api/v1/domains?take=100&skip=${skip}`, {
            headers: { 'x-api-key': String(creds.apiKey || ''), 'x-api-secret': String(creds.apiSecret || ''), accept: 'application/json' },
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
            const detail = body && Array.isArray(body.data) && body.data.length ? body.data.map((d) => d && d.details).filter(Boolean).join(' ') : '';
            const why = body && (detail || body.detail || body.message || body.error || (body.errors && body.errors[0] && body.errors[0].message));
            throw new RegistrarError(String(why || `Spaceship answered ${res.status}.`).slice(0, 200));
        }
        const got = namesFromJson(body);
        if (!got) throw new RegistrarError('Spaceship answered in a shape we cannot read.');
        names.push(...got);
        const total = body && Number(body.total != null ? body.total : body.totalCount);
        skip += got.length;
        if (got.length < 100 || (Number.isFinite(total) && skip >= total)) break;
    }
    return names;
}

/**
 * Dynadot's account read (GET /restful/v2/accounts/info), asked only after the list was refused. It answers 'works'
 * when Dynadot took the keys (HTTP 2xx and a 2xx code in the answer), 'refused' when Dynadot turned them down (400, 401
 * or 403, by HTTP or by the answer's code), and null when it cannot tell (no answer, a 404, a 429, a 5xx, a shape we
 * cannot read). It never
 * makes a row ready: only the list does.
 */
async function accountDynadot(creds, { fetchImpl }) {
    const path = '/restful/v2/accounts/info';
    const res = await get(fetchImpl, `https://api.dynadot.com${path}`, { headers: dynadotHeaders(creds, path) }, ACCOUNT_TIMEOUT_MS);
    if (KEY_REFUSALS.has(res.status)) return 'refused';
    if (!res.ok) return null;
    let body;
    try { body = JSON.parse(await res.text()); } catch { return null; }
    const code = body && typeof body === 'object' && body.code != null && body.code !== '' ? Number(body.code) : NaN;
    if (code >= 200 && code < 300) return 'works';
    if (KEY_REFUSALS.has(code)) return 'refused';
    return null;
}

/** The account read of each registrar that has one, by id: whether the keys sign in, asked when the list failed. */
const ACCOUNT_CHECKS = {
    dynadot: accountDynadot,
};

/** The list function of each registrar, by id. */
const LISTS = {
    cloudflare: listCloudflare,
    porkbun: listPorkbun,
    namecheap: listNamecheap,
    gandi: listGandi,
    dynadot: listDynadot,
    spaceship: listSpaceship,
};

module.exports = { RegistrarError, LISTS, ACCOUNT_CHECKS, ACCOUNT_TIMEOUT_MS, namesFromJson, namesFromXml, errorFromXml };
