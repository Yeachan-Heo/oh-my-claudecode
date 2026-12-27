#!/usr/bin/env node

/**
 * Recover a blocked, paywalled or WAF-protected page from third-party copies.
 *
 * Port of hermes-agent skills/web/blocked-page-recovery/scripts/recover_page.py
 * (MIT, Copyright (c) 2025 Nous Research). The routes, body validation and the
 * fake-success rules follow that file. Additions here: the API-first pivot
 * (pivotCandidates, opt-in), the attempt trail and a time budget across routes.
 *
 * Usage: node scripts/recover-page.mjs <http(s) url> [--json] [--allow-private] [--pivot]
 * Exit codes: 0 recovered, 2 bad invocation or a URL refused by refusalReason, 3 no route produced a usable body.
 *
 * Google Cache and AMP caches are never queried: they answer 200 with stubs or
 * interstitials that look like success.
 */

import process from 'process';
import { lookup } from 'node:dns/promises';
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath, URL } from 'node:url';
import { TextDecoder } from 'node:util';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const ARCHIVE_TODAY_HOSTS = ['archive.ph', 'archive.md', 'archive.li', 'archive.is'];
// Below these floors a body is a stub or an error page, not content. JSON answers can be short,
// so the API floor is lower than the archive floors; it still rejects empty and error bodies.
const MIN_BODY_BYTES = { wayback: 3072, archive_today: 3072, jina: 512, api_pivot: 512 };
// Stub and rate-limit checks only look at small bodies; a real article can mention these phrases.
const SMALL_BODY_BYTES = 8192;
const RATE_LIMIT_RE = /too many requests/i;
const REDIRECT_STUB_RE = /http-equiv=["']?refresh|window\.location|location\.replace/i;
// Titles that mean "this is not the page you asked for".
const INTERSTITIAL_TITLES = [
  'just a moment',
  'redirecting',
  'google search',
  'attention required',
  'access denied',
  'are you a robot',
  'one more step',
];
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const TITLE_SCAN_CHARS = 65536;
const ROUTE_TIMEOUT_MS = 25_000;
const BUDGET_MS = 90_000;
// The pivot gets PIVOT_BUDGET_MS of its own, so the archive routes and the pivot together stay under 120 s.
const PIVOT_BUDGET_MS = 25_000;
const PIVOT_QUERY_LIMIT = 6;
const BROWSER_TIER = 'browser-tier';
const FEED_CANDIDATES = ['/feed', '/rss', '/sitemap.xml'];
const FEED_TYPES = ['application/rss+xml', 'application/atom+xml'];
// The body printed or returned is cut here, so a long page cannot push the next steps out of the output.
const TEXT_MAX_CHARS = 100_000;
// Wayback rewrites a link inside a copy to /web/<timestamp>/<original url>.
const WAYBACK_LINK_PATH = /^\/web\/\d{14}[a-z_]*\/(https?:\/\/.*)$/i;
const PRIVATE_HOST = /^(localhost|.*\.localhost|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[::1\]|\[f[cd][0-9a-f]{2}:.*\]|\[fe80:.*\])$/i;
// Names that resolve only inside a network: multicast DNS, a private DNS zone, or a home or corporate suffix.
const INTERNAL_SUFFIX = /\.(local|internal|lan|corp|home|home\.arpa|intranet|localdomain)$/i;
const JINA_TITLE_LINE = /^\s*Title:([^\n]*)/;
// Jina answers 200 for a page it could not fetch and says so in the header above `Markdown Content:`.
const JINA_WARNING_RE = /^Warning: Target URL returned error (\d{3})/m;
const JINA_HEADER_SCAN_CHARS = 1024;
const decoder = new TextDecoder();

function isJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// Addresses a pivot request must not reach. IPv4 is checked in dotted form; IPv6 is checked by its 16-bit groups, including
// the IPv4 forms carried inside it (mapped, compatible and NAT64).
function ipv4Octets(text) {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return parts.map(Number);
}

function isPrivateIPv4([a, b]) {
  return (
    a === 0 || // this network
    a === 10 ||
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** The eight 16-bit groups of an IPv6 address, or null when the text is not one. */
function ipv6Groups(text) {
  let address = text.split('%')[0];
  const dotted = /:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted) {
    const octets = ipv4Octets(dotted[1]);
    if (!octets) return null;
    const high = (octets[0] << 8) | octets[1];
    const low = (octets[2] << 8) | octets[3];
    address = `${address.slice(0, dotted.index)}:${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  const gap = 8 - head.length - tail.length;
  if (halves.length === 1 ? gap !== 0 : gap < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? gap : 0).fill('0'), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

/** True for an address a pivot request must not reach: loopback, private, link-local, unspecified or CGNAT. An address that cannot be parsed counts as private. */
export function isPrivateAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const octets = ipv4Octets(address);
    return octets === null || isPrivateIPv4(octets);
  }
  if (family !== 6) return true;
  const groups = ipv6Groups(address);
  if (groups === null) return true;
  const zeroThrough = (count) => groups.slice(0, count).every((group) => group === 0);
  if (zeroThrough(8)) return true; // ::, unspecified
  if (zeroThrough(7) && groups[7] === 1) return true; // ::1, loopback
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7, unique local
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10, link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true; // fec0::/10, site-local (deprecated)
  // An IPv4 address inside IPv6: mapped ::ffff:a.b.c.d, compatible ::a.b.c.d, NAT64 64:ff9b::a.b.c.d.
  const mapped = zeroThrough(5) && groups[5] === 0xffff;
  const compatible = zeroThrough(6);
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  if (!mapped && !compatible && !nat64) return false;
  const [high, low] = groups.slice(6);
  return isPrivateIPv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
}

/** The system resolver: every address the host has. */
const lookupAll = (host) => lookup(host, { all: true });

/**
 * Why a URL must not be sent to the archive services, or null when it may be. `allowPrivate` lifts every refusal. The
 * checks read the URL itself and run before any request.
 */
export function refusalReason(url, { allowPrivate = false } = {}) {
  if (allowPrivate) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'refused: not a URL';
  }
  if (parsed.username !== '' || parsed.password !== '') return 'refused: the URL carries credentials';
  if (parsed.search !== '') return 'refused: the URL has a query string, which may carry a token or a signature';
  if (parsed.hash !== '') return 'refused: the URL has a fragment, which may carry a token';
  // A trailing dot names the same host (`localhost.` is `localhost`), so the host is read without it.
  const host = parsed.hostname.replace(/\.$/, '');
  if (PRIVATE_HOST.test(host) || INTERNAL_SUFFIX.test(host)) return 'refused: the host is private or local';
  if (!host.includes('.')) return 'refused: the host has no dot, so it is an intranet name';
  return null;
}

/**
 * One GET. Its timeout is the route timeout, capped at the time left in the budget (ctx.deadline). `redirect` is 'follow'
 * for the archive routes; a pivot candidate is requested with 'manual', so a redirect from the blocked host is a reply, not a request.
 */
async function get(ctx, url, headers = {}, redirect = 'follow') {
  const left = ctx.deadline - ctx.now();
  try {
    const res = await ctx.fetch(url, {
      headers: { 'user-agent': USER_AGENT, ...headers },
      redirect,
      signal: globalThis.AbortSignal.timeout(Math.max(1, Math.min(ROUTE_TIMEOUT_MS, left))),
    });
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), source: res.url || url };
  } catch {
    return { status: 0, bytes: new Uint8Array(0), source: url };
  }
}

/** True when the time budget is spent; the caller then starts no further request. */
function outOfBudget(ctx) {
  if (ctx.now() <= ctx.deadline) return false;
  if (ctx.tried.at(-1)?.route !== 'budget') ctx.tried.push({ route: 'budget', outcome: 'exhausted' });
  return true;
}

/** The page title: from <title> in HTML, from the leading `Title:` line in the markdown that Jina returns. */
function pageTitle(text, route) {
  const head = text.slice(0, TITLE_SCAN_CHARS);
  const match = route === 'jina' ? JINA_TITLE_LINE.exec(head) : TITLE_RE.exec(head);
  return match ? match[1].replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/** The header Jina puts above its markdown; without the marker, the start of the text. */
function jinaHeader(text) {
  const head = text.slice(0, TITLE_SCAN_CHARS);
  const end = head.indexOf('Markdown Content:');
  return end === -1 ? head.slice(0, JINA_HEADER_SCAN_CHARS) : head.slice(0, end);
}

/**
 * Judge a 200 body: null when it looks like real content, otherwise why it is not
 * ('rate_limited', 'target_error:<status>', 'stub', 'too_small' or 'not_json'). `floorKey` names the MIN_BODY_BYTES entry.
 */
export function validateBody(bytes, floorKey, targetUrl) {
  const text = decoder.decode(bytes);
  const title = pageTitle(text, floorKey);
  const small = bytes.length < SMALL_BODY_BYTES;
  if (RATE_LIMIT_RE.test(title) || (small && RATE_LIMIT_RE.test(text))) return 'rate_limited';
  if (floorKey === 'jina') {
    const warning = JINA_WARNING_RE.exec(jinaHeader(text));
    if (warning) return `target_error:${warning[1]}`;
  }
  // An interstitial or a redirect stub is a stub at any size; only a plain short body is too small.
  if (INTERSTITIAL_TITLES.some((candidate) => title.includes(candidate))) return 'stub';
  // A small page whose only job is bouncing back to the blocked host (the AMP-cache failure mode).
  if (small && REDIRECT_STUB_RE.test(text) && text.includes(new URL(targetUrl).hostname)) return 'stub';
  if (bytes.length < MIN_BODY_BYTES[floorKey]) return 'too_small';
  // A pivot hit is an API answer. A catch-all host, a feed or a sitemap answers 200 in another format: not a copy.
  if (floorKey === 'api_pivot' && !isJsonObject(text)) return 'not_json';
  return null;
}

/** Trail outcome of one reply: 'ok' for usable content, otherwise the reason it was refused. */
function outcomeOf(copy, floorKey, targetUrl) {
  if (copy.status === 200) return validateBody(copy.bytes, floorKey, targetUrl) ?? 'ok';
  if (copy.status === 429) return 'rate_limited';
  if (copy.status === 404) return 'none';
  return 'error';
}

/** Log one attempt in the trail and return its outcome. Any 200 body is kept for the pivot's alternate links. */
function record(ctx, route, floorKey, copy, targetUrl) {
  const outcome = outcomeOf(copy, floorKey, targetUrl);
  ctx.tried.push({ route, outcome });
  if (copy.status === 200) ctx.lastBody = copy.bytes;
  return outcome;
}

function hitOf(route, provenance, snapshotDate, copy) {
  return { route, provenance, snapshot_date: snapshotDate, source: copy.source, text: decoder.decode(copy.bytes) };
}

function snapshotDate(timestamp) {
  if (typeof timestamp !== 'string' || !/^\d{8}/.test(timestamp)) return null;
  return `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}`;
}

function closestSnapshot(bytes) {
  try {
    return JSON.parse(decoder.decode(bytes))?.archived_snapshots?.closest ?? null;
  } catch {
    return null;
  }
}

async function tryWayback(url, ctx) {
  let snapshotUrl = null;
  let timestamp = null;
  const discovery = await get(ctx, `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`);
  if (discovery.status === 200) {
    const closest = closestSnapshot(discovery.bytes);
    if (closest?.available && closest.url) {
      snapshotUrl = closest.url.replace('http://web.archive.org', 'https://web.archive.org');
      timestamp = closest.timestamp ?? null;
    }
  }
  // The discovery API rate-limits far more than snapshot serving; /web/2/ redirects to the newest snapshot.
  snapshotUrl ??= `https://web.archive.org/web/2/${url}`;
  if (outOfBudget(ctx)) return null;
  const copy = await get(ctx, snapshotUrl);
  if (record(ctx, 'wayback', 'wayback', copy, url) !== 'ok') return null;
  timestamp ??= copy.source.match(/\/web\/(\d{14})\//)?.[1] ?? null;
  return hitOf('wayback', 'snapshot', snapshotDate(timestamp), copy);
}

async function tryArchiveToday(url, ctx) {
  for (const host of ARCHIVE_TODAY_HOSTS) {
    if (outOfBudget(ctx)) return null;
    const copy = await get(ctx, `https://${host}/newest/${url}`);
    if (record(ctx, host, 'archive_today', copy, url) !== 'ok') continue;
    // archive.today puts the snapshot date in the page itself, so the date stays unknown here.
    return hitOf(host, 'snapshot', null, copy);
  }
  return null;
}

async function tryJina(url, ctx) {
  const key = ctx.env.JINA_API_KEY;
  if (!key) return null;
  const copy = await get(ctx, `https://r.jina.ai/${url}`, { Authorization: `Bearer ${key}` });
  if (record(ctx, 'jina', 'jina', copy, url) !== 'ok') return null;
  return hitOf('jina', 'live', null, copy);
}

/** Reject when `promise` has not settled within `ms`. The timer does not keep the process alive. */
function withTimeout(promise, ms) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/**
 * Why the pivot must not contact the host, or null when it may. The name is resolved before the first request. A failed or
 * slow lookup, an empty answer, or one address that is loopback, private or link-local refuses the host. `--allow-private`
 * skips the check. The connection is not pinned to the checked address: the global fetch takes no lookup option, so an
 * answer that changes between this check and the connection is not caught (DNS rebinding).
 */
async function pivotHostRefusal(host, ctx) {
  if (ctx.allowPrivate) return null;
  let addresses;
  try {
    addresses = await withTimeout(ctx.resolve(host), Math.max(1, Math.min(ROUTE_TIMEOUT_MS, ctx.deadline - ctx.now())));
  } catch {
    return 'refused:dns_failed';
  }
  if (!Array.isArray(addresses) || addresses.length === 0) return 'refused:dns_failed';
  return addresses.some(({ address }) => isPrivateAddress(address)) ? 'refused:private_address' : null;
}

/**
 * API-first pivot: query the same-host candidates in plan order. GraphQL is reported but never queried, and at most
 * PIVOT_QUERY_LIMIT requests are sent. Redirects are not followed ('manual'), so no redirect target is requested. Only a
 * JSON object is a hit. The leads are the candidates no answer settled: those not queried, GraphQL, and feeds or sitemaps
 * that answered in another format. An API address that answered in another format is settled, and so is any candidate
 * with nothing usable (404, rate limit, stub, error).
 */
async function tryPivot(plan, ctx) {
  const queries = plan.filter((entry) => entry.kind !== 'graphql').slice(0, PIVOT_QUERY_LIMIT);
  const settled = new Set();
  // Every candidate is on the page's own host, so one check covers the run. A refused host gets no request and no lead.
  const host = new URL(plan[0].url).hostname.replace(/^\[|\]$/g, '');
  const refusal = outOfBudget(ctx) ? null : await pivotHostRefusal(host, ctx);
  if (refusal) {
    ctx.tried.push({ route: 'pivot-dns', outcome: refusal });
    return { hit: null, leads: [] };
  }
  for (const { url: candidate, kind } of queries) {
    if (outOfBudget(ctx)) break;
    const copy = await get(ctx, candidate, {}, 'manual');
    const outcome = record(ctx, 'api-pivot', 'api_pivot', copy, candidate);
    if (outcome === 'ok') return { hit: hitOf('api-pivot', 'live', null, copy), leads: [] };
    if (outcome !== 'not_json' || kind === 'api') settled.add(candidate);
  }
  return { hit: null, leads: plan.map((entry) => entry.url).filter((candidate) => !settled.has(candidate)) };
}

const ROUTES = [tryWayback, tryArchiveToday, tryJina];

/**
 * Try the copy routes in order and return the first body that validates. With
 * `pivot` and OMC_PAGE_RECOVERY=1 the API-first pivot runs after them; without
 * the switch it sends no request. `fetch`, `env`, `now`, `pivot`, `resolve` and `allowPrivate` are injectable for tests.
 */
export async function recoverPage(
  url,
  { fetch = globalThis.fetch, env = process.env, now = Date.now, pivot = false, resolve = lookupAll, allowPrivate = false } = {},
) {
  if (!isHttpUrl(url)) throw new TypeError('recoverPage: URL must start with http:// or https://');
  const tried = [];
  const ctx = { fetch, env, tried, now, deadline: now() + BUDGET_MS, lastBody: null, resolve, allowPrivate };
  let hit = null;
  for (const route of ROUTES) {
    if (outOfBudget(ctx)) break;
    hit = await route(url, ctx);
    if (hit) break;
  }
  const plan = pivotPlan(url, ctx.lastBody ? decoder.decode(ctx.lastBody) : '');
  let leads = plan.map((entry) => entry.url);
  if (!hit && pivot && env.OMC_PAGE_RECOVERY === '1') {
    // The pivot gets a budget of its own, so the archive phase's budget mark is dropped: it recorded the archive budget, not the pivot's.
    if (ctx.tried.at(-1)?.route === 'budget') ctx.tried.pop();
    ctx.deadline = now() + PIVOT_BUDGET_MS;
    ({ hit, leads } = await tryPivot(plan, ctx));
  }
  if (hit) return { ok: true, code: 0, ...hit, url, tried, next: [] };
  return {
    ok: false,
    code: 3,
    route: null,
    provenance: null,
    snapshot_date: null,
    source: null,
    text: '',
    url,
    tried,
    next: { pivot: leads, browser: BROWSER_TIER },
  };
}

function attribute(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag);
  return match ? match[1].trim() : null;
}

/** RSS and Atom <link rel="alternate"> addresses in the HTML that point at the page's own https host. */
function alternateFeeds(html, page) {
  const found = [];
  for (const tag of String(html).match(/<link\b[^>]*>/gi) ?? []) {
    const rel = attribute(tag, 'rel');
    const type = attribute(tag, 'type');
    const href = attribute(tag, 'href');
    if (!rel || !/\balternate\b/i.test(rel) || !href || !FEED_TYPES.includes(type?.toLowerCase())) continue;
    let target;
    try {
      const resolved = new URL(href, page);
      const wayback = WAYBACK_LINK_PATH.exec(resolved.pathname + resolved.search);
      target = wayback ? new URL(wayback[1]) : resolved;
    } catch {
      continue; // A malformed href is not a feed address.
    }
    if (target.protocol === 'https:' && target.host === page.host) found.push(target.href);
  }
  return found;
}

/**
 * The pivot plan for a blocked page: same-host https addresses in order, each with its kind. 'api' is the API form of the
 * path and its .json form; 'graphql' is reported but never queried; 'feed' is an alternate feed from the HTML of a recovered
 * copy, then the feed, RSS and sitemap guesses. Duplicates are removed.
 */
function pivotPlan(url, html = '') {
  const page = new URL(url);
  const origin = `https://${page.host}`;
  const trimmed = page.pathname.replace(/\/+$/, '');
  const plan = [{ url: `${origin}/api${page.pathname}`, kind: 'api' }];
  if (trimmed) plan.push({ url: `${origin}${trimmed}.json`, kind: 'api' });
  plan.push({ url: `${origin}/graphql`, kind: 'graphql' });
  for (const feed of alternateFeeds(html, page)) plan.push({ url: feed, kind: 'feed' });
  for (const path of FEED_CANDIDATES) plan.push({ url: `${origin}${path}`, kind: 'feed' });
  const seen = new Set();
  return plan.filter((entry) => {
    if (seen.has(entry.url)) return false;
    seen.add(entry.url);
    return true;
  });
}

/** The pivot addresses in plan order, without their kinds. */
export function pivotCandidates(url, html = '') {
  return pivotPlan(url, html).map((entry) => entry.url);
}

export function provenanceNote(result) {
  if (result.route === 'api-pivot') {
    return `NOTE: live API answer from ${result.source}, not the article page. Say so when you cite it.\n`;
  }
  if (result.provenance !== 'snapshot') return '';
  const date = result.snapshot_date ? ` from ${result.snapshot_date}` : '';
  return `NOTE: archived snapshot${date}, not the live page. Cite it with its date.\n`;
}

/**
 * The --json output. The status and the routes tried come before the body, and the body comes last, cut at
 * TEXT_MAX_CHARS with `truncated` set when it was.
 */
export function renderJson(result) {
  const { text, ...meta } = result;
  const truncated = text.length > TEXT_MAX_CHARS;
  const body = truncated ? text.slice(0, TEXT_MAX_CHARS) : text;
  return `${JSON.stringify({ ...meta, truncated, text: body }, null, 2)}\n`;
}

export async function main(argv, { env = process.env, fetch = globalThis.fetch, resolve } = {}) {
  const json = argv.includes('--json');
  const pivot = argv.includes('--pivot');
  const allowPrivate = argv.includes('--allow-private');
  const positional = argv.filter((arg) => arg !== '--json' && arg !== '--pivot' && arg !== '--allow-private');
  const [url] = positional;
  if (!url || positional.length > 1 || !isHttpUrl(url)) {
    process.stderr.write('usage: node scripts/recover-page.mjs <http(s) url> [--json] [--allow-private] [--pivot]\n');
    return 2;
  }
  const refusal = refusalReason(url, { allowPrivate });
  if (refusal) {
    process.stderr.write(`recover-page: ${refusal}; pass --allow-private only if the URL may go to archive services\n`);
    return 2;
  }
  if (pivot && env.OMC_PAGE_RECOVERY !== '1') {
    process.stderr.write('recover-page: --pivot needs OMC_PAGE_RECOVERY=1; no pivot request was sent.\n');
  }
  const result = await recoverPage(url, { pivot, env, fetch, resolve, allowPrivate });
  if (json) {
    process.stdout.write(renderJson(result));
  } else if (result.ok) {
    const shown = result.text.slice(0, TEXT_MAX_CHARS);
    process.stdout.write(shown);
    if (shown.length < result.text.length) {
      process.stderr.write(`recover-page: output cut at ${TEXT_MAX_CHARS} characters; use --json for the flags\n`);
    }
    process.stderr.write(provenanceNote(result));
  } else {
    const trail = result.tried.map((step) => `${step.route}:${step.outcome}`).join(', ') || 'no route tried';
    const leads = result.next.pivot.length;
    const pivotRan = pivot && env.OMC_PAGE_RECOVERY === '1';
    const pivotHint =
      leads === 0 ? '' : pivotRan ? `${leads} leads in next.pivot, then ` : `${leads} pivot candidates (--pivot with OMC_PAGE_RECOVERY=1), then `;
    process.stderr.write(`No archive copy found (${trail}). Next: ${pivotHint}${result.next.browser}.\n`);
  }
  return result.code;
}

// import.meta.url is the real path of this file, so argv[1] is compared through realpath: a symlinked directory on the
// script path is still the entry. A process with no script path (node -e importing this file) is not the entry.
function isCliEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`recover-page: ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
