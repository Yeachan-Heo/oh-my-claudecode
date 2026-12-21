import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(__dirname, '..', '..', 'skills', 'data-analysis');
const SCRIPT = join(SKILL_DIR, 'scripts', 'quick_query.py');

// Stand-in for the duckdb package: records every statement and returns two rows.
const FAKE_DUCKDB = `import os


class _Cursor:
    description = (("n", None, None, None, None, None, None),)

    def __init__(self, rows):
        self._rows = rows

    def fetchmany(self, size):
        if os.environ.get("QUERY_FAIL") == "fetch":
            raise RuntimeError("fetch failed")
        return self._rows[:size]


class _Connection:
    def execute(self, sql):
        with open(os.environ["QUERY_LOG"], "a", encoding="utf-8") as fh:
            fh.write(sql + "\\n")
        if os.environ.get("QUERY_FAIL") == "execute" and sql == "SELECT fail":
            raise RuntimeError("execute failed")
        if "null_value" in sql:
            return _Cursor([(None,), (2,)])
        return _Cursor([] if "WHERE false" in sql else [(1,), (2,)])

    def close(self):
        path = os.environ.get("QUERY_CLOSE_LOG")
        if path:
            with open(path, "a", encoding="utf-8") as fh:
                fh.write("closed\\n")


def connect(*args, **kwargs):
    return _Connection()
`;

const BROKEN_DUCKDB = 'raise ImportError("no module named duckdb")\n';

const hasPython3 = spawnSync('python3', ['--version']).status === 0;
const hasDuckdb = hasPython3 && spawnSync('python3', ['-c', 'import duckdb']).status === 0;
const itPython = it.skipIf(!hasPython3);

let root = '';
let fakeDir = '';
let brokenDir = '';
let dataDir = '';
let logCount = 0;

beforeAll(() => {
  if (!hasPython3) return;
  root = mkdtempSync(join(tmpdir(), 'omc-data-analysis-'));
  fakeDir = join(root, 'fake');
  brokenDir = join(root, 'broken');
  dataDir = join(root, 'data');
  mkdirSync(fakeDir);
  mkdirSync(brokenDir);
  mkdirSync(dataDir);
  writeFileSync(join(fakeDir, 'duckdb.py'), FAKE_DUCKDB);
  writeFileSync(join(brokenDir, 'duckdb.py'), BROKEN_DUCKDB);
  writeFileSync(join(dataDir, 'd.csv'), 'a,b\n1,2\n3,4\n');
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function dataFile(name: string): string {
  const path = join(dataDir, name);
  writeFileSync(path, 'x');
  return path;
}

function runQuery(args: string[], pythonPath = fakeDir, extraEnv: NodeJS.ProcessEnv = {}) {
  logCount += 1;
  const log = join(root, `log-${logCount}.txt`);
  const closeLog = join(root, `close-${logCount}.txt`);
  const result = spawnSync('python3', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: pythonPath, QUERY_LOG: log, QUERY_CLOSE_LOG: closeLog, ...extraEnv },
  });
  const queries = existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n')
    : [];
  const closed = existsSync(closeLog)
    ? readFileSync(closeLog, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, queries, closed };
}

function lastLine(text: string): string {
  const lines = text.trimEnd().split('\n');
  return lines[lines.length - 1];
}

describe('data-analysis quick_query.py', () => {
  itPython('creates the view with the CSV reader and prints rows and elapsed time', () => {
    const file = dataFile('d.csv');
    const result = runQuery([file, 'SELECT count(*) FROM t']);
    expect(result.status).toBe(0);
    expect(result.queries).toEqual([
      `CREATE VIEW t AS SELECT * FROM read_csv_auto('${file}')`,
      'SELECT count(*) FROM t',
    ]);
    expect(lastLine(result.stdout)).toMatch(/^rows=2 elapsed_ms=\d+$/);
  });

  itPython('prints rows=0 without an output-cap warning when a query returns no rows', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT * FROM t WHERE false']);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('output capped at --limit');
    expect(lastLine(result.stdout)).toMatch(/^rows=0 elapsed_ms=\d+$/);
  });

  itPython('renders NULL cells as blanks with the final rows summary', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT null_value FROM t']);
    expect(result.status).toBe(0);
    expect(result.stdout.trimEnd().split('\n').slice(0, 4)).toEqual(['n', '-', ' ', '2']);
    expect(lastLine(result.stdout)).toMatch(/^rows=2 elapsed_ms=\d+$/);
  });

  itPython('runs the default LIMIT 20 query when no SQL is given', () => {
    const result = runQuery([dataFile('d.csv')]);
    expect(result.status).toBe(0);
    expect(result.queries[1]).toBe('SELECT * FROM t LIMIT 20');
  });

  itPython('runs DESCRIBE on the view with --describe', () => {
    const result = runQuery([dataFile('d.csv'), '--describe']);
    expect(result.status).toBe(0);
    expect(result.queries[1]).toBe('DESCRIBE t');
  });

  itPython('chooses the Parquet, JSON, and NDJSON readers by extension', () => {
    const parquet = runQuery([dataFile('p.parquet')]);
    expect(parquet.queries[0]).toContain(`read_parquet('${join(dataDir, 'p.parquet')}')`);
    for (const name of ['j.json', 'e.jsonl', 'f.ndjson']) {
      const result = runQuery([dataFile(name)]);
      expect(result.queries[0]).toContain(`read_json_auto('${join(dataDir, name)}')`);
    }
  });

  itPython('doubles apostrophes in the file path', () => {
    const file = dataFile("o'brien.csv");
    const result = runQuery([file]);
    expect(result.status).toBe(0);
    expect(result.queries[0]).toBe(
      `CREATE VIEW t AS SELECT * FROM read_csv_auto('${join(dataDir, "o''brien.csv")}')`,
    );
  });

  itPython('exits 2 and asks for CSV or Parquet export for Excel files', () => {
    const result = runQuery([dataFile('d.xlsx')]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('export to CSV or Parquet first');
    expect(result.queries).toEqual([]);
  });

  itPython('exits 2 for unsupported extensions and missing files', () => {
    expect(runQuery([dataFile('notes.txt')]).status).toBe(2);
    expect(runQuery([join(dataDir, 'missing.csv')]).status).toBe(2);
  });

  itPython('exits 3 when the duckdb module cannot be imported', () => {
    const result = runQuery([dataFile('d.csv')], brokenDir);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('duckdb not installed');
  });

  itPython('exits 1 with a diagnostic and closes the connection when query execution fails', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT fail'], fakeDir, { QUERY_FAIL: 'execute' });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('query failed: execute failed');
    expect(result.closed).toBe(1);
  });

  itPython('exits 1 with a diagnostic and closes the connection when fetching rows fails', () => {
    const result = runQuery([dataFile('d.csv')], fakeDir, { QUERY_FAIL: 'fetch' });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('query failed: fetch failed');
    expect(result.closed).toBe(1);
  });

  itPython('caps printed rows at --limit and says so before the summary', () => {
    const result = runQuery([dataFile('d.csv'), '--limit', '1']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('output capped at --limit 1');
    expect(lastLine(result.stdout)).toMatch(/^rows=1 elapsed_ms=\d+$/);
  });

  itPython('rejects --limit below 1 and --describe combined with SQL', () => {
    const file = dataFile('d.csv');
    expect(runQuery([file, '--limit', '0']).status).toBe(2);
    expect(runQuery([file, 'SELECT 1', '--describe']).status).toBe(2);
  });
});

describe('data-analysis quick_query.py with the real duckdb', () => {
  const itDuckdb = it.skipIf(!hasDuckdb);

  itDuckdb('groups a CSV and prints the table and the rows= line', () => {
    const file = join(dataDir, 'sales.csv');
    writeFileSync(file, 'region,amount\neast,10\nwest,5\neast,7\n');
    const result = spawnSync(
      'python3',
      [SCRIPT, file, 'SELECT region, sum(amount) AS total FROM t GROUP BY region ORDER BY region'],
      { encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^region \| total\s*$/m);
    expect(result.stdout).toMatch(/^east\s+\| 17\s*$/m);
    expect(result.stdout).toMatch(/^west\s+\| 5\s*$/m);
    expect(lastLine(result.stdout)).toMatch(/^rows=2 elapsed_ms=\d+$/);
  });

  itDuckdb('prints rows=0 without an output-cap warning for an empty result', () => {
    const file = join(dataDir, 'empty-result.csv');
    writeFileSync(file, 'x\n1\n');
    const result = spawnSync('python3', [SCRIPT, file, 'SELECT * FROM t WHERE false'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('output capped at --limit');
    expect(lastLine(result.stdout)).toMatch(/^rows=0 elapsed_ms=\d+$/);
  });

  itDuckdb('describes a CSV with --describe and reads NDJSON through the real reader', () => {
    const csv = join(dataDir, 'types.csv');
    writeFileSync(csv, 'region,amount\neast,10\n');
    const described = spawnSync('python3', [SCRIPT, csv, '--describe'], { encoding: 'utf8' });
    expect(described.status, described.stderr).toBe(0);
    expect(described.stdout).toMatch(/^amount\s+\| BIGINT\s+\|/m);

    const ndjson = join(dataDir, 'events.ndjson');
    writeFileSync(ndjson, '{"n":1}\n{"n":2}\n');
    const result = spawnSync('python3', [SCRIPT, ndjson, 'SELECT sum(n) AS total FROM t'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^3\s*$/m);
    expect(lastLine(result.stdout)).toMatch(/^rows=1 elapsed_ms=\d+$/);
  });
});

describe('data-analysis skill text', () => {
  it('routes work through Bash and the quick_query script, and names Parquet', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    for (const term of ['python_repl', 'Bash', 'quick_query.py', 'Parquet']) {
      expect(skill).toContain(term);
    }
  });

  it('runs the script through the skill-directory fallback lookup', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(skill).toContain('"${CLAUDE_SKILL_DIR}"');
    expect(skill).toContain('python3 "$H/scripts/quick_query.py"');
    expect(skill).not.toContain('{skill_dir}');
  });

  it('keeps the Polars reference on the 1.x group_by API', () => {
    const polars = readFileSync(join(SKILL_DIR, 'references', 'polars.md'), 'utf8');
    expect(polars).not.toContain('groupby(');
    expect(polars).toContain('group_by(');
  });
});
