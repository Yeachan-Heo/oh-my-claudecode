---
name: blocked-page-recovery
description: Recover a page that a fetch blocks (403, 429, paywall, bot wall) from archive copies. Cites snapshots with their date.
disable-model-invocation: true
---

<!-- Adapted from hermes-agent skills/web/blocked-page-recovery/SKILL.md (MIT, Nous Research). -->

# Blocked-Page Recovery

Use this when a page will not fetch: 403 or 429, a Cloudflare "Just a moment..." page, a paywall, or a bot-detection interstitial. Do not give up and do not retry the same URL. Third-party services often hold a copy of the page. Work down the ladder, cheapest first.

## The ladder

```
1. Wayback Machine  - archive.org "available" API (snapshot + timestamp)
2. archive.today    - domain rotation: archive.ph, .md, .li, .is
3. Jina Reader      - only if JINA_API_KEY is set (live server-side render)
4. API-first pivot  - same-host JSON API or .json answer (`--pivot`, needs OMC_PAGE_RECOVERY=1)
5. Real browser     - the browser tool, the last and most expensive resort
```

Steps 1 to 4 are the script (step 4 only with `--pivot`). For step 5 read `references/browser-tier.md`: archive, platform reader, then browser layers.

Run steps 1 to 3 in one shot:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/recover-page.mjs" "<url>" --json
```

The script tries each route in order, rejects bad bodies (see "Fake successes"), and prints the first genuine copy with its provenance. Exit code 0 means recovered, 3 means no route worked. The JSON `tried` list holds one `{route, outcome}` entry per attempt (`ok`, `none`, `rate_limited`, `target_error:<status>`, `stub`, `too_small`, `not_json`, `error`), and `{route: "budget", outcome: "exhausted"}` when the time budget stops the run. The archive phase's budget mark is dropped when the pivot starts on its own budget, so a run keeps at most one. `{route: "pivot-dns", outcome: "refused:private_address"}` or `{route: "pivot-dns", outcome: "refused:dns_failed"}` means the pivot sent no request to the blocked host (see Privacy). On failure `next.pivot` lists the same-host addresses for step 4; after a pivot run it keeps only the leads that no answer settled: addresses the pivot did not query, GraphQL, and feeds or sitemaps that answered in another format. An API or `.json` address that answered HTML is settled, not a lead. A refused host leaves no leads. `next.browser` always names the browser layer.

Step 4 is a second call, and only after the user agrees to requests to the blocked site (see Privacy). The user sets `OMC_PAGE_RECOVERY=1` in their own environment; never add it to a command yourself. Without the variable, `--pivot` sends no request to the blocked site (the archive routes of step 1 still run):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/recover-page.mjs" "<url>" --json --pivot
```

It resolves the blocked host first and sends nothing when the host is refused (see Privacy). Then it queries at most six same-host addresses, in the order of `next.pivot`, never GraphQL, within a 25 s budget of its own. See [API-first pivot](#api-first-pivot).

## Privacy

The page address is sent to archive.org and archive.today, and to Jina when `JINA_API_KEY` is set. Ask the user before you run the script, and do not run it without their agreement. `--pivot` sends requests to the blocked site itself, not to a third party: tell the user this before you run it.

The script refuses, with exit 2 and no request, a URL that carries credentials, a query string or a fragment (tokens and signatures live there), a private or local host (including names such as `printer.local`, `wiki.internal` or `nas.lan`, and the 100.64.0.0/10 range), or a host without a dot. Do not work around a refusal with `--allow-private` unless the user agrees that this URL may go to those services.

`--pivot` sends requests to the blocked host, so it checks that host before the first request. It resolves the name; a failed or slow lookup, an empty answer, or any address that is loopback, private, CGNAT or link-local (IPv4, IPv6, and IPv4 written inside IPv6) refuses the host, and the pivot sends nothing. A redirect from a candidate is not followed, so its target is never requested. The connection is not pinned to the checked address, because the global `fetch` takes no lookup option: an answer that changes between the check and the connection is not caught. `--allow-private` skips this check too.

The body it prints is cut at 100000 characters; the `--json` output carries `truncated` and the status and the routes tried before the body.

## Provenance discipline

Every recovered copy carries a provenance. Keep it when you cite:

| Route | Provenance | How to cite |
|-------|-----------|-------------|
| Wayback, archive.today | `snapshot` | Cite WITH the snapshot date, for example "as archived 2026-08-01". Never present a snapshot as the live page. |
| Jina Reader | `live` | A server-side re-render of the live page. Cite it normally. |
| `api-pivot` | `live` | A same-host JSON answer from the address in `source`. It is an API answer, not the article page: say which address it came from, and never present it as the article. |

If the user needs current data (prices, availability, breaking news), a snapshot is context, not an answer. Say so and state its age.

## Fake successes

Some routes return HTTP 200 with a plausible body that is not the page. The script rejects these; reject them by hand too:

- Google Cache is gone. `webcache.googleusercontent.com` returns a Google Search interstitial with a JavaScript redirect. Never use it.
- AMP caches (`*.cdn.ampproject.org`) often return a short `<title>Redirecting</title>` meta-refresh stub that points back at the blocked URL. Treating it as a success starts a fetch loop.
- Rate-limit bodies: an archive.today 429 page can be several KB of HTML. Check the content (the title and the expected words), not only the size.

The script rejects a body that is below a per-route byte floor, that is a meta-refresh or JavaScript redirect to the original host, that has an interstitial title ("Just a moment", "Redirecting", "Google Search", "Attention Required") or that reports rate limiting.

## API-first pivot

Bot walls guard the HTML far more than the data behind it. After two or three blocked attempts on one site, stop working on the HTML and look for:

- `/api/...`, `/graphql`, or a `.json` variant of the page URL
- an RSS or Atom feed (`/feed`, `/rss`, or a `<link rel="alternate">` in a copy you recovered)
- a sitemap (`/sitemap.xml`) that names canonical URLs which may not be gated

A pivot hit must be a JSON object: a JSON array is not one. A 200 HTML page, feed or sitemap, or a JSON array, is refused with `not_json` and is never recovered as the page. Feeds and sitemaps stay in `next.pivot` as leads: read them and report them as leads, not as the article.

## Proxy relays: do not use them

Generic web proxy relays see the traffic in clear text. Never send cookies or Authorization headers through one, and do not use one for anything the user will rely on, because its provenance cannot be checked. Prefer archives, which at least date their copies.
