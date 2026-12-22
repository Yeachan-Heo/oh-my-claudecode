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
| 0 | exploratory: fewer than 10 stars |
| 1 | weak but visible: 10 or more stars |
| 2 | emerging: 100 or more stars |
| 3 | mature: 1000 or more stars |

The score is a popularity proxy only. It does not check availability or staleness.

Use public attention only as a clue. Do not copy unverified claims from drama or rumor into a draft.
