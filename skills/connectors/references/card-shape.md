# Evidence card

Card name: `agent_reach_ops_signal_v0`. Each card is one JSON line in `<OMC state root>/connectors/cards/<UTC date>.jsonl`.

| Field | Values |
| --- | --- |
| channel | github, web, rss, v2ex, bilibili, x, reddit, xiaohongshu, other |
| backend | the tool that read it, for example `gh CLI` |
| query | the search text |
| title | the source title |
| url | the source URL, or null |
| summary | short public summary |
| boundary | public_no_login, logged_in_read, private_needs_review, forbidden |
| operation | `read` only |
| observed_at | ISO 8601 UTC time |
| confidence | doctor_status, source_metadata, source_body_reviewed |
| maturity_score | integer 0-3 |
| maturity_reason | why this score |

No other fields are allowed. A card with `operation` other than `read` is refused: the write stops before any line is stored, and the brief stops at the bad line.
