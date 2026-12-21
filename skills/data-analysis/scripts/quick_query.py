#!/usr/bin/env python3
"""Run one SQL query over a CSV, Parquet, or JSON file with DuckDB.

Usage: quick_query.py <file> [SQL] [--describe] [--limit N]

The file is exposed as the view `t`. With no SQL the query is
`SELECT * FROM t LIMIT 20`. The last output line is always
`rows=<n> elapsed_ms=<t>`.

Exit codes: 0 success, 1 query failed, 2 bad input, 3 duckdb not installed.
"""

import argparse
import os
import sys
import time

READERS = {
    ".csv": "read_csv_auto",
    ".parquet": "read_parquet",
    ".json": "read_json_auto",
    ".jsonl": "read_json_auto",
    ".ndjson": "read_json_auto",
}

EXCEL_SUFFIXES = (".xlsx", ".xls")
DEFAULT_SQL = "SELECT * FROM t LIMIT 20"


def print_table(columns, rows):
    cells = [["" if value is None else str(value).replace("\n", "\\n") for value in row] for row in rows]
    widths = [len(column) for column in columns]
    for row in cells:
        for index, cell in enumerate(row):
            widths[index] = max(widths[index], len(cell))
    print(" | ".join(column.ljust(width) for column, width in zip(columns, widths)))
    print("-+-".join("-" * width for width in widths))
    for row in cells:
        print(" | ".join(cell.ljust(width) for cell, width in zip(row, widths)))


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Run one DuckDB query over a CSV, Parquet, or JSON file.")
    parser.add_argument("file", help="input file; exposed as the view t")
    parser.add_argument("sql", nargs="?", help="SQL over the view t (default: SELECT * FROM t LIMIT 20)")
    parser.add_argument("--describe", action="store_true", help="show the column types of t (DESCRIBE t)")
    parser.add_argument("--limit", type=int, default=1000, help="maximum rows to print (default: 1000)")
    args = parser.parse_args(argv)
    if args.limit < 1:
        parser.error("--limit must be at least 1")
    if args.describe and args.sql:
        parser.error("--describe cannot be combined with SQL")
    return args


def main(argv=None):
    args = parse_args(argv)
    path = args.file
    suffix = os.path.splitext(path)[1].lower()
    if suffix in EXCEL_SUFFIXES:
        print(f"{path}: Excel files are not read directly; export to CSV or Parquet first", file=sys.stderr)
        return 2
    reader = READERS.get(suffix)
    if reader is None:
        print(f"{path}: unsupported file type; use CSV, Parquet, or JSON", file=sys.stderr)
        return 2
    if not os.path.isfile(path):
        print(f"{path}: file not found", file=sys.stderr)
        return 2

    try:
        import duckdb
    except ImportError:
        print("duckdb not installed; install it only after the user agrees", file=sys.stderr)
        return 3

    escaped = path.replace("'", "''")
    if args.describe:
        sql = "DESCRIBE t"
    else:
        sql = args.sql or DEFAULT_SQL

    con = duckdb.connect()
    try:
        con.execute(f"CREATE VIEW t AS SELECT * FROM {reader}('{escaped}')")
        start = time.perf_counter()
        cursor = con.execute(sql)
        columns = [description[0] for description in cursor.description] if cursor.description else []
        fetched = cursor.fetchmany(args.limit + 1)
        elapsed_ms = int((time.perf_counter() - start) * 1000)
    except Exception as exc:
        print(f"query failed: {exc}", file=sys.stderr)
        return 1
    finally:
        con.close()

    rows = fetched[: args.limit]
    if columns:
        print_table(columns, rows)
    if len(fetched) > args.limit:
        print(f"output capped at --limit {args.limit}; add LIMIT to the SQL or raise --limit")
    print(f"rows={len(rows)} elapsed_ms={elapsed_ms}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
