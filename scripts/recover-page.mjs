#!/usr/bin/env node

/**
 * Recover a blocked, paywalled or WAF-protected page from third-party copies.
 *
 * Port of hermes-agent skills/web/blocked-page-recovery/scripts/recover_page.py
 * (MIT, Copyright (c) 2025 Nous Research). The routes, body validation and the
 * fake-success rules follow that file. Additions here: the API-first pivot
 * (pivotCandidates, opt-in), the attempt trail and a time budget across routes.
 *
 * Usage: node scripts/recover-page.mjs <http(s) url> [--json] [--pivot]
 * Exit codes: 0 recovered, 2 bad invocation, 3 no route produced a usable body.
 *
 * Google Cache and AMP caches are never queried: they answer 200 with stubs or
 * interstitials that look like success.
 */

import process from 'process';
import { pathToFileURL, URL } from 'node:url';
import { TextDecoder } from 'node:util';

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
const PIVOT_QUERY_LIMIT = 6;
const BROWSER_TIER = 'browser-tier';
const FEED_CANDIDATES = ['/feed', '/rss', '/sitemap.xml'];
const FEED_TYPES = ['application/rss+xml', 'application/atom+xml'];
const decoder = new TextDecoder();

function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

async function get(fetchImpl, url, headers = {}) {
  try {
    const res = await fetchImpl(url, {
      headers: { 'user-agent': USER_AGENT, ...headers },
      redirect: 'follow',
      signal: globalThis.AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    });
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), source: res.url || url };
  } catch {
    return { status: 0, bytes: new Uint8Array(0), source: url };
  }
}

function pageTitle(text) {
  const match = TITLE_RE.exec(text.slice(0, TITLE_SCAN_CHARS));
  return match ? match[1].replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/**
 * Judge a 200 body: null when it looks like real content, otherwise why it is not
 * ('rate_limited', 'stub' or 'too_small'). `floorKey` names the MIN_BODY_BYTES entry.
 */
export function validateBody(bytes, floorKey, targetUrl) {
  const text = decoder.decode(bytes);
  const title = pageTitle(text);
  const small = bytes.length < SMALL_BODY_BYTES;
  if (RATE_LIMIT_RE.test(title) || (small && RATE_LIMIT_RE.test(text))) return 'rate_limited';
  // An interstitial or a redirect stub is a stub at any size; only a plain short body is too small.
  if (INTERSTITIAL_TITLES.some((candidate) => title.includes(candidate))) return 'stub';
  // A small page whose only job is bouncing back to the blocked host (the AMP-cache failure mode).
  if (small && REDIRECT_STUB_RE.test(text) && text.includes(new URL(targetUrl).hostname)) return 'stub';
  if (bytes.length < MIN_BODY_BYTES[floorKey]) return 'too_small';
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
  const discovery = await get(ctx.fetch, `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`);
  if (discovery.status === 200) {
    const closest = closestSnapshot(discovery.bytes);
    if (closest?.available && closest.url) {
      snapshotUrl = closest.url.replace('http://web.archive.org', 'https://web.archive.org');
      timestamp = closest.timestamp ?? null;
    }
  }
  // The discovery API rate-limits far more than snapshot serving; /web/2/ redirects to the newest snapshot.
  snapshotUrl ??= `https://web.archive.org/web/2/${url}`;
  const copy = await get(ctx.fetch, snapshotUrl);
  if (record(ctx, 'wayback', 'wayback', copy, url) !== 'ok') return null;
  timestamp ??= copy.source.match(/\/web\/(\d{14})\//)?.[1] ?? null;
  return hitOf('wayback', 'snapshot', snapshotDate(timestamp), copy);
}

async function tryArchiveToday(url, ctx) {
  for (const host of ARCHIVE_TODAY_HOSTS) {
    const copy = await get(ctx.fetch, `https://${host}/newest/${url}`);
    if (record(ctx, host, 'archive_today', copy, url) !== 'ok') continue;
    // archive.today puts the snapshot date in the page itself, so the date stays unknown here.
    return hitOf(host, 'snapshot', null, copy);
  }
  return null;
}

async function tryJina(url, ctx) {
  const key = ctx.env.JINA_API_KEY;
  if (!key) return null;
  const copy = await get(ctx.fetch, `https://r.jina.ai/${url}`, { Authorization: `Bearer ${key}` });
  if (record(ctx, 'jina', 'jina', copy, url) !== 'ok') return null;
  return hitOf('jina', 'live', null, copy);
}

/**
 * API-first pivot: query the same-host candidates in order. GraphQL is reported
 * but never queried, and at most PIVOT_QUERY_LIMIT requests are sent.
 */
async function tryPivot(candidates, ctx) {
  const queries = candidates.filter((candidate) => new URL(candidate).pathname !== '/graphql').slice(0, PIVOT_QUERY_LIMIT);
  for (const candidate of queries) {
    if (ctx.expired()) {
      ctx.tried.push({ route: 'budget', outcome: 'error' });
      return null;
    }
    const copy = await get(ctx.fetch, candidate);
    if (record(ctx, 'api-pivot', 'api_pivot', copy, candidate) === 'ok') return hitOf('api-pivot', 'live', null, copy);
  }
  return null;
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
  const deadline = now() + BUDGET_MS;
  const ctx = { fetch, env, tried, lastBody: null, expired: () => now() > deadline };
  let hit = null;
  for (const route of ROUTES) {
    if (ctx.expired()) {
      tried.push({ route: 'budget', outcome: 'error' });
      break;
    }
    hit = await route(url, ctx);
    if (hit) break;
  }
  const candidates = pivotCandidates(url, ctx.lastBody ? decoder.decode(ctx.lastBody) : '');
  if (!hit && pivot && env.OMC_PAGE_RECOVERY === '1') hit = await tryPivot(candidates, ctx);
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
    next: { pivot: candidates, browser: BROWSER_TIER },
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
      target = new URL(href, page);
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

function provenanceNote(result) {
  if (result.provenance !== 'snapshot') return '';
  const date = result.snapshot_date ? ` from ${result.snapshot_date}` : '';
  return `NOTE: archived snapshot${date}, not the live page. Cite it with its date.\n`;
}

async function main(argv) {
  const json = argv.includes('--json');
  const pivot = argv.includes('--pivot');
  const positional = argv.filter((arg) => arg !== '--json' && arg !== '--pivot');
  const [url] = positional;
  if (!url || positional.length > 1 || !isHttpUrl(url)) {
    process.stderr.write('usage: node scripts/recover-page.mjs <http(s) url> [--json] [--pivot]\n');
    return 2;
  }
  if (pivot && process.env.OMC_PAGE_RECOVERY !== '1') {
    process.stderr.write('recover-page: --pivot needs OMC_PAGE_RECOVERY=1; no pivot request was sent.\n');
  }
  const result = await recoverPage(url, { pivot });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(result.text);
    process.stderr.write(provenanceNote(result));
  } else {
    const trail = result.tried.map((step) => `${step.route}:${step.outcome}`).join(', ') || 'no route tried';
    process.stderr.write(
      `No archive copy found (${trail}). Next: ${result.next.pivot.length} pivot candidates ` +
        `(--pivot with OMC_PAGE_RECOVERY=1), then ${result.next.browser}.\n`,
    );
  }
  return result.code;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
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
