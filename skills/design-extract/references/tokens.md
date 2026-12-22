# Tokens

Run the deterministic extractor first. It reads literal values only and never runs project code.

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/extract-tokens.mjs" --project <repo> --out <out>
```

It writes `<out>/10_design/tokens.json` and `<out>/90_evidence/conflicts.md`. Read the conflicts file before you use any token. It prints the counts of tokens, conflicts and unreadable sources; a non-zero unreadable count means some source was not read.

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
- The extractor skips values it cannot read literally: `var(...)` references in any source (also `hsl(var(...))`), DTCG aliases such as `{color.blue-500}`, template strings, function calls and identifiers. Do not guess them. If a token matters, read its file and record it with the source and file you actually saw.
- A W3C leaf whose `$value` is an object (for example `{value, unit}`) or a number is not read. Note it as a gap. A theme file that declares `export const colors = {` (not a `colors:` key) is not read either.
- In `tokens.json` only `$value` leaves are tokens. A bare string is not read.
- A token that is also the prefix of other tokens sits at `<name>.DEFAULT`, beside its variants: for example `primary.DEFAULT` and `primary.foreground`.
- A `tokens.json` that cannot be parsed is skipped. It is listed under "Unreadable sources" in `conflicts.md` as `invalid JSON`, without its content; read it by hand.
- Comments and string literals are not read: a `colors:` or `spacing:` object inside a comment or a string is ignored.
- The extractor does not descend into `.git`, `.claude`, `.worktrees`, `node_modules`, `build`, `dist`, `out`, `coverage`, `.next`, `.omc`, or into a nested directory that has its own `.git`. A file over 2 MB and a directory it cannot list are listed under "Unreadable sources"; the rest is still read. An unreadable `--project` stops the run.

## Computed-style colours (optional)

When a browser MCP gives computed colours, save them as a JSON array of colour strings (`#rgb`, `#rrggbb`, `rgb()` or `rgba()`) to `<out>/90_evidence/colors.json`, then cluster them:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/cluster-colors.mjs" --in <out>/90_evidence/colors.json --out <out>/10_design/clusters.json --k 8
```

Clusters are candidates with confidence 0.60, and they stay in `<out>/10_design/clusters.json`, apart from `tokens.json`. Translucent colours (alpha below 1) are skipped and counted. Promote a cluster to `tokens.json` only when code uses that colour.
