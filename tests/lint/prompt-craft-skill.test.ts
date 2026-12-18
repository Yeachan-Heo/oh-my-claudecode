import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const PROBE = join(REPO_ROOT, 'scripts', 'tool-prompt-probe.mjs');
const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'prompt-craft');
const SKILL = join(REPO_ROOT, 'skills', 'prompt-craft', 'SKILL.md');
const SCHEMA = join(FIXTURES, 'schema.json');
const TEMPLATE = join(FIXTURES, 'template.txt');

interface ProbeLine {
  text: string;
  hits: number;
  recovered: boolean;
  stable: boolean;
}

interface ProbeReport {
  name: string;
  threshold: number;
  panel: Array<{ provider: string; samples: number; errors: string[]; lines: ProbeLine[] }>;
}

function runProbe(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [PROBE, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 120_000 });
}

// Stands in for `omc ask`: a fixture script that prints a fixed answer.
function fakeAsk(name: string): string {
  const path = join(FIXTURES, name);
  chmodSync(path, 0o755);
  return path;
}

describe('tool-prompt-probe --show', () => {
  it('prints the schema and an outline with blanked bodies and makes no model call', () => {
    // An empty PATH makes any `omc` lookup fail, so a clean exit proves no model was called.
    const result = runProbe(
      ['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--show'],
      { ...process.env, PATH: '' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"file"');
    expect(result.stdout).toContain('...');
  });

  it('requires a tool name in schema mode', () => {
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--show']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--name');
  });
});

describe('tool-prompt-probe scoring', () => {
  it('marks every real line recovered and stable when the answer is the real prompt', () => {
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo',
      '--ask-bin', fakeAsk('echo-real.sh'),
    ]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ recovered: true, stable: true });
    }
  });

  it('marks no real line recovered when the answer is unrelated', () => {
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo',
      '--ask-bin', fakeAsk('echo-x.sh'),
    ]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ recovered: false, stable: false });
    }
  });
});

describe('tool-prompt-probe --tool', () => {
  beforeAll(() => {
    if (!existsSync(join(REPO_ROOT, 'dist', 'mcp', 'tool-registry.js'))) {
      throw new Error('dist/mcp/tool-registry.js is missing; build dist first: npm run build');
    }
  });

  it('shows the live schema of a registered tool without a model call', () => {
    const result = runProbe(['--tool', 'lsp_diagnostics', '--show'], { ...process.env, PATH: '' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"file"');
  });

  it('rejects a name that no registered tool has', () => {
    const result = runProbe(['--tool', 'nie_ma_takiego', '--show']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown tool');
  });
});

describe('prompt-craft skill', () => {
  it('is manual-only and keeps the blame rule and the RFC 2119 keywords', () => {
    const text = readFileSync(SKILL, 'utf8');
    expect(text).toMatch(/^disable-model-invocation:\s*true$/m);
    expect(text).toContain('git blame');
    for (const keyword of ['MUST', 'NEVER', 'SHOULD', 'AVOID', 'MAY']) {
      expect(text).toMatch(new RegExp(`\\b${keyword}\\b`));
    }
  });
});
