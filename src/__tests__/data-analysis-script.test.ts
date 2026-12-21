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

    def __init__(self, rows, description=None):
        self._rows = rows
        if description is not None:
            self.description = description

    def fetchmany(self, size):
        return self._rows[:size]


class _Connection:
    def execute(self, sql):
        with open(os.environ["QUERY_LOG"], "a", encoding="utf-8") as fh:
            fh.write(sql + "\\n")
        if "FAIL_QUERY" in sql:
            raise RuntimeError("boom")
        if "NULL_QUERY" in sql:
            description = (("a", None, None, None, None, None, None), ("b", None, None, None, None, None, None))
            return _Cursor([(None, "x"), ("y", None)], description)
        if "EMPTY_QUERY" in sql:
            return _Cursor([])
        return _Cursor([(1,), (2,)])

    def close(self):
        close_log = os.environ.get("CLOSE_LOG")
        if close_log:
            with open(close_log, "a", encoding="utf-8") as fh:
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

function runQuery(args: string[], pythonPath = fakeDir) {
  logCount += 1;
  const log = join(root, `log-${logCount}.txt`);
  const closeLog = join(root, `close-${logCount}.txt`);
  const result = spawnSync('python3', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: pythonPath, QUERY_LOG: log, CLOSE_LOG: closeLog },
  });
  const queries = existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n')
    : [];
  const closed = existsSync(closeLog) ? readFileSync(closeLog, 'utf8').trim() : '';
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

  itPython('renders NULL result cells as empty instead of the word None', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT NULL_QUERY FROM t']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('None');
    expect(result.stdout).toMatch(/^\s+\| x\s*$/m);
    expect(result.stdout).toMatch(/^y \|\s*$/m);
    expect(lastLine(result.stdout)).toMatch(/^rows=2 elapsed_ms=\d+$/);
  });

  itPython('renders an empty result set with a header and rows=0 summary', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT EMPTY_QUERY FROM t']);
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines.slice(0, 2)).toEqual(['n', '-']);
    expect(lines).toHaveLength(3);
    expect(lastLine(result.stdout)).toMatch(/^rows=0 elapsed_ms=\d+$/);
    expect(result.closed).toBe('closed');
  });

  itPython('exits 1 with a diagnostic and closes the connection when the query fails', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT FAIL_QUERY FROM t']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('query failed: boom');
    expect(result.stdout).not.toContain('rows=');
    expect(result.stdout.trim()).toBe('');
    expect(result.closed).toBe('closed');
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

  it('converts to Parquet in a scratch path and reports it', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(skill).not.toContain("TO 'data.parquet'");
    expect(skill).toContain("TO '/tmp/omc-data-analysis/data.parquet'");
    expect(skill).toMatch(/report its scratch path/i);
  });

  it('runs the script through the skill-directory lookup with plugin-root fallbacks', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(skill).toContain('"${CLAUDE_PLUGIN_ROOT:-}/skills/data-analysis"');
    expect(skill).toContain('"${OMC_PLUGIN_ROOT:-}/skills/data-analysis"');
    expect(skill).toContain('python3 "$H/scripts/quick_query.py"');
    expect(skill).not.toContain('{skill_dir}');

    // A compacted marketplace install leaves ${CLAUDE_SKILL_DIR} unsubstituted; the documented lookup must still find
    // the script through CLAUDE_PLUGIN_ROOT, and the script found there must run.
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PLUGIN_ROOT: resolve(SKILL_DIR, '..', '..'), OMC_PLUGIN_ROOT: '' };
    delete env.CLAUDE_SKILL_DIR;
    const lookup =
      'for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/data-analysis" "${OMC_PLUGIN_ROOT:-}/skills/data-analysis"; do [ -f "$H/scripts/quick_query.py" ] && break; H=; done; [ -n "$H" ] || exit 1; printf %s "$H"';
    const found = spawnSync('bash', ['-c', lookup], { encoding: 'utf8', env });
    expect(found.status, found.stderr).toBe(0);
    expect(found.stdout).toBe(SKILL_DIR);

    logCount += 1;
    const log = join(root, `log-${logCount}.txt`);
    const result = spawnSync('python3', [join(found.stdout, 'scripts', 'quick_query.py'), dataFile('d.csv'), 'SELECT count(*) FROM t'], {
      encoding: 'utf8',
      env: { ...env, PYTHONPATH: fakeDir, QUERY_LOG: log },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(lastLine(result.stdout)).toMatch(/^rows=2 elapsed_ms=\d+$/);
  });

  it.skipIf(!hasPython3 || process.platform === 'win32')('executes the documented lookup and query with CLAUDE_SKILL_DIR unset', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const lookup = skill.match(/^for H in .*data-analysis.*$/m)?.[0];
    expect(lookup).toBeDefined();
    const file = join(dataDir, 'skill.csv');
    writeFileSync(file, 'a\n1\n2\n');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: fakeDir,
      QUERY_LOG: join(root, 'skill-query.log'),
      CLAUDE_PLUGIN_ROOT: resolve(SKILL_DIR, '..', '..'),
    };
    delete env.CLAUDE_SKILL_DIR;
    delete env.OMC_PLUGIN_ROOT;
    const result = spawnSync('bash', ['-e', '-c', `${lookup}\npython3 "$H/scripts/quick_query.py" "${file}" "SELECT count(*) FROM t"`], {
      encoding: 'utf8',
      env,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(lastLine(result.stdout)).toMatch(/^rows=2 elapsed_ms=\d+$/);
  });

  it('keeps the Polars reference on the 1.x group_by API', () => {
    const polars = readFileSync(join(SKILL_DIR, 'references', 'polars.md'), 'utf8');
    expect(polars).not.toContain('groupby(');
    expect(polars).toContain('group_by(');
  });
});
