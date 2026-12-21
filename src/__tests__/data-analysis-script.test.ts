import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactPluginSkillPayload } from '../installer/index.js';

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
        return self._rows[:size]


class _Connection:
    def execute(self, sql):
        with open(os.environ["QUERY_LOG"], "a", encoding="utf-8") as fh:
            fh.write(sql + "\\n")
        return _Cursor([(1,), (2,)])

    def close(self):
        pass


def connect(*args, **kwargs):
    return _Connection()
`;

const BROKEN_DUCKDB = 'raise ImportError("no module named duckdb")\n';

const QUERY_FAIL_DUCKDB = `import os


class _Connection:
    def execute(self, sql):
        with open(os.environ["QUERY_LOG"], "a", encoding="utf-8") as fh:
            fh.write(sql + "\\n")
        if sql.startswith("SELECT"):
            raise RuntimeError("syntax error near broken")
        return self

    def close(self):
        with open(os.environ["QUERY_LOG"], "a", encoding="utf-8") as fh:
            fh.write("close\\n")


def connect(*args, **kwargs):
    return _Connection()
`;

const hasPython3 = spawnSync('python3', ['--version']).status === 0;
const hasDuckdb = hasPython3 && spawnSync('python3', ['-c', 'import duckdb']).status === 0;
const itPython = it.skipIf(!hasPython3);

let root = '';
let fakeDir = '';
let brokenDir = '';
let queryFailDir = '';
let dataDir = '';
let logCount = 0;

beforeAll(() => {
  if (!hasPython3) return;
  root = mkdtempSync(join(tmpdir(), 'omc-data-analysis-'));
  fakeDir = join(root, 'fake');
  brokenDir = join(root, 'broken');
  queryFailDir = join(root, 'query-fail');
  dataDir = join(root, 'data');
  mkdirSync(fakeDir);
  mkdirSync(brokenDir);
  mkdirSync(queryFailDir);
  mkdirSync(dataDir);
  writeFileSync(join(fakeDir, 'duckdb.py'), FAKE_DUCKDB);
  writeFileSync(join(brokenDir, 'duckdb.py'), BROKEN_DUCKDB);
  writeFileSync(join(queryFailDir, 'duckdb.py'), QUERY_FAIL_DUCKDB);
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
  const result = spawnSync('python3', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: pythonPath, QUERY_LOG: log },
  });
  const queries = existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n')
    : [];
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, queries };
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

  itPython('exits 1 on query failure, reports the diagnostic, closes the connection, and omits a rows= summary', () => {
    const result = runQuery([dataFile('d.csv'), 'SELECT broken'], queryFailDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('query failed: syntax error near broken');
    expect(result.stdout).not.toContain('rows=');
    expect(result.queries.some((query) => query === 'SELECT broken')).toBe(true);
    expect(result.queries).toContain('close');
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

  itDuckdb('converts a CSV to Parquet in a scratch path without writing into the working directory', () => {
    const work = join(root, 'workflow');
    const scratch = join(root, 'workflow-scratch');
    mkdirSync(work, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(work, 'data.csv'), 'region,amount\neast,10\nwest,5\n');
    const parquet = join(scratch, 'data.parquet');
    const convert = spawnSync(
      'python3',
      ['-c', `import duckdb; duckdb.sql("COPY (SELECT * FROM read_csv_auto('data.csv')) TO '${parquet}' (FORMAT parquet)")`],
      { cwd: work, encoding: 'utf8' },
    );
    expect(convert.status, convert.stderr).toBe(0);
    expect(existsSync(parquet)).toBe(true);
    expect(existsSync(join(work, 'data.parquet'))).toBe(false);
    const result = spawnSync('python3', [SCRIPT, parquet, 'SELECT sum(amount) AS total FROM t'], { cwd: work, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^15\s*$/m);
  });
});

describe('data-analysis skill text', () => {
  it('routes work through Bash and the quick_query script, and names Parquet', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    for (const term of ['python_repl', 'Bash', 'quick_query.py', 'Parquet']) {
      expect(skill).toContain(term);
    }
  });

  it('resolves the script through the skill directory or the compacted plugin-root fallback', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(skill).toContain('"${CLAUDE_SKILL_DIR}"');
    expect(skill).toContain('"${CLAUDE_PLUGIN_ROOT:-}/skill-bodies/data-analysis"');
    expect(skill).toContain('"${OMC_PLUGIN_ROOT:-}/skill-bodies/data-analysis"');
    expect(skill).toContain('python3 "$H/scripts/quick_query.py"');
    expect(skill).not.toContain('{skill_dir}');
  });

  itPython('resolves quick_query.py through the compacted plugin body when CLAUDE_SKILL_DIR is unset', () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'omc-data-analysis-plugin-'));
    try {
      mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
      cpSync(SKILL_DIR, join(pluginRoot, 'skills', 'data-analysis'), { recursive: true });
      expect(compactPluginSkillPayload(pluginRoot).errors).toEqual([]);
      const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
      const lookup = skill.match(/for H in .*?; done; \[ -n "\$H" \] \|\| exit 1/)?.[0];
      expect(lookup).toBeDefined();
      const file = dataFile('plugin.csv');
      logCount += 1;
      const log = join(root, `log-${logCount}.txt`);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        PYTHONPATH: fakeDir,
        QUERY_LOG: log,
      };
      delete env.CLAUDE_SKILL_DIR;
      delete env.OMC_PLUGIN_ROOT;
      const result = spawnSync('bash', ['-c', `${lookup}\npython3 "$H/scripts/quick_query.py" "${file}" --describe`], {
        cwd: dataDir,
        encoding: 'utf8',
        env,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(log, 'utf8')).toContain('DESCRIBE t');
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('sends converted Parquet files to a scratch path, not the checkout', () => {
    const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(skill).toContain('mktemp -d');
    expect(skill).toContain('${scratch}/data.parquet');
    expect(skill).not.toMatch(/TO ['"]data\.parquet['"]/);
  });

  it('keeps the Polars reference on the 1.x group_by API', () => {
    const polars = readFileSync(join(SKILL_DIR, 'references', 'polars.md'), 'utf8');
    expect(polars).not.toContain('groupby(');
    expect(polars).toContain('group_by(');
  });
});
