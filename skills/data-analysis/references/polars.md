# Polars notes

These notes target the Polars 1.x API. Check the installed version before relying on a call:

```bash
python3 -c "import polars; print(polars.__version__)"
```

## Common calls

- Group and aggregate: `df.group_by("region").agg(pl.len().alias("rows"), pl.col("amount").sum().alias("total"))`. Polars 1.x spells it `group_by`.
- Filter: `df.filter(pl.col("status") == "paid")`.
- Select columns: `df.select(["id", "amount"])`.
- Join: `orders.join(users, on="user_id", how="left")`.
- Lazy read with pushdown: `pl.scan_parquet("data.parquet").filter(pl.col("year") == 2026).group_by("region").agg(pl.col("amount").sum()).collect()`.
- Row count of a frame: `df.height`.

## Reading CSV

- Read with `pl.read_csv("data.csv")`, then check `df.schema`.
- Type inference can guess wrong for identifiers with leading zeros or mixed values. Pass `schema_overrides={"zip": pl.Utf8}` for those columns.

## Pitfalls

- Call `.collect()` once, at the end of a lazy chain. Collecting in the middle loads the data twice.
- `pl.col(...).count()` counts non-null values; use `pl.len()` for the row count.
- Use expressions instead of row-wise functions. For the unavoidable row-wise case, use `map_elements`.
- Keep the result's row count and the input's row count in the report; a filter that drops everything is a finding, not an empty success.
