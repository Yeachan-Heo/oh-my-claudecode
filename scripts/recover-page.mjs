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
import { realpathSync } from 'node:fs';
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
    return typeof value === 'object' && value !== null;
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

/**
 * API-first pivot: query the same-host candidates in order. GraphQL is reported
 * but never queried, and at most PIVOT_QUERY_LIMIT requests are sent. Only a JSON
 * object is a hit. The leads are the candidates no JSON answer settled: those not
 * queried, and feeds or sitemaps that answered in another format. A candidate that
 * answered with nothing usable (404, rate limit, stub, error) is not a lead.
 */
async function tryPivot(candidates, ctx) {
  const queries = candidates.filter((candidate) => new URL(candidate).pathname !== '/graphql').slice(0, PIVOT_QUERY_LIMIT);
  const settled = new Set();
  for (const candidate of queries) {
    if (outOfBudget(ctx)) break;
    const copy = await get(ctx, candidate, {}, 'manual');
    const outcome = record(ctx, 'api-pivot', 'api_pivot', copy, candidate);
    if (outcome === 'ok') return { hit: hitOf('api-pivot', 'live', null, copy), leads: [] };
    if (outcome !== 'not_json') settled.add(candidate);
  }
  return { hit: null, leads: candidates.filter((candidate) => !settled.has(candidate)) };
}

const ROUTES = [tryWayback, tryArchiveToday, tryJina];

/**
 * Try the copy routes in order and return the first body that validates. With
 * `pivot` and OMC_PAGE_RECOVERY=1 the API-first pivot runs after them; without
 * the switch it sends no request. `fetch`, `env`, `now` and `pivot` are injectable for tests.
 */
export async function recoverPage(url, { fetch = globalThis.fetch, env = process.env, now = Date.now, pivot = false } = {}) {
  if (!isHttpUrl(url)) throw new TypeError('recoverPage: URL must start with http:// or https://');
  const tried = [];
  const ctx = { fetch, env, tried, now, deadline: now() + BUDGET_MS, lastBody: null };
  let hit = null;
  for (const route of ROUTES) {
    if (outOfBudget(ctx)) break;
    hit = await route(url, ctx);
    if (hit) break;
  }
  const candidates = pivotCandidates(url, ctx.lastBody ? decoder.decode(ctx.lastBody) : '');
  let leads = candidates;
  if (!hit && pivot && env.OMC_PAGE_RECOVERY === '1') {
    // The pivot gets a budget of its own: the archive routes may have spent the first one.
    ctx.deadline = now() + PIVOT_BUDGET_MS;
    ({ hit, leads } = await tryPivot(candidates, ctx));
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
 * Same-host https addresses to try when the page itself is blocked, in order:
 * the API form of the path, the .json form, GraphQL (reported, never queried),
 * alternate feeds from the HTML of a recovered copy, then the feed, RSS and
 * sitemap guesses. Duplicates are removed.
 */
export function pivotCandidates(url, html = '') {
  const page = new URL(url);
  const origin = `https://${page.host}`;
  const trimmed = page.pathname.replace(/\/+$/, '');
  const found = [`${origin}/api${page.pathname}`];
  if (trimmed) found.push(`${origin}${trimmed}.json`);
  found.push(`${origin}/graphql`);
  found.push(...alternateFeeds(html, page));
  for (const path of FEED_CANDIDATES) found.push(`${origin}${path}`);
  return [...new Set(found)];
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

export async function main(argv, { env = process.env, fetch = globalThis.fetch } = {}) {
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
  const result = await recoverPage(url, { pivot, env, fetch });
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
