---
name: data-analysis
description: Analyze CSV, Parquet, or JSON data with DuckDB SQL and Polars frames through Bash. Pushes filters and aggregates into the engine before loading, and reports the query, the input, the row count, and the elapsed time. Invoke manually with the file and the question.
disable-model-invocation: true
---

# Data Analysis

Analyze tabular data with DuckDB (SQL) and Polars (frames) from the shell. The `scientist` agent's `python_repl` blocks imports and file access, so this skill runs Python through `Bash` with the user's interpreter.

## Check the engines first

```bash
python3 -c "import duckdb, polars"
```

- Python 3.11 or newer is required.
- If an import fails, report the missing package and stop. Install only with the user's agreement, then run with `uv run --with duckdb --with polars python3 ...`.
- A missing package is a report, not a reason to estimate the result.

## Pick the engine

- **DuckDB** for SQL: filters, joins, group-bys, and direct reads of CSV, Parquet, and JSON files.
- **Polars** for frames when the logic is clearer as column expressions. See [Polars notes](references/polars.md).
- **numpy** and **matplotlib** for numeric work and charts when the user asks for a chart.
- **pandas** only when the user asks for it or it is the only installed library.

## Compute before loading

Push filters, projections, and aggregates into the query. Load a file into Python memory only when the result fits. The host substitutes `CLAUDE_SKILL_DIR` for expanded skill text; a compacted plugin body falls back to the plugin root. For a one-off question, use the query script:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skill-bodies/data-analysis" "${CLAUDE_PLUGIN_ROOT:-}/skills/data-analysis" "${OMC_PLUGIN_ROOT:-}/skill-bodies/data-analysis" "${OMC_PLUGIN_ROOT:-}/skills/data-analysis"; do [ -f "$H/scripts/quick_query.py" ] && break; H=; done; [ -n "$H" ] || exit 1
python3 "$H/scripts/quick_query.py" data.csv "SELECT region, count(*) AS n FROM t GROUP BY region" --limit 50
python3 "$H/scripts/quick_query.py" data.csv --describe
```

- The file is exposed as the view `t`; the reader is chosen by extension (`.csv`, `.parquet`, `.json`, `.jsonl`, `.ndjson`).
- No SQL runs `SELECT * FROM t LIMIT 20`.
- `--limit N` caps printed rows (default 1000); the output says when it was capped.
- Exit codes: 2 for bad input, 3 when `duckdb` is not installed, 1 when the query fails.

For repeated queries on a large CSV, convert once to Parquet in a scratch directory and query that file, never the checkout:

```bash
scratch="$(mktemp -d)"
python3 -c "import duckdb; duckdb.sql(\"COPY (SELECT * FROM read_csv_auto('data.csv')) TO '${scratch}/data.parquet' (FORMAT parquet)\")"
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skill-bodies/data-analysis" "${CLAUDE_PLUGIN_ROOT:-}/skills/data-analysis" "${OMC_PLUGIN_ROOT:-}/skill-bodies/data-analysis" "${OMC_PLUGIN_ROOT:-}/skills/data-analysis"; do [ -f "$H/scripts/quick_query.py" ] && break; H=; done; [ -n "$H" ] || exit 1
python3 "$H/scripts/quick_query.py" "${scratch}/data.parquet" "SELECT count(*) FROM t"
```

Report the scratch path and follow [where to compute](references/placement.md).

## Excel files

Excel files are not read directly. Export the sheet to CSV or Parquet first. Text extraction keeps the values but not the column types, so state the column types you assumed before trusting numeric results.

## Report

Every result states:

- the query or code that ran,
- the input file,
- the row count,
- the elapsed time.

Keep printed output short: a few sample rows, not the full table. Write large results to a file and report the path.
