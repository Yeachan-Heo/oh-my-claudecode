# Where to compute

Choose the place of each computation before loading any data.

- **Aggregate in the engine.** A large CSV filtered to a few thousand rows is a DuckDB query, not a full `read_csv` into Python.
- **Read from the source path.** Do not copy inputs into the repository or into a temporary directory unless the user asks.
- **Keep intermediates in a scratch directory.** Write converted Parquet files to a scratch path and name that path in the report.
- **Attach databases read-only.** For an existing `.duckdb` file, open it with `duckdb.connect("file.duckdb", read_only=True)`.
- **Write large results to a file.** Report the path and the row count instead of printing the rows.
- **Limit what enters the chat.** Show a few sample rows and the aggregate numbers. Do not paste whole columns of personal or sensitive data.
- **Keep work local.** Do not send the data to a network service to compute it.
