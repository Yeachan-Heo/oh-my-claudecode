/**
 * sqlite_read: read-only access to SQLite database files (opt-in group `sqlite`). The database work runs in a child
 * process of the tool worker bundle, killed at the time limit (run-in-worker.ts). This module checks the input, the path and the file header, and formats
 * the result for the model.
 */

import { closeSync, openSync, readSync, statSync } from 'fs';
import { z } from 'zod';
import { runInChildProcess } from './run-in-worker.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import type { ToolDefinition } from './types.js';
import type { SqliteEngine, SqliteOperation, SqliteOperationResult } from './worker/sqlite-task.js';

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');
const SQLITE_TIMEOUT_MS = 10_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
const RAW_MAX_ROWS = 1000;
const CELL_CHARS = 40;
const TABLE_NAME_CHARS = 120;
/** The whole result, framing included, stays under this many bytes. */
const RESULT_BYTES = 16 * 1024;
const FRAME_META = { tool: 'sqlite_read', source: 'sqlite database' };

const sqliteReadSchema = {
  path: z.string().describe('SQLite database file'),
  table: z.string().optional().describe('table to read; omit to list the tables'),
  key: z.string().optional().describe('primary key or ROWID of one row of table'),
  where: z.string().optional().describe('condition; no LIMIT, OFFSET, UNION, ATTACH, PRAGMA, ; or comments'),
  order: z.string().optional().describe("'column' or 'column:desc'"),
  limit: z.number().optional().describe('rows, 1-500, default 20'),
  offset: z.number().optional().describe('rows to skip'),
  query: z.string().optional().describe('one SELECT, no comments; a final ; is allowed'),
};

const sqliteReadObject = z.object(sqliteReadSchema);
type SqliteReadInput = z.infer<typeof sqliteReadObject>;

export interface SqliteReadOptions {
  /** Time limit of the database work, in milliseconds. */
  timeoutMs?: number;
  /** Engines to try, in order. Unset means the default order. */
  engines?: readonly SqliteEngine[];
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(error: unknown): ToolResult {
  return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
}

function parseLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1) throw new Error(`limit must be a positive integer; got ${value}`);
  return Math.min(value, MAX_LIMIT);
}

function parseOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) throw new Error(`offset must be a non-negative integer; got ${value}`);
  return value;
}

/** An operation without its path, for each variant of the union (plain Omit would keep only the shared keys). */
type OperationPlan = SqliteOperation extends infer Operation ? (Operation extends unknown ? Omit<Operation, 'path'> : never) : never;

/** The operation the input asks for. The table options apply only to a table, a key or a list of tables, as named. */
function planOperation(input: SqliteReadInput): OperationPlan {
  const { table, key, where, order, limit, offset, query } = input;
  const tableOptions = key !== undefined || where !== undefined || order !== undefined || limit !== undefined || offset !== undefined;
  if (query !== undefined) {
    if (table !== undefined || tableOptions) {
      throw new Error('query cannot be combined with table, key, where, order, limit or offset');
    }
    return { op: 'query', sql: query, maxRows: RAW_MAX_ROWS };
  }
  if (table === undefined) {
    if (tableOptions) throw new Error('table is required with key, where, order, limit or offset');
    return { op: 'list' };
  }
  if (table.length === 0 || table.length > TABLE_NAME_CHARS) {
    throw new Error(`table must be a name of 1 to ${TABLE_NAME_CHARS} characters`);
  }
  if (key !== undefined) {
    if (where !== undefined || order !== undefined || limit !== undefined || offset !== undefined) {
      throw new Error('key cannot be combined with where, order, limit or offset');
    }
    return { op: 'row', table, key };
  }
  return { op: 'table', table, where, order, limit: parseLimit(limit), offset: parseOffset(offset) };
}

/** A SQLite file starts with its fixed 16-byte header. Anything else is refused before the engine opens it. */
function assertSqliteHeader(file: string): void {
  // Checked before open: opening a FIFO or another special file blocks the MCP server thread until a writer appears.
  if (!statSync(file).isFile()) throw new Error(`${file} is not a regular file`);
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const read = readSync(fd, head, 0, head.length, 0);
    if (read !== head.length || !head.equals(SQLITE_HEADER)) {
      throw new Error(`${file} is not a SQLite database: it does not start with the 'SQLite format 3' header`);
    }
  } finally {
    closeSync(fd);
  }
}

/** A cell is at most CELL_CHARS characters on one line, with pipes escaped. */
function renderCell(value: string): string {
  const flat = value.replace(/\r?\n/g, '\\n').replace(/\|/g, '\\|');
  const chars = Array.from(flat);
  return chars.length > CELL_CHARS ? `${chars.slice(0, CELL_CHARS - 1).join('')}…` : flat;
}

function renderTable(columns: string[], rows: string[][]): string {
  if (columns.length === 0) return '(no rows)';
  const line = (cells: string[]): string => `| ${cells.map(renderCell).join(' | ')} |`;
  const lines = [line(columns), `| ${columns.map(() => '---').join(' | ')} |`, ...rows.map(line)];
  if (rows.length === 0) lines.push('(no rows)');
  return lines.join('\n');
}

function renderResult(result: SqliteOperationResult, input: SqliteReadInput): string {
  switch (result.kind) {
    case 'list':
      if (result.tables.length === 0) return '(no tables)';
      return result.tables.map((table) => `${table.name} (${table.rowCount} rows)`).join('\n');
    case 'table': {
      const nextOffset = parseOffset(input.offset) + result.rows.length;
      const parts = [result.schema, '', renderTable(result.columns, result.rows)];
      if (nextOffset < result.totalCount) {
        parts.push(`[${result.totalCount - nextOffset} more rows; set offset to ${nextOffset} to continue]`);
      }
      return parts.join('\n');
    }
    case 'row': {
      if (result.row === null) return `No row with key ${input.key} in table ${input.table}.`;
      const values = result.row;
      return result.columns.map((column, index) => `${column}: ${values[index]}`).join('\n');
    }
    case 'query': {
      const parts = [renderTable(result.columns, result.rows)];
      if (result.truncated) parts.push(`[results cut at ${result.rows.length} rows]`);
      return parts.join('\n');
    }
  }
}

/** The result is cut to the byte cap with the frame counted in it, then framed as untrusted data. */
function frameBody(body: string): string {
  const overhead = Buffer.byteLength(frameUntrusted('', FRAME_META));
  return frameUntrusted(capToolText(body, RESULT_BYTES - overhead), FRAME_META);
}

/**
 * Runs sqlite_read. Errors come back as `isError: true` results, so the server keeps answering. `options` is for tests:
 * a shorter time limit, or one engine.
 */
export async function sqliteRead(args: unknown, options: SqliteReadOptions = {}): Promise<ToolResult> {
  try {
    const parsed = sqliteReadObject.safeParse(args);
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    const input = parsed.data;
    const plan = planOperation(input);
    const file = resolveToolFile(input.path, { insideProject: false });
    assertSqliteHeader(file);
    const result = (await runInChildProcess(
      'sqlite',
      { operation: { ...plan, path: file }, engines: options.engines },
      options.timeoutMs ?? SQLITE_TIMEOUT_MS,
    )) as SqliteOperationResult;
    return textResult(frameBody(renderResult(result, input)));
  } catch (error) {
    return errorResult(error);
  }
}

export const sqliteReadTool: ToolDefinition<typeof sqliteReadSchema> = {
  name: 'sqlite_read',
  description: 'Read-only SQLite access: list tables, read rows by table, where, order, limit and offset, read one row by key, or run one SELECT. A query past the 10-second time limit returns a timed-out error, and its process is killed.',
  annotations: { readOnlyHint: true },
  schema: sqliteReadSchema,
  handler: (args) => sqliteRead(args),
};

export const sqliteTools = [sqliteReadTool];
