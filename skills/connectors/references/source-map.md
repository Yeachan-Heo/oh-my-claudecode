# Source map

## Route boundaries

| Route | Boundary | Use |
| --- | --- | --- |
| github | logged_in_read | repo search metadata through `gh api` GET |
| web, rss, v2ex, bilibili | public_no_login | read through `agent-reach <channel> ...`; no adapter in `omc connectors` yet |
| any other channel (x, reddit, ...) | private_needs_review | metadata only; owner review before any body read |

A route that needs cookies, platform login, private groups or DMs stops at metadata and opens a gate.

`omc connectors source-map` prints each route with `queried` or `not_queried`.

## Maturity scale

| Score | Meaning |
| --- | --- |
| 0 | noise, unavailable or stale |
| 1 | weak exploratory signal |
| 2 | emerging signal |
| 3 | mature signal |

GitHub repositories score by stars: 1000 or more gives 3, 100 or more gives 2, 10 or more gives 1, fewer gives 0.

Use public attention only as a clue. Do not copy unverified claims from drama or rumor into a draft.
