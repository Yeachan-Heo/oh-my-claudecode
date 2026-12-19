# Tokens

Run the deterministic extractor first. It reads literal values only and never runs project code.

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/extract-tokens.mjs" --project <repo> --out <out>
```

It writes `<out>/10_design/tokens.json` and `<out>/90_evidence/conflicts.md`. Read the conflicts file before you use any token.

## Sources and confidence

| Source | Confidence |
|---|---|
| `tailwind.config.*`, `theme.*`, `tokens.json` (code defined) | 0.95 |
| CSS custom properties in `:root` | 0.90 |
| Computed styles from a browser MCP | 0.60 |
| Inferred (colour clustering, scale detection) | 0.40 to 0.60 |

Each token carries `omc: {source, confidence, file}`. Consumers such as `visual-verdict` decide what to trust from that block.

## Rules

- The higher confidence wins. On equal confidence the first source in path order wins. Every disagreement is in `conflicts.md`; never settle one silently.
- The extractor skips values it cannot read literally: `var(...)` references, template strings, function calls and identifiers. Do not guess them. If a token matters, read its file and record it with the source and file you actually saw.
- A W3C leaf with an object `$value` (for example `{value, unit}`) is not read. Note it as a gap.
- In `tokens.json` only `$value` leaves are tokens. A bare string is not read.
- A token that is also the prefix of other tokens sits at `<name>.DEFAULT`, beside its variants: for example `primary.DEFAULT` and `primary.foreground`.
- A `tokens.json` that cannot be parsed is skipped. It is listed under "Unreadable sources" in `conflicts.md`; read it by hand.

## Computed-style colours (optional)

When a browser MCP gives computed colours, save them as a JSON array of colour strings (`#rgb`, `#rrggbb`, `rgb()` or `rgba()`) to `<out>/90_evidence/colors.json`, then cluster them:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/cluster-colors.mjs" --in <out>/90_evidence/colors.json --out <out>/10_design/clusters.json --k 8
```

Clusters are candidates with confidence 0.60, and they stay in `<out>/10_design/clusters.json`, apart from `tokens.json`. Translucent colours (alpha below 1) are skipped and counted. Promote a cluster to `tokens.json` only when code uses that colour.
