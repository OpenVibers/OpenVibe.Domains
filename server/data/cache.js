'use strict';

/**
 * The small in-memory cache both data clients use: a Map with an expiry per entry and a hard cap,
 * oldest insertion out. A process restart loses it; nothing here is persisted.
 */
const MAX = 2000;

function createCache({ max = MAX, now = () => Date.now() } = {}) {
    const entries = new Map();
    return {
        get(key) {
            const hit = entries.get(key);
            if (!hit) return undefined;
            if (hit.expires <= now()) {
                entries.delete(key);
                return undefined;
            }
            return hit.value;
        },
        set(key, value, ttlMs) {
            if (entries.has(key)) entries.delete(key);
            else if (entries.size >= max) {
                const oldest = entries.keys().next().value;
                if (oldest !== undefined) entries.delete(oldest);
            }
            entries.set(key, { value, expires: now() + Math.max(0, Number(ttlMs) || 0) });
        },
        get size() { return entries.size; },
        clear() { entries.clear(); },
    };
}

function fetchError(kind, message, status = null) {
    const err = new Error(message);
    err.kind = kind;
    err.status = status;
    return err;
}

/** GET a JSON document with an 8 s ceiling; classify HTTP, transport and invalid responses. */
async function fetchJson(fetchImpl, url, { timeoutMs = 8000 } = {}) {
    if (typeof fetchImpl !== 'function') throw fetchError('invalid', 'fetch is not available');
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            try { controller.abort(); } catch { /* already gone */ }
            reject(fetchError('timeout', `timed out after ${timeoutMs} ms`));
        }, timeoutMs);
    });
    const read = async () => {
        let res;
        try {
            res = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
        } catch (err) {
            throw fetchError('network', String(err?.message || err));
        }
        if (!res || !res.ok) {
            const status = Number(res?.status) || null;
            throw fetchError(status ? 'http' : 'network', `HTTP ${status || 'no response'}`, status);
        }
        try {
            if (typeof res.text === 'function') {
                const text = await res.text();
                if (text === undefined && typeof res.json === 'function') return await res.json();
                return typeof text === 'string' ? (text ? JSON.parse(text) : null) : text;
            }
            if (typeof res.json === 'function') return await res.json();
            throw fetchError('invalid', 'the response had no body');
        } catch (err) {
            if (err.kind) throw err;
            // A response body can fail to arrive as well as a request. Invalid
            // JSON is distinct from a transport failure.
            throw fetchError(err instanceof SyntaxError ? 'invalid' : 'network', String(err?.message || err));
        }
    };
    try {
        return await Promise.race([read(), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { createCache, fetchJson };
