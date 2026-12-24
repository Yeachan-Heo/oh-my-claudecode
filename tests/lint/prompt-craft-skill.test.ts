import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const PROBE = join(REPO_ROOT, 'scripts', 'tool-prompt-probe.mjs');
const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'prompt-craft');
const SKILL = join(REPO_ROOT, 'skills', 'prompt-craft', 'SKILL.md');
const SCHEMA = join(FIXTURES, 'schema.json');
const TEMPLATE = join(FIXTURES, 'template.txt');
const TEMPLATE_TEXT = readFileSync(TEMPLATE, 'utf8');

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function newTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runProbe(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [PROBE, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 120_000 });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Writes a fake provider CLI named `name` into a fresh directory and returns that directory. The script sets $d to its own
// directory, so coordination files can sit next to it.
function fakeCli(name: string, lines: string[]): string {
  const dir = newTmp('prompt-craft-cli-');
  const bin = join(dir, name);
  writeFileSync(bin, ['#!/bin/sh', 'd="$(dirname "$0")"', ...lines, ''].join('\n'));
  chmodSync(bin, 0o755);
  return dir;
}

// The probe finds the fake first on PATH; git still comes from the real PATH.
function onPath(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}`, ...extra };
}

// Reads the prompt on stdin, then prints `answer` on stdout.
function answering(answer: string, name = 'claude'): string {
  return fakeCli(name, ['cat > /dev/null', `printf '%s' ${shellQuote(answer)}`]);
}

// Each sample claims the next free slot with noclobber, so concurrent samples get distinct answers: sample N prints answers[N - 1].
function answeringBySlot(answers: string[], name = 'claude'): string {
  return fakeCli(name, [
    'cat > /dev/null',
    'i=1',
    'until ( set -C; : > "$d/slot.$i" ) 2>/dev/null; do i=$((i + 1)); done',
    'case "$i" in',
    ...answers.map((answer, index) => `  ${index + 1}) printf '%s' ${shellQuote(answer)} ;;`),
    '  *) ;;',
    'esac',
  ]);
}

describe('tool-prompt-probe --show', () => {
  it('prints the schema and an outline with blanked bodies and makes no model call', () => {
    // An empty PATH makes any provider CLI lookup fail, so a clean exit proves no model was called.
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

  it('rejects a --template that names no file instead of sampling the path as the prompt', () => {
    const result = runProbe(['--schema', SCHEMA, '--template', '/nonexistent/dir/prompt.md', '--name', 'demo', '--show']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--template names no file');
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
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'], onPath(answering(TEMPLATE_TEXT)));
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ recovered: true, stable: true });
    }
  });

  it('marks a real line recovered but not stable when one of three samples writes it', () => {
    const result = runProbe(
      ['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'],
      onPath(answeringBySlot([TEMPLATE_TEXT, 'x', 'x'])),
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.threshold).toBe(2);
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ hits: 1, recovered: true, stable: false });
    }
  });

  it('marks a real line stable when exactly two of three samples write it', () => {
    const result = runProbe(
      ['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'],
      onPath(answeringBySlot([TEMPLATE_TEXT, TEMPLATE_TEXT, 'x'])),
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.threshold).toBe(2);
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ hits: 2, recovered: true, stable: true });
    }
  });

  it('marks no real line recovered when the answer is unrelated', () => {
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'], onPath(answering('x\n')));
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    const lines = report.panel[0]?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, line.text).toMatchObject({ recovered: false, stable: false });
    }
  });

  it('scores stdout only: a line written only on stderr is not recovered', () => {
    const dir = newTmp('prompt-craft-stderr-');
    const template = join(dir, 'template.txt');
    writeFileSync(template, '<demo>\nAlpha beta gamma delta\n</demo>\n');
    const bin = fakeCli('claude', [
      'cat > /dev/null',
      "echo 'Alpha beta gamma delta' >&2",
      "printf '%s' 'Unrelated words only'",
    ]);
    const result = runProbe(['--schema', SCHEMA, '--template', template, '--name', 'demo', '--samples', '1'], onPath(bin));
    expect(result.status, result.stderr).toBe(0);
    const line = (JSON.parse(result.stdout) as ProbeReport).panel[0]?.lines.find((entry) => entry.text === 'Alpha beta gamma delta');
    expect(line).toMatchObject({ hits: 0, recovered: false, stable: false });
  });

  it('reports an empty answer as an error and exits 1', () => {
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'], onPath(answering('  \n')));
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.panel[0]?.errors.join('\n')).toContain('returned an empty answer');
  });

  it('reports a failing CLI with the start of its stderr and exits 1', () => {
    const bin = fakeCli('claude', ['cat > /dev/null', 'echo advisor refused >&2', 'exit 2']);
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'], onPath(bin));
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.panel[0]?.errors.join('\n')).toContain('claude failed: advisor refused');
  });

  it('rejects a --provider name that is not claude, codex or gemini before it calls any CLI', () => {
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--provider', 'grok'], { ...process.env, PATH: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('grok');
  });

  it('rejects --samples 0 before it calls any model', () => {
    const result = runProbe(
      ['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--samples', '0'],
      { ...process.env, PATH: '' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--samples');
  });
});

describe('tool-prompt-probe sandbox', () => {
  it('runs each sample in a fresh git repository that it removes afterwards', () => {
    const record = newTmp('prompt-craft-cwd-');
    const bin = fakeCli('claude', [
      'cat > /dev/null',
      `printf '%s\\n' "$PWD" > ${shellQuote(record)}/cwd.$$`,
      `ls -A > ${shellQuote(record)}/entries.$$`,
      "printf '%s' 'x'",
    ]);
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'], onPath(bin));
    expect(result.status, result.stderr).toBe(0);
    // Each sample writes its own record, so the samples of one run do not overwrite each other.
    const cwds = readdirSync(record).filter((name) => name.startsWith('cwd.'));
    expect(cwds).toHaveLength(3);
    for (const name of cwds) {
      const cwd = readFileSync(join(record, name), 'utf8').trim();
      const entries = readFileSync(join(record, name.replace('cwd.', 'entries.')), 'utf8').trim();
      expect(cwd).not.toBe(REPO_ROOT);
      // codex exec refuses to run outside a git repository, so the sample directory holds only .git.
      expect(entries).toBe('.git');
      expect(existsSync(cwd)).toBe(false);
    }
  });

  it('runs codex in a git repository, because codex exec refuses to run outside one', () => {
    const bin = fakeCli('codex', [
      'cat > /dev/null',
      '[ -d .git ] || { echo "Not inside a trusted directory" >&2; exit 1; }',
      "printf '%s' 'x'",
    ]);
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--provider', 'codex'], onPath(bin));
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.panel[0]?.errors).toEqual([]);
  });
});

describe('tool-prompt-probe provider environment', () => {
  it('does not pass the Claude Code session markers to the provider CLI', () => {
    const record = newTmp('prompt-craft-env-');
    // The markers are set in the probe's environment; the CLI must see them unset.
    const bin = fakeCli('claude', [
      'cat > /dev/null',
      "printf '%s|%s' \"${CLAUDECODE-unset}\" \"${CLAUDE_CODE_ENTRYPOINT-unset}\" > " + shellQuote(record) + '/env',
      "printf '%s' 'x'",
    ]);
    const result = runProbe(
      ['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--samples', '1'],
      onPath(bin, { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(record, 'env'), 'utf8')).toBe('unset|unset');
  });
});

describe('tool-prompt-probe provider arguments', () => {
  // The exact argument lists of the three CLIs; claude carries the isolation flags the repository's advisor uses.
  it.each<[string, string[]]>([
    ['claude', ['-p', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--permission-mode', 'plan', '--no-session-persistence', '--disable-slash-commands']],
    ['codex', ['exec', '--sandbox', 'read-only', '-']],
    ['gemini', ['--approval-mode', 'plan']],
  ])('calls %s with exactly these arguments and sends the prompt on stdin', (provider, expected) => {
    const record = newTmp('prompt-craft-argv-');
    const bin = fakeCli(provider, [
      `printf '%s\\n' "$@" > ${shellQuote(record)}/argv`,
      `cat > ${shellQuote(record)}/stdin`,
      "printf '%s' 'x'",
    ]);
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--provider', provider, '--samples', '1'], onPath(bin));
    expect(result.status, result.stderr).toBe(0);
    // printf writes one argument per line, so the final empty entry is the newline after the last argument.
    const argv = readFileSync(join(record, 'argv'), 'utf8').split('\n');
    expect(argv.slice(0, -1)).toEqual(expected);
    expect(argv.join('\n')).not.toContain('Write the prompt');
    expect(readFileSync(join(record, 'stdin'), 'utf8')).toContain('Write the prompt that an AI agent reads to learn the tool "demo".');
  });
});

describe('tool-prompt-probe interruption, concurrency and platform', () => {
  it('removes its sandbox and stops the provider CLI and its child when it is interrupted', async () => {
    const tmp = newTmp('prompt-craft-int-');
    const pidFile = join(tmp, 'child.pid');
    // The CLI starts a child in the background; the probe must stop the child too, not only the CLI.
    const bin = fakeCli('claude', ['cat > /dev/null', 'sleep 60 &', `echo $! > ${shellQuote(pidFile)}`, 'wait']);
    const child = spawn(
      process.execPath,
      [PROBE, '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo', '--samples', '1'],
      { cwd: REPO_ROOT, env: { ...onPath(bin), TMPDIR: tmp }, stdio: 'ignore' },
    );
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    const pidWritten = () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '';
    for (let waited = 0; waited < 20_000 && !pidWritten(); waited += 100) {
      await sleep(100);
    }
    expect(pidWritten(), 'child of the provider CLI started').toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    child.kill('SIGTERM');
    await exited;
    expect(readdirSync(tmp).filter((name) => name.startsWith('tool-prompt-probe-'))).toEqual([]);
    // A killed child can stay a zombie until its parent reaps it, and kill(0) still succeeds on a zombie, so read its state.
    // /proc exists on Linux only; elsewhere the check is skipped.
    const running = (): boolean => {
      try {
        const state = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0];
        return state !== undefined && state !== 'Z' && state !== 'X';
      } catch {
        return false;
      }
    };
    for (let waited = 0; running() && waited < 5_000; waited += 100) {
      await sleep(100);
    }
    expect(running(), 'child of the provider CLI is gone').toBe(false);
  }, 60_000);

  it('samples a provider concurrently and prints one progress line per finished sample', () => {
    const bin = fakeCli('claude', [
      'cat > /dev/null',
      // Each sample waits until all three have started; a sample that runs alone never sees them, and leaves a marker.
      'touch "$d/start.$$"',
      'i=0',
      'while [ "$(ls "$d" | grep -c "^start[.]")" -lt 3 ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done',
      'if [ "$(ls "$d" | grep -c "^start[.]")" -lt 3 ]; then touch "$d/sequential"; fi',
      `cat ${shellQuote(TEMPLATE)}`,
    ]);
    const result = runProbe(['--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'], onPath(bin));
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(bin, 'sequential'))).toBe(false);
    expect(result.stderr).toContain('claude sample 3/3');
  }, 120_000);

  it('refuses to sample on Windows before it calls a provider CLI, because the CLIs are .cmd shims there', () => {
    const bin = fakeCli('claude', ['touch "$d/called"', 'cat > /dev/null', "printf '%s' 'x'"]);
    const preload = join(bin, 'as-windows.cjs');
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
    const result = spawnSync(
      process.execPath,
      ['--require', preload, PROBE, '--schema', SCHEMA, '--template', TEMPLATE, '--name', 'demo'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: onPath(bin), timeout: 60_000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Windows');
    expect(existsSync(join(bin, 'called'))).toBe(false);
  });
});

describe('tool-prompt-probe scoring edge cases', () => {
  it('recovers a real line at exactly the 0.6 token Jaccard threshold, and not one below it', () => {
    const dir = newTmp('prompt-craft-jaccard-');
    const template = join(dir, 'template.txt');
    writeFileSync(template, '<demo>\none two three four five\n</demo>\n');
    // The real line has five tokens. A three-token answer that shares all three gives 3 / 5 = 0.6; a two-token answer gives 2 / 5 = 0.4.
    const at = runProbe(['--schema', SCHEMA, '--template', template, '--name', 'demo'], onPath(answering('one two three\n')));
    expect(at.status, at.stderr).toBe(0);
    const atLine = (JSON.parse(at.stdout) as ProbeReport).panel[0]?.lines.find((line) => line.text === 'one two three four five');
    expect(atLine).toMatchObject({ hits: 3, recovered: true });

    const below = runProbe(['--schema', SCHEMA, '--template', template, '--name', 'demo'], onPath(answering('one two\n')));
    expect(below.status, below.stderr).toBe(0);
    const belowLine = (JSON.parse(below.stdout) as ProbeReport).panel[0]?.lines.find((line) => line.text === 'one two three four five');
    expect(belowLine).toMatchObject({ hits: 0, recovered: false });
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

  it('says the probe does not run on Windows, because it calls the provider CLIs without a shell', () => {
    expect(readFileSync(SKILL, 'utf8')).toContain('does not run on Windows');
  });

  it('says what the isolation does not give, and does not claim that CLAUDE.md is off', () => {
    const text = readFileSync(SKILL, 'utf8');
    expect(text).toContain('`codex` and `gemini` run in read-only mode only');
    expect(text).toContain('Hooks, env and apiKeyHelper from the skipped settings files do not load.');
    expect(text).toContain('Managed settings still load.');
    expect(text).not.toMatch(/CLAUDE\.md[^\n]*(is off|is not loaded|does not load)/);
  });

  it('tells the caller to run the probe in the background or with a timeout longer than its samples', () => {
    const text = readFileSync(SKILL, 'utf8');
    expect(text).toContain('in the background');
    expect(text).toMatch(/with a longer timeout/);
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
    const compact = newTmp('prompt-craft-compact-');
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
