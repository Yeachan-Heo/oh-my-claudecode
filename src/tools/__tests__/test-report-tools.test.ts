/**
 * test_report_import and test_report_query: a Vitest JSON report becomes an immutable snapshot in test-reports under the OMC state root,
 * and the query tool reads it in bounded pages. The reports come from a real Vitest run in a temporary project (the
 * JSON reporter of the repository's Vitest), plus synthetic reports in the same shape for the limits.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { testReportTools } from '../test-report-tools.js';
import { buildOptInTools } from '../opt-in-tools.js';

const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const VITEST_BIN = join(PROJECT_ROOT, 'node_modules/vitest/vitest.mjs');
const REPORT_ID = /^r1_[0-9a-f]{64}$/;

// Symlink tests need admin rights or Developer Mode on Windows. Same probe as worktree-paths.test.ts.
let canSymlink = false;
try {
  const probe = join(tmpdir(), `omc-symlink-probe-${process.pid}`);
  const probeTarget = join(tmpdir(), `omc-symlink-target-${process.pid}`);
  mkdirSync(probeTarget, { recursive: true });
  symlinkSync(probeTarget, probe, 'dir');
  rmSync(probe);
  rmSync(probeTarget, { recursive: true, force: true });
  canSymlink = true;
} catch {
  canSymlink = false;
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

let base: string;
let outside: string;
let cacheDir: string;

function tool(name: string) {
  const found = testReportTools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return tool(name).handler(args) as Promise<ToolResult>;
}

/** The JSON that follows the one-line description of a successful result. */
function payloadOf(result: ToolResult): Record<string, any> {
  const text = result.content[0].text;
  return JSON.parse(text.slice(text.indexOf('\n') + 1));
}

function errorCode(result: ToolResult): string {
  expect(result.isError).toBe(true);
  return result.content[0].text.split(':')[0];
}

function importPath(relativePath: string) {
  return call('test_report_import', { relativePath });
}

function query(reportId: string, query: Record<string, unknown>) {
  return call('test_report_query', { reportId, query });
}

/** A report in the shape of the Vitest 4 JSON reporter (JsonReporter.onTestRunEnd). */
function vitestReport(
  files: Array<{
    name: string;
    message?: string;
    tests: Array<{ title: string; status: 'passed' | 'failed'; messages?: string[] }>;
  }>,
): Record<string, unknown> {
  const testResults = files.map((file) => {
    const assertionResults = file.tests.map((test) => ({
      ancestorTitles: [] as string[],
      fullName: test.title,
      status: test.status,
      title: test.title,
      duration: 1,
      failureMessages: test.messages ?? [],
      location: null,
      meta: {},
      tags: [] as string[],
    }));
    const failed = assertionResults.some((test) => test.status === 'failed') || (file.message ?? '') !== '';
    return {
      assertionResults,
      startTime: 1000,
      endTime: 1010,
      status: failed ? 'failed' : 'passed',
      message: file.message ?? '',
      name: file.name,
    };
  });
  const tests = testResults.flatMap((file) => file.assertionResults);
  const failedTests = tests.filter((test) => test.status === 'failed').length;
  const failedFiles = testResults.filter((file) => file.status === 'failed').length;
  return {
    numTotalTestSuites: testResults.length,
    numPassedTestSuites: testResults.length - failedFiles,
    numFailedTestSuites: failedFiles,
    numPendingTestSuites: 0,
    numTotalTests: tests.length,
    numPassedTests: tests.length - failedTests,
    numFailedTests: failedTests,
    numPendingTests: 0,
    numTodoTests: 0,
    snapshot: { added: 0 },
    startTime: 1000,
    success: failedTests === 0 && failedFiles === 0,
    testResults,
  };
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function snapshotFiles(): string[] {
  try {
    return readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

beforeAll(() => {
  // Under homedir(), not tmpdir(): OMC never anchors state under tmpdir (isSensitiveStateLocation in worktree-paths.ts).
  base = realpathSync(mkdtempSync(join(homedir(), 'omc-test-report-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-test-report-outside-')));
  sandbox.root = join(base, 'project');
  cacheDir = join(sandbox.root, '.omc', 'test-reports');
  mkdirSync(join(sandbox.root, 'reports'), { recursive: true });
  // The marker anchors the OMC state root at the sandbox, so snapshots stay under its .omc/ directory.
  writeFileSync(join(sandbox.root, '.omc-workspace'), '{}');

  // A real Vitest run with three files: one passing, one with two failing assertions, one that fails to load.
  const fixture = join(base, 'fixture');
  mkdirSync(fixture);
  writeFileSync(join(fixture, 'ok.test.ts'), "describe('ok', () => { it('passes', () => { expect(1).toBe(1); }); });\n");
  writeFileSync(
    join(fixture, 'assert.test.ts'),
    "describe('assert', () => {\n" +
      "  it('timeout waits', () => { expect(1).toBe(2); });\n" +
      "  it('compares text', () => { expect('a').toBe('b'); });\n" +
      '});\n',
  );
  writeFileSync(join(fixture, 'broken.test.ts'), "import './missing-module-for-report.js';\nit('never runs', () => {});\n");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('VITEST')) delete env[key];
  const run = spawnSync(
    process.execPath,
    [
      VITEST_BIN,
      'run',
      '--root',
      fixture,
      '--globals',
      '--reporter=json',
      `--outputFile.json=${join(sandbox.root, 'reports', 'vitest.json')}`,
    ],
    { env, encoding: 'utf8', timeout: 120_000 },
  );
  if (run.error) throw run.error;
}, 180_000);

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('test_report_import with a report from Vitest', () => {
  it('summarises two failed assertions and one file error', async () => {
    const result = await importPath('reports/vitest.json');
    expect(result.isError).toBeFalsy();
    const payload = payloadOf(result);
    expect(payload.reportId).toMatch(REPORT_ID);
    expect(payload.summary.computed.fileEntries).toBe(3);
    expect(payload.summary.computed.statuses.passed).toBe(1);
    expect(payload.summary.computed.statuses.failed).toBe(2);
    expect(payload.summary.computed.fileErrors).toBe(1);
    expect(payload.summary.reported.success).toBe(false);
    expect(snapshotFiles()).toContain(`${payload.reportId}.json`);
  });

  it('returns the failures in the first page of the import', async () => {
    const payload = payloadOf(await importPath('reports/vitest.json'));
    expect(payload.firstFailures).toHaveLength(3);
    expect(payload.firstFailures.map((item: { kind: string }) => item.kind).sort()).toEqual([
      'assertion',
      'assertion',
      'file-error',
    ]);
  });

  it('gives the same reportId when the same bytes are imported again', async () => {
    const first = payloadOf(await importPath('reports/vitest.json')).reportId;
    const second = payloadOf(await importPath('reports/vitest.json')).reportId;
    expect(second).toBe(first);
  });

  it('keeps the snapshot when the source file changes afterwards', async () => {
    copyFileSync(join(sandbox.root, 'reports', 'vitest.json'), join(sandbox.root, 'reports', 'mutable.json'));
    const reportId = payloadOf(await importPath('reports/mutable.json')).reportId;
    writeJson(join(sandbox.root, 'reports', 'mutable.json'), vitestReport([]));
    const summary = payloadOf(await query(reportId, { kind: 'summary' }));
    expect(summary.summary.computed.failures).toBe(3);
    const reimported = payloadOf(await importPath('reports/mutable.json'));
    expect(reimported.reportId).not.toBe(reportId);
    expect(reimported.summary.computed.fileEntries).toBe(0);
  });
});

describe('test_report_query', () => {
  let reportId: string;

  beforeAll(async () => {
    reportId = payloadOf(await importPath('reports/vitest.json')).reportId;
  });

  it('filters the list by text', async () => {
    const payload = payloadOf(await query(reportId, { kind: 'list', collection: 'failures', text: 'timeout' }));
    expect(payload.matchedCount).toBe(1);
    expect(payload.items[0].title.text).toContain('timeout waits');
  });

  it('lists the file errors in their own collection', async () => {
    const payload = payloadOf(await query(reportId, { kind: 'list', collection: 'file-errors' }));
    expect(payload.matchedCount).toBe(1);
    expect(payload.items[0].kind).toBe('file-error');
  });

  it('clamps a list limit above 50 instead of refusing it', async () => {
    const tests = Array.from({ length: 60 }, (_, index) => ({
      title: `case ${index}`,
      status: 'failed' as const,
      messages: ['expected 1 to be 2'],
    }));
    writeJson(join(sandbox.root, 'reports', 'many.json'), vitestReport([{ name: 'many.test.ts', tests }]));
    const manyId = payloadOf(await importPath('reports/many.json')).reportId;
    const payload = payloadOf(await query(manyId, { kind: 'list', collection: 'failures', limit: 100 }));
    expect(payload.matchedCount).toBe(60);
    expect(payload.returnedCount).toBeLessThanOrEqual(50);
    expect(payload.nextOffset).toBe(payload.returnedCount);
  });

  it('pages a 20000-character message in fragments of at most 8000 bytes', async () => {
    writeJson(
      join(sandbox.root, 'reports', 'big.json'),
      vitestReport([{ name: 'big.test.ts', tests: [{ title: 'huge', status: 'failed', messages: ['a'.repeat(20_000)] }] }]),
    );
    const bigId = payloadOf(await importPath('reports/big.json')).reportId;
    const pages: string[] = [];
    let offset = 0;
    let pageCount = 0;
    for (;;) {
      const result = await query(bigId, { kind: 'detail', itemId: 'f0:a0', field: 'diagnostics', offset });
      expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(8000);
      const payload = payloadOf(result);
      pages.push(payload.text);
      pageCount++;
      if (payload.nextOffset === null) break;
      offset = payload.nextOffset;
    }
    expect(pageCount).toBe(3);
    expect(pages.join('')).toBe('a'.repeat(20_000));
  });

  it('pages 20000 three-byte characters in fragments that fit and join to the whole', async () => {
    writeJson(
      join(sandbox.root, 'reports', 'wide.json'),
      vitestReport([{ name: 'wide.test.ts', tests: [{ title: 'wide', status: 'failed', messages: ['あ'.repeat(20_000)] }] }]),
    );
    const wideId = payloadOf(await importPath('reports/wide.json')).reportId;
    const pages: string[] = [];
    let offset = 0;
    for (;;) {
      const result = await query(wideId, { kind: 'detail', itemId: 'f0:a0', field: 'diagnostics', offset });
      expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(8000);
      const payload = payloadOf(result);
      pages.push(payload.text);
      if (payload.nextOffset === null) break;
      offset = payload.nextOffset;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join('')).toBe('あ'.repeat(20_000));
  });

  it('removes terminal escape sequences from the text it returns', async () => {
    writeJson(
      join(sandbox.root, 'reports', 'ansi.json'),
      vitestReport([
        { name: 'ansi.test.ts', tests: [{ title: 'colored', status: 'failed', messages: ['\u001b[31mred\u001b[0m expected'] }] },
      ]),
    );
    const ansiId = payloadOf(await importPath('reports/ansi.json')).reportId;
    const result = await query(ansiId, { kind: 'detail', itemId: 'f0:a0', field: 'diagnostics', offset: 0 });
    expect(result.content[0].text).not.toContain('\u001b');
    expect(payloadOf(result).text).toBe('red expected');
  });

  it('refuses an invalid query with INVALID_QUERY', async () => {
    expect(errorCode(await query(reportId, { kind: 'list' }))).toBe('INVALID_QUERY');
  });

  it('answers REPORT_UNAVAILABLE for a reportId without a snapshot', async () => {
    expect(errorCode(await query(`r1_${'a'.repeat(64)}`, { kind: 'summary' }))).toBe('REPORT_UNAVAILABLE');
  });

  it('answers REPORT_UNAVAILABLE and keeps the file when the snapshot is changed', async () => {
    writeJson(join(sandbox.root, 'reports', 'corrupt.json'), vitestReport([]));
    const corruptId = payloadOf(await importPath('reports/corrupt.json')).reportId;
    const snapshotPath = join(cacheDir, `${corruptId}.json`);
    const original = readFileSync(snapshotPath, 'utf8');
    // Only a count changes: the schema still accepts the file, so the checksum is what refuses it.
    const changed = original.replace('"numTotalTests":0', '"numTotalTests":7');
    expect(changed).not.toBe(original);
    writeFileSync(snapshotPath, changed);
    expect(errorCode(await query(corruptId, { kind: 'summary' }))).toBe('REPORT_UNAVAILABLE');
    const refused = await importPath('reports/corrupt.json');
    expect(errorCode(refused)).toBe('REPORT_UNAVAILABLE');
    expect(refused.content[0].text).toContain(`${corruptId}.json`);
    expect(refused.content[0].text).toContain('Delete');
    expect(readFileSync(snapshotPath, 'utf8')).toBe(changed);
  });
});

describe('test_report_import refusals', () => {
  it('refuses a path that leaves the workspace with PATH_OUTSIDE_WORKSPACE', async () => {
    expect(errorCode(await importPath('../x.json'))).toBe('PATH_OUTSIDE_WORKSPACE');
  });

  it.skipIf(process.platform === 'win32' && !canSymlink)('refuses a symlink that points outside the workspace', async () => {
    writeJson(join(outside, 'outside.json'), vitestReport([]));
    symlinkSync(join(outside, 'outside.json'), join(sandbox.root, 'linked.json'));
    expect(errorCode(await importPath('linked.json'))).toBe('PATH_OUTSIDE_WORKSPACE');
  });

  it('refuses a directory with INVALID_REPORT and stores no snapshot', async () => {
    mkdirSync(join(sandbox.root, 'reports', 'dir.json'));
    const before = snapshotFiles();
    expect(errorCode(await importPath('reports/dir.json'))).toBe('INVALID_REPORT');
    expect(snapshotFiles()).toEqual(before);
  });

  it('refuses 20001 assertions with REPORT_TOO_LARGE and stores no snapshot', async () => {
    const tests = Array.from({ length: 20_001 }, (_, index) => ({ title: `case ${index}`, status: 'passed' as const }));
    writeJson(join(sandbox.root, 'reports', 'assertions.json'), vitestReport([{ name: 'many.test.ts', tests }]));
    const before = snapshotFiles();
    expect(errorCode(await importPath('reports/assertions.json'))).toBe('REPORT_TOO_LARGE');
    expect(snapshotFiles()).toEqual(before);
  });

  it('refuses a snapshot over 20 MiB from a report under 10 MiB with REPORT_TOO_LARGE', async () => {
    // The file name is repeated in every assertion item of the snapshot, but appears once in the source report.
    const tests = Array.from({ length: 19_000 }, (_, index) => ({ title: `case ${index}`, status: 'failed' as const }));
    const report = vitestReport([{ name: `${'d'.repeat(1000)}.test.ts`, tests }]);
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(10 * 1024 * 1024);
    writeJson(join(sandbox.root, 'reports', 'heavy.json'), report);
    const before = snapshotFiles();
    expect(errorCode(await importPath('reports/heavy.json'))).toBe('REPORT_TOO_LARGE');
    expect(snapshotFiles()).toEqual(before);
  }, 60_000);

  it.skipIf(process.platform === 'win32' && !canSymlink)('refuses a cache directory that links outside the project with PATH_OUTSIDE_WORKSPACE and writes nothing', async () => {
    const previous = sandbox.root;
    sandbox.root = join(base, 'linked-project');
    try {
      mkdirSync(join(sandbox.root, '.omc'), { recursive: true });
      writeFileSync(join(sandbox.root, '.omc-workspace'), '{}');
      writeJson(join(sandbox.root, 'reports', 'vitest.json'), vitestReport([{ name: 'a.test.ts', tests: [{ title: 'ok', status: 'passed' }] }]));
      const linked = join(outside, 'linked-cache');
      mkdirSync(linked);
      symlinkSync(linked, join(sandbox.root, '.omc', 'test-reports'));
      expect(errorCode(await importPath('reports/vitest.json'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(readdirSync(linked)).toEqual([]);
    } finally {
      sandbox.root = previous;
    }
  });

  it('keeps snapshots out of the project when OMC_STATE_DIR is set', async () => {
    const previous = sandbox.root;
    sandbox.root = join(base, 'central-project');
    vi.stubEnv('OMC_STATE_DIR', join(base, 'central-state'));
    try {
      mkdirSync(sandbox.root, { recursive: true });
      writeFileSync(join(sandbox.root, '.omc-workspace'), '{}');
      writeJson(join(sandbox.root, 'reports', 'vitest.json'), vitestReport([{ name: 'a.test.ts', tests: [{ title: 'ok', status: 'passed' }] }]));
      const imported = await importPath('reports/vitest.json');
      expect(imported.isError).toBeFalsy();
      expect(readdirSync(sandbox.root)).not.toContain('.omc');
      expect(
        (await query(payloadOf(imported).reportId, { kind: 'summary' })).isError,
      ).toBeFalsy();
    } finally {
      vi.unstubAllEnvs();
      sandbox.root = previous;
    }
  });

  it('refuses a file over 10 MiB with REPORT_TOO_LARGE and stores no partial snapshot', async () => {
    writeFileSync(join(sandbox.root, 'reports', 'large.json'), `{"a":"${'x'.repeat(11 * 1024 * 1024)}"}`);
    const before = snapshotFiles();
    expect(errorCode(await importPath('reports/large.json'))).toBe('REPORT_TOO_LARGE');
    expect(snapshotFiles()).toEqual(before);
  });
});

describe('OMC_ENABLE_TOOLS=testreport', () => {
  it('registers no test report tool by default', () => {
    expect(buildOptInTools({})).toEqual([]);
  });

  it('registers both tools when the group is named', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'testreport' }).map((entry) => entry.name)).toEqual([
      'test_report_import',
      'test_report_query',
    ]);
  });

  it('hides both tools when OMC_DISABLE_TOOLS names the group', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'testreport', OMC_DISABLE_TOOLS: 'testreport' })).toEqual([]);
  });
});
