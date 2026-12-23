#!/usr/bin/env node

/**
 * Recover a blocked, paywalled or WAF-protected page from third-party copies.
 *
 * Port of hermes-agent skills/web/blocked-page-recovery/scripts/recover_page.py
 * (MIT, Copyright (c) 2025 Nous Research). The routes, body validation and the
 * fake-success rules follow that file. Additions here: the API-first pivot
 * (discoverFeeds) and a time budget across routes.
 *
 * Usage: node scripts/recover-page.mjs <http(s) url> [--json] [--allow-private]
 * Exit codes: 0 recovered, 2 bad invocation or a URL refused by refusalReason, 3 no route produced a usable body.
 *
 * Google Cache and AMP caches are never queried: they answer 200 with stubs or
 * interstitials that look like success.
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const ARCHIVE_TODAY_HOSTS = ['archive.ph', 'archive.md', 'archive.li', 'archive.is'];
// Below these floors a body is a stub or an error page, not content.
const MIN_BODY_BYTES = { wayback: 3072, archive_today: 3072, jina: 512 };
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
const NEXT_AFTER_MISS = ['api-pivot', 'browser'];
const FEED_CANDIDATES = ['/feed', '/rss', '/sitemap.xml'];
const FEED_TYPES = ['application/rss+xml', 'application/atom+xml'];
// The body printed or returned is cut here, so a long page cannot push the feeds list out of the output.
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

/** One GET. Its timeout is the route timeout, capped at the time left in the budget (ctx.deadline). */
async function get(ctx, url, headers = {}) {
  const left = ctx.deadline - ctx.now();
  try {
    const res = await ctx.fetch(url, {
      headers: { 'user-agent': USER_AGENT, ...headers },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(1, Math.min(ROUTE_TIMEOUT_MS, left))),
    });
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), source: res.url || url };
  } catch {
    return { status: 0, bytes: new Uint8Array(0), source: url };
  }
}

/** True when the time budget is spent; the caller then starts no further request. */
function outOfBudget(ctx) {
  if (ctx.now() <= ctx.deadline) return false;
  if (ctx.tried.at(-1) !== 'budget:exhausted') ctx.tried.push('budget:exhausted');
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

/** Return a rejection reason for a body, or null when it looks like real content. */
export function validateBody(bytes, route, targetUrl) {
  const text = decoder.decode(bytes);
  const title = pageTitle(text, route);
  const small = bytes.length < SMALL_BODY_BYTES;
  if (RATE_LIMIT_RE.test(title) || (small && RATE_LIMIT_RE.test(text))) return 'rate_limited';
  if (route === 'jina') {
    const warning = JINA_WARNING_RE.exec(jinaHeader(text));
    if (warning) return `target_error:${warning[1]}`;
  }
  if (bytes.length < MIN_BODY_BYTES[route]) return `body_too_small:${bytes.length}<${MIN_BODY_BYTES[route]}`;
  const marker = INTERSTITIAL_TITLES.find((candidate) => title.includes(candidate));
  if (marker) return `interstitial:${marker}`;
  // A small page whose only job is bouncing back to the blocked host (the AMP-cache failure mode).
  if (small && REDIRECT_STUB_RE.test(text) && text.includes(new URL(targetUrl).hostname)) return 'redirect_stub';
  return null;
}

function rejection(copy, route, targetUrl) {
  if (copy.status === 429) return 'rate_limited';
  if (copy.status !== 200) return copy.status === 0 ? 'network' : `http_${copy.status}`;
  return validateBody(copy.bytes, route, targetUrl);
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
  const reason = rejection(copy, 'wayback', url);
  if (reason) {
    ctx.tried.push(`wayback:${reason}`);
    return null;
  }
  timestamp ??= copy.source.match(/\/web\/(\d{14})\//)?.[1] ?? null;
  return hitOf('wayback', 'snapshot', snapshotDate(timestamp), copy);
}

async function tryArchiveToday(url, ctx) {
  for (const host of ARCHIVE_TODAY_HOSTS) {
    if (outOfBudget(ctx)) return null;
    const copy = await get(ctx, `https://${host}/newest/${url}`);
    const reason = rejection(copy, 'archive_today', url);
    if (reason) {
      ctx.tried.push(`${host}:${reason}`);
      continue;
    }
    // archive.today puts the snapshot date in the page itself, so the date stays unknown here.
    return hitOf(host, 'snapshot', null, copy);
  }
  return null;
}

async function tryJina(url, ctx) {
  const key = ctx.env.JINA_API_KEY;
  if (!key) return null;
  const copy = await get(ctx, `https://r.jina.ai/${url}`, { Authorization: `Bearer ${key}` });
  const reason = rejection(copy, 'jina', url);
  if (reason) {
    ctx.tried.push(`jina:${reason}`);
    return null;
  }
  return hitOf('jina', 'live', null, copy);
}

const ROUTES = [tryWayback, tryArchiveToday, tryJina];

/**
 * Try the copy routes in order and return the first body that validates.
 * `fetch`, `env` and `now` are injectable for tests.
 */
export async function recoverPage(url, { fetch = globalThis.fetch, env = process.env, now = Date.now } = {}) {
  if (!isHttpUrl(url)) throw new TypeError('recoverPage: URL must start with http:// or https://');
  const tried = [];
  const ctx = { fetch, env, tried, now, deadline: now() + BUDGET_MS };
  let hit = null;
  for (const route of ROUTES) {
    if (outOfBudget(ctx)) break;
    hit = await route(url, ctx);
    if (hit) break;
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
    next: NEXT_AFTER_MISS,
  };
}

function attribute(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag);
  return match ? match[1].trim() : null;
}

/**
 * Feed addresses for the API-first pivot: <link rel="alternate"> RSS and Atom
 * links in the HTML, then the same-host feed, RSS and sitemap candidates.
 */
export function discoverFeeds(html, baseUrl) {
  const found = new Set();
  for (const tag of String(html).match(/<link\b[^>]*>/gi) ?? []) {
    const rel = attribute(tag, 'rel');
    const type = attribute(tag, 'type');
    const href = attribute(tag, 'href');
    if (!rel || !/\balternate\b/i.test(rel) || !href || !FEED_TYPES.includes(type?.toLowerCase())) continue;
    try {
      const resolved = new URL(href, baseUrl);
      const wayback = WAYBACK_LINK_PATH.exec(resolved.pathname + resolved.search);
      found.add(wayback ? new URL(wayback[1]).href : resolved.href);
    } catch {
      // A malformed href is not a feed address.
    }
  }
  for (const path of FEED_CANDIDATES) found.add(new URL(path, baseUrl).href);
  return [...found];
}

function provenanceNote(result) {
  if (result.provenance !== 'snapshot') return '';
  const date = result.snapshot_date ? ` from ${result.snapshot_date}` : '';
  return `NOTE: archived snapshot${date}, not the live page. Cite it with its date.\n`;
}

/**
 * The --json output. The status, the routes tried and the feeds come before the body, and the body comes last, cut at
 * TEXT_MAX_CHARS with `truncated` set when it was.
 */
export function renderJson(result, feeds) {
  const { text, ...meta } = result;
  const truncated = text.length > TEXT_MAX_CHARS;
  const body = truncated ? text.slice(0, TEXT_MAX_CHARS) : text;
  return `${JSON.stringify({ ...meta, feeds, truncated, text: body }, null, 2)}\n`;
}

async function main(argv) {
  const json = argv.includes('--json');
  const allowPrivate = argv.includes('--allow-private');
  const positional = argv.filter((arg) => arg !== '--json' && arg !== '--allow-private');
  const [url] = positional;
  if (!url || positional.length > 1 || !isHttpUrl(url)) {
    process.stderr.write('usage: node scripts/recover-page.mjs <http(s) url> [--json] [--allow-private]\n');
    return 2;
  }
  const refusal = refusalReason(url, { allowPrivate });
  if (refusal) {
    process.stderr.write(`recover-page: ${refusal}; pass --allow-private only if the URL may go to archive services\n`);
    return 2;
  }
  const result = await recoverPage(url);
  const feeds = discoverFeeds(result.text, url);
  if (json) {
    process.stdout.write(renderJson(result, feeds));
  } else if (result.ok) {
    const shown = result.text.slice(0, TEXT_MAX_CHARS);
    process.stdout.write(shown);
    if (shown.length < result.text.length) {
      process.stderr.write(`recover-page: output cut at ${TEXT_MAX_CHARS} characters; use --json for the flags\n`);
    }
    process.stderr.write(provenanceNote(result));
  } else {
    process.stderr.write(`No archive copy found (${result.tried.join(', ') || 'no route tried'}). Next: ${result.next.join(', ')}.\n`);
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
