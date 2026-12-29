const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

/**
 * Constant-time string comparison. Returns false for non-strings or length mismatch
 * (length is not secret for our random tokens).
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------- SSRF protection for admin-supplied provider base URLs ---------- */

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0;
}

const PRIVATE_V4_RANGES = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [ipv4ToInt(base), bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0]);

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return PRIVATE_V4_RANGES.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return lower === '::' || lower === '::1'
      || /^f[cd]/.test(lower)          // fc00::/7 unique local
      || /^fe[89ab]/.test(lower)       // fe80::/10 link-local
      || /^ff/.test(lower);            // multicast
  }
  return true; // not an IP we understand — treat as unsafe
}

const BLOCKED_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i;

// Self-hosters who run Ollama or another model server on their own network can opt out.
function privateBaseUrlsAllowed() {
  return process.env.ALLOW_PRIVATE_BASE_URLS === 'true';
}

/**
 * Synchronous check on the URL's shape and literal hostname. Used at request time on
 * values already stored in the DB. Returns an error string, or null if acceptable.
 */
function checkBaseUrlSync(value) {
  let url;
  try { url = new URL(value); } catch { return 'Base URL is not a valid URL.'; }
  if (privateBaseUrlsAllowed()) {
    return ['http:', 'https:'].includes(url.protocol) ? null : 'Base URL must use http or https.';
  }
  if (url.protocol !== 'https:') return 'Base URL must use https.';
  if (url.username || url.password) return 'Base URL must not contain credentials.';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.test(host)) return 'Base URL must not point at a local or internal host.';
  if (net.isIP(host) && isPrivateIp(host)) return 'Base URL must not point at a private or local address.';
  return null;
}

/**
 * Full check for a URL being saved: shape check plus DNS resolution, rejecting hosts
 * that resolve to private, loopback or link-local addresses.
 */
async function validateBaseUrl(value) {
  const syncError = checkBaseUrlSync(value);
  if (syncError) return syncError;
  if (privateBaseUrlsAllowed()) return null;
  const host = new URL(value).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return null;
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    return 'Base URL host could not be resolved.';
  }
  if (addrs.some(a => isPrivateIp(a.address))) {
    return 'Base URL must not point at a private or local address.';
  }
  return null;
}

/* ---------- Simple fixed-window rate limiter ---------- */

class RateLimiter {
  constructor({ windowMs = 60_000, max = 30 } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map(); // key -> { count, resetAt }
  }

  /** Returns true if the request is allowed. */
  allow(key) {
    const now = Date.now();
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
      if (this.hits.size > 10_000) this._sweep(now);
    }
    entry.count++;
    return entry.count <= this.max;
  }

  /** Milliseconds until the key's current window ends (0 if it has none). */
  retryAfterMs(key) {
    const entry = this.hits.get(key);
    return entry ? Math.max(0, entry.resetAt - Date.now()) : 0;
  }

  _sweep(now) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}

module.exports = {
  safeEqual,
  escapeHtml,
  isPrivateIp,
  checkBaseUrlSync,
  validateBaseUrl,
  RateLimiter,
};
