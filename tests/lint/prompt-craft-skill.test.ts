import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function runProbe(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [PROBE, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 120_000 });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Stands in for `omc ask` the way the real one answers (scripts/run-provider-advisor.js): it writes an
// advisor artifact whose "## Raw output" block holds the answer, then prints only the artifact's path.
function fakeOmcAsk(answer: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-craft-ask-'));
  tmpDirs.push(dir);
  const answerPath = join(dir, 'answer.txt');
  const artifactPath = join(dir, 'artifact.md');
  const bin = join(dir, 'omc');
  writeFileSync(answerPath, answer);
  writeFileSync(bin, [
    '#!/bin/sh',
    `artifact=${shellQuote(artifactPath)}`,
    '{',
    "  printf '%s\\n' '# claude advisor artifact' '' '## Final prompt' '' 'prompt' '' '## Raw output' '' '```text'",
    `  cat ${shellQuote(answerPath)}`,
    "  printf '%s\\n' '```' '' '## Concise summary' '' 'summary' ''",
    '} > "$artifact"',
    'printf \'%s\\n\' "$artifact"',
    '',
  ].join('\n'));
  chmodSync(bin, 0o755);
  return bin;
}

// Answers by call number: the first call writes `first`, every later call writes `rest`. The counter file keeps the
// count across the separate `omc` processes that the probe starts.
function fakeOmcByCall(first: string, rest: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-craft-calls-'));
  tmpDirs.push(dir);
  const firstPath = join(dir, 'first.txt');
  const restPath = join(dir, 'rest.txt');
  const counter = join(dir, 'count');
  const bin = join(dir, 'omc');
  writeFileSync(firstPath, first);
  writeFileSync(restPath, rest);
  writeFileSync(bin, [
    '#!/bin/sh',
    `n=$(cat ${shellQuote(counter)} 2>/dev/null || echo 0)`,
    'n=$((n + 1))',
    `echo "$n" > ${shellQuote(counter)}`,
    `if [ "$n" -eq 1 ]; then answer=${shellQuote(firstPath)}; else answer=${shellQuote(restPath)}; fi`,
    `artifact=${shellQuote(join(dir, 'artifact'))}."$n".md`,
    '{',
    "  printf '%s\\n' '# claude advisor artifact' '' '## Final prompt' '' 'prompt' '' '## Raw output' '' '```text'",
    '  cat "$answer"',
    "  printf '%s\\n' '```' '' '## Concise summary' '' 'summary' ''",
    '} > "$artifact"',
    "printf '%s\\n' \"$artifact\"",
    '',
  ].join('\n'));
  chmodSync(bin, 0o755);
  return bin;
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
  afterAll(() => {
    // Tracked fixtures must keep their modes: the release job asserts a clean tree after the suite.
    const status = spawnSync('git', ['status', '--porcelain', '--', 'tests/fixtures/prompt-craft'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(status.stdout).toBe('');
  });

  it('marks every real line recovered and stable when the answer is the real prompt', () => {
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo',
      '--ask-bin', fakeOmcAsk(readFileSync(TEMPLATE, 'utf8')),
    ]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ recovered: true, stable: true });
    }
  });

  it('marks a real line recovered but not stable when one of three samples writes it', () => {
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo',
      '--ask-bin', fakeOmcByCall(readFileSync(TEMPLATE, 'utf8'), 'x\n'),
    ]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.threshold).toBe(2);
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ hits: 1, recovered: true, stable: false });
    }
  });

  it('reports a sample whose artifact has no Raw output block as an error and exits 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prompt-craft-noraw-'));
    tmpDirs.push(dir);
    const artifact = join(dir, 'artifact.md');
    const bin = join(dir, 'omc');
    writeFileSync(artifact, '# claude advisor artifact\n');
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' ${shellQuote(artifact)}\n`);
    chmodSync(bin, 0o755);
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--ask-bin', bin]);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as { panel: Array<{ errors: string[] }> };
    expect(report.panel[0]?.errors.join('\n')).toContain('no Raw output block');
  });

  it('rejects --samples 0 before it calls any model', () => {
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--samples', '0', '--ask-bin', '/nonexistent/omc',
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--samples');
  });

  it('marks no real line recovered when the answer is unrelated', () => {
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo',
      '--ask-bin', fakeOmcAsk('x\n'),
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

describe('tool-prompt-probe sandbox', () => {
  it('runs each sample in a fresh git repository that it removes afterwards', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prompt-craft-cwd-'));
    tmpDirs.push(dir);
    const record = join(dir, 'cwd.txt');
    const answer = join(dir, 'answer.txt');
    const artifact = join(dir, 'artifact.md');
    const bin = join(dir, 'omc');
    writeFileSync(answer, 'x\n');
    // Records the working directory and its entries, then answers as fakeOmcAsk does.
    writeFileSync(bin, [
      '#!/bin/sh',
      `printf '%s\\n' "$PWD" > ${shellQuote(record)}`,
      `printf '%s\\n' "$(ls -A)" >> ${shellQuote(record)}`,
      `{ printf '%s\\n' '# claude advisor artifact' '' '## Raw output' '' '\`\`\`text'; cat ${shellQuote(answer)}; printf '%s\\n' '\`\`\`' '' '## Concise summary' '' 'summary'; } > ${shellQuote(artifact)}`,
      `printf '%s\\n' ${shellQuote(artifact)}`,
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);

    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--ask-bin', bin]);
    expect(result.status, result.stderr).toBe(0);
    const [cwd, entries] = readFileSync(record, 'utf8').trim().split('\n');
    expect(cwd).not.toBe(REPO_ROOT);
    // codex exec refuses to run outside a git repository, so the sample directory holds only .git.
    expect(entries).toBe('.git');
    expect(existsSync(cwd)).toBe(false);
  });

  it('runs each sample in a git repository, because codex exec refuses to run outside one', () => {
    const inner = fakeOmcAsk(readFileSync(TEMPLATE, 'utf8'));
    const dir = mkdtempSync(join(tmpdir(), 'prompt-craft-git-'));
    tmpDirs.push(dir);
    const bin = join(dir, 'omc');
    // Stands in for the trusted-directory check of `codex exec`: a working directory without .git is refused.
    writeFileSync(bin, [
      '#!/bin/sh',
      `[ -d .git ] || { echo 'Not inside a trusted directory and --skip-git-repo-check was not specified.' >&2; exit 1; }`,
      `exec ${shellQuote(inner)} "$@"`,
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);
    const result = runProbe([
      '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--provider', 'codex', '--ask-bin', bin,
    ]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.panel[0]?.errors).toEqual([]);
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

  it('says the probe does not run on Windows, because it calls omc without a shell', () => {
    expect(readFileSync(SKILL, 'utf8')).toContain('does not run on Windows');
  });

  it('resolves the schema-mode probe with the same loop that agent-reproduce uses, and runs in a compacted plugin install', () => {
    const lines = readFileSync(SKILL, 'utf8').split('\n');
    const resolver = lines.find((line) => line.startsWith('for H in '));
    const invoke = lines.find((line) => line.startsWith('node "$H/../../scripts/tool-prompt-probe.mjs" --schema'));
    expect(resolver, 'resolver line in SKILL.md').toBe(
      'for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/prompt-craft" "${OMC_PLUGIN_ROOT:-}/skills/prompt-craft"; do [ -f "$H/../../scripts/tool-prompt-probe.mjs" ] && break; H=; done',
    );
    expect(invoke, 'schema invocation through $H').toBeDefined();

    // A compacted install keeps scripts/ at the plugin root and replaces the skill with a shim; nothing is substituted.
    const compact = mkdtempSync(join(tmpdir(), 'prompt-craft-compact-'));
    tmpDirs.push(compact);
    mkdirSync(join(compact, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(compact, 'skills', 'prompt-craft'), { recursive: true });
    writeFileSync(join(compact, 'skills', 'prompt-craft', 'SKILL.md'), '---\nname: prompt-craft\n---\n');
    cpSync(PROBE, join(compact, 'scripts', 'tool-prompt-probe.mjs'));
    cpSync(join(REPO_ROOT, 'scripts', 'lib', 'windows-search.mjs'), join(compact, 'scripts', 'lib', 'windows-search.mjs'));

    const command = `${resolver}\n${invoke
      ?.replace('<file|json>', shellQuote(SCHEMA))
      .replace('<file|text>', shellQuote(TEMPLATE))
      .replace('<tool>', 'demo')} --show`;
    const runs = [
      { label: 'source checkout', env: { CLAUDE_SKILL_DIR: join(REPO_ROOT, 'skills', 'prompt-craft'), CLAUDE_PLUGIN_ROOT: '' } },
      { label: 'compacted plugin install', env: { CLAUDE_SKILL_DIR: '', CLAUDE_PLUGIN_ROOT: compact } },
    ];
    for (const { label, env } of runs) {
      const result = spawnSync('bash', ['-c', command], {
        encoding: 'utf8',
        env: { ...process.env, OMC_PLUGIN_ROOT: '', ...env },
        timeout: 60_000,
      });
      expect(result.status, `${label}: ${result.stderr}`).toBe(0);
      expect(result.stdout, label).toContain('"name": "demo"');
    }
  });
});
