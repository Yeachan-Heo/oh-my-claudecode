#!/usr/bin/env node

/**
 * Recover a blocked, paywalled or WAF-protected page from third-party copies.
 *
 * Port of hermes-agent skills/web/blocked-page-recovery/scripts/recover_page.py
 * (MIT, Copyright (c) 2025 Nous Research). The routes, body validation and the
 * fake-success rules follow that file. Additions here: the API-first pivot
 * (pivotCandidates) and a time budget across routes.
 *
 * Usage: node scripts/recover-page.mjs <http(s) url> [--json]
 * Exit codes: 0 recovered, 2 bad invocation, 3 no route produced a usable body.
 *
 * Google Cache and AMP caches are never queried: they answer 200 with stubs or
 * interstitials that look like success.
 */

import { pathToFileURL } from 'node:url';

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
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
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

/** Return a rejection reason for a body, or null when it looks like real content. */
export function validateBody(bytes, route, targetUrl) {
  const text = decoder.decode(bytes);
  const title = pageTitle(text);
  const small = bytes.length < SMALL_BODY_BYTES;
  if (RATE_LIMIT_RE.test(title) || (small && RATE_LIMIT_RE.test(text))) return 'rate_limited';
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
    const copy = await get(ctx.fetch, `https://${host}/newest/${url}`);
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
  const copy = await get(ctx.fetch, `https://r.jina.ai/${url}`, { Authorization: `Bearer ${key}` });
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
  const ctx = { fetch, env, tried };
  const deadline = now() + BUDGET_MS;
  let hit = null;
  for (const route of ROUTES) {
    if (now() > deadline) {
      tried.push('budget:exhausted');
      break;
    }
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
  const positional = argv.filter((arg) => arg !== '--json');
  const [url] = positional;
  if (!url || positional.length > 1 || !isHttpUrl(url)) {
    process.stderr.write('usage: node scripts/recover-page.mjs <http(s) url> [--json]\n');
    return 2;
  }
  const result = await recoverPage(url);
  if (json) {
    process.stdout.write(`${JSON.stringify({ ...result, pivot: pivotCandidates(url, result.text) }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(result.text);
    process.stderr.write(provenanceNote(result));
  } else {
    process.stderr.write(`No archive copy found (${result.tried.join(', ') || 'no route tried'}). Next: ${result.next.join(', ')}.\n`);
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
