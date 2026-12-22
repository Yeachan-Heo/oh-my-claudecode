# Output layout

All output goes under one output directory, `design-extract/` in the repository root unless the user names another. Never write into the source tree.

```
design-extract/
  10_design/
    tokens.json        W3C-style tokens with an omc block (extract-tokens.mjs)
    components.json    component records (components.md)
    components.csv     the same records as CSV
    clusters.json      computed-colour clusters, if a browser capture was given (cluster-colors.mjs)
  20_product/
    intent.md
    c4.mmd
    inventory.md
    prd.md
    stories.md
    api-contracts.md
    deployment-plan.md
    quality-gates.md
  90_evidence/
    colors.json        computed colours from a browser capture, the input to cluster-colors.mjs
    conflicts.md       token conflicts and unreadable sources (extract-tokens.mjs)
    extraction-log.md  one entry per step (product.md, step 9)
```

Rules:

- Scripts write only `10_design/tokens.json`, `10_design/clusters.json` and `90_evidence/conflicts.md`. The rest, including `90_evidence/colors.json`, is written by the skill.
- Re-running the skill replaces files in place. Do not keep old copies next to them; `extraction-log.md` is appended, not replaced.
- Each Markdown file starts with a line naming the repository commit (`git rev-parse --short HEAD`, or `no git` when there is none), so a reader knows which code it describes. `90_evidence/conflicts.md` is the exception: the script writes it with its own heading and no commit line. JSON and CSV files stay plain.
- Do not copy secrets, `.env` values or credential files into any output. If one shows up in a scanned file, note its path and leave the value out.
