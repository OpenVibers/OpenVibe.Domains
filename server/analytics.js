'use strict';

/**
 * Server request analytics (plan-analytics-1219 P1): Domains' requests counted by openvibe-sdk/analytics
 * and delivered to Network's P1 ingest (POST /api/v1/analytics/ingest, the network.analytics.ingest
 * cap). Env-gated and created once at boot: unset ANALYTICS_INGEST_URL (tests, drills, not yet turned
 * on) → null and nothing is mounted. Configured but half-set (no 32-byte ANALYTICS_VISITOR_KEY, or no
 * service token) → null with one warning: a service never fails to boot over counting. The collector
 * never throws into a request, hashes visitors with the daily-rotating key (never a raw address) and
 * names no account on its own.
 */
const { collect } = require('openvibe-sdk/analytics');
const { serviceAuth } = require('openvibe-contracts');

/** The full Express route template with its mount prefix, or null — never a raw path or query. */
function routeTemplateOf(req) {
    const path = req && req.route && req.route.path;
    if (path == null) return null;
    const one = Array.isArray(path) ? path[0] : path;
    if (one instanceof RegExp) return null;
    const base = req && typeof req.baseUrl === 'string' ? req.baseUrl : '';
    return `${base}${String(one)}`;
}

/**
 * A client address only when the app's trusted proxy (express `trust proxy`) supplied a forwarded address.
 * Direct/untrusted requests return null so the SDK omits visitor and session IDs instead of hashing the
 * socket peer (loopback behind nginx would collapse every visitor with the same user agent into one).
 */
function clientIp(req) {
    const ips = req && req.ips;
    if (!Array.isArray(ips) || ips.length === 0) return null;
    return typeof req.ip === 'string' && req.ip ? req.ip : null;
}

function createAnalyticsCollector({ config, fetchImpl, log = console, env = process.env } = {}) {
    const ingestUrl = env.ANALYTICS_INGEST_URL || '';
    if (!ingestUrl) return null;
    try {
        const tokens = config.oauth.clientSecret && config.networkInternalUrl
            ? serviceAuth.createTokenClient({
                tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
                clientSecret: config.oauth.clientSecret, audience: 'openvibe.network',
                scope: 'network.analytics.ingest', fetchImpl,
            })
            : null;
        if (!tokens) {
            log.warn('[OpenVibe.Domains] analytics collector off: no service credentials (OV_OAUTH_CLIENT_SECRET / Network internal URL) for network.analytics.ingest');
            return null;
        }
        let site = 'openvibe.domains';
        try { site = new URL(config.baseUrl).hostname || site; } catch { /* keep the canonical Domains host */ }
        return collect({
            ingestUrl, site, fetch: fetchImpl,
            visitorKey: env.ANALYTICS_VISITOR_KEY,
            clientIp,
            describeRequest: (req) => ({ route: routeTemplateOf(req) }),
            getServiceToken: async () => {
                if (!tokens) throw new Error('Domains has no service token (OV_OAUTH_CLIENT_SECRET / Network internal URL), so analytics cannot be sent');
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec(headers.Authorization || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
    } catch (e) {
        log.warn(`[OpenVibe.Domains] analytics collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, clientIp, routeTemplateOf };
