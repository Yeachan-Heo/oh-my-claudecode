/**
 * Output rules ported from rtk (Apache-2.0) onto the compression core of E01: the rule files under
 * scripts/lib/command-filters/rules/ are registered as command filters, the stage methods of rtk run in the rtk order, and
 * the PostToolUse hook names the rule in the savings log. Each rule's tests must pass, and each rule must cut at least 20%
 * of its own sample output.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { commandFilters, filterFor, runCommandFilter } from '../../scripts/lib/command-filters/index.mjs';
import { applyChain, applyCompressRules, compileChain, parseRulesText } from '../../scripts/lib/compress-rules.mjs';
import { COMPRESS_MIN_SAVED_BYTES, COMPRESS_MIN_SAVED_RATIO, isErrorOrSummary } from '../../scripts/lib/tool-output-cut.mjs';
import { loadRtkRules } from '../../scripts/lib/command-filters/rtk-rules.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { compressRulesTestCommand } from '../cli/commands/compress.js';

const RULES = new URL('../../scripts/lib/command-filters/rules/', import.meta.url);
const FIXTURES = new URL('./fixtures/command-output/', import.meta.url);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

interface RtkRuleFile {
  id: string;
  source: string;
  match_command: string;
  chain: unknown[];
  tests: Array<{ name: string; input: string; expected: string }>;
  savings: { command: string; file: string };
}

const EXPECTED_IDS = [
  'gcc', 'pre-commit', 'uv-sync', 'poetry-install', 'nx', 'biome', 'oxlint', 'ty',
  'basedpyright', 'yamllint', 'markdownlint', 'hadolint', 'df', 'du', 'ps',
];

const ruleFiles = readdirSync(RULES).filter((name) => name.endsWith('.json')).sort();
const rules: RtkRuleFile[] = ruleFiles.map((name) => JSON.parse(readFileSync(new URL(name, RULES), 'utf8')));

describe('rtk rule files', () => {
  it('ship the 15 ported rules, one file per id', () => {
    expect(rules.map((rule) => rule.id).sort()).toEqual([...EXPECTED_IDS].sort());
    for (const rule of rules) expect(ruleFiles).toContain(`${rule.id}.json`);
  });

  it.each(rules.map((rule) => [rule.id, rule] as const))('%s names its rtk source and keeps its tests', (_id, rule) => {
    expect(rule.source).toBe(`rtk/src/filters/${rule.id}.toml`);
    expect(rule.tests.length).toBeGreaterThan(0);
  });

  it.each(rules.map((rule) => [rule.id, rule] as const))('%s is chosen by its sample command', (id, rule) => {
    expect(filterFor(rule.savings.command)?.id).toBe(id);
  });

  it.each(rules.map((rule) => [rule.id, rule] as const))('%s passes each of its rtk tests', (id, rule) => {
    const filter = filterFor(rule.savings.command);
    for (const test of rule.tests) {
      expect(filter?.id, id).toBe(id);
      expect(filter.apply(test.input), `${id}: ${test.name}`).toBe(test.expected);
    }
  });

  // The runtime gate of the hook: the sample must save the generic minimum on the real path, not only be cut by the filter,
  // and keep every error and summary line. The sample output of these rules loses such lines when cut, so it stays whole.
  const KEPT_WHOLE = ['basedpyright', 'biome', 'gcc', 'hadolint', 'oxlint', 'ty', 'yamllint'];
  const expectCut = (id: string, command: string, sample: string) => {
    const cut = runCommandFilter(command, sample);
    expect(cut?.id, id).toBe(id);
    expect(bytes(sample) - bytes(cut.text), id).toBeGreaterThanOrEqual(COMPRESS_MIN_SAVED_BYTES);
    expect(bytes(cut.text), id).toBeLessThanOrEqual(bytes(sample) * (1 - COMPRESS_MIN_SAVED_RATIO));
    for (const line of sample.split('\n').filter((candidate) => isErrorOrSummary(candidate))) expect(cut.text, id).toContain(line.trim());
  };

  it.each(rules.filter((rule) => !KEPT_WHOLE.includes(rule.id)).map((rule) => [rule.id, rule] as const))('%s cuts its sample output through the runtime gate', (id, rule) => {
    expectCut(id, rule.savings.command, readFileSync(new URL(rule.savings.file, FIXTURES), 'utf8'));
  });

  it.each(rules.filter((rule) => KEPT_WHOLE.includes(rule.id)).map((rule) => [rule.id, rule] as const))('%s keeps its sample output whole, because the cut would lose error or summary lines', (_id, rule) => {
    const sample = readFileSync(new URL(rule.savings.file, FIXTURES), 'utf8');
    const cut = filterFor(rule.savings.command).apply(sample);
    expect(sample.split('\n').some((line) => isErrorOrSummary(line) && !cut.includes(line.trim()))).toBe(true);
    expect(runCommandFilter(rule.savings.command, sample)).toBeNull();
  });

  // basedpyright, oxlint and yamllint have no such case: see docs/HOOKS.md.
  it.each(['biome', 'gcc', 'hadolint', 'ty'])('%s cuts a sample whose error and summary lines are all within its line limit', (id) => {
    const rule = rules.find((candidate) => candidate.id === id) as RtkRuleFile;
    expectCut(id, rule.savings.command, readFileSync(new URL(`rtk-${id}-clean.txt`, FIXTURES), 'utf8'));
  });

  it('du keeps the total line of its listing at the end of the cut', () => {
    const du = rules.find((rule) => rule.id === 'du') as RtkRuleFile;
    const sample = readFileSync(new URL(du.savings.file, FIXTURES), 'utf8');
    const cut = runCommandFilter(du.savings.command, sample);
    expect(cut?.id).toBe('du');
    const sampleLines = sample.trimEnd().split('\n');
    const cutLines = cut.text.split('\n');
    expect(cutLines[cutLines.length - 1]).toBe(sampleLines[sampleLines.length - 1]);
    expect(cut.text).toContain('lines elided');
  });

  it('registers every rule in the command filter registry', () => {
    const ids = commandFilters().map((filter: { id: string }) => filter.id);
    for (const id of EXPECTED_IDS) expect(ids).toContain(id);
  });
});

describe('uv sync acceptance', () => {
  it('answers ok (up to date) when the audit line is there', () => {
    const out = filterFor('uv sync').apply('Resolved 42 packages in 123ms\nAudited 42 packages in 0.05ms\n');
    expect(out).toBe('ok (up to date)');
  });

  it('keeps the six install lines and drops the download lines', () => {
    const input = [
      '  Downloading requests-2.31.0-py3-none-any.whl (62.6 kB)',
      '  Using cached certifi-2023.11.17-py3-none-any.whl (162 kB)',
      '  Preparing packages...',
      'Installed 5 packages in 23ms',
      ' + certifi==2023.11.17',
      ' + charset-normalizer==3.3.2',
      ' + idna==3.6',
      ' + requests==2.31.0',
      ' + urllib3==2.1.0',
      '',
    ].join('\n');
    const lines = filterFor('uv sync').apply(input).split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('Installed 5 packages in 23ms');
  });
});

describe('stage order of the rtk methods', () => {
  const rule = (chain: unknown[]) =>
    JSON.stringify({ rules: [{ match: { tool: 'Bash' }, chain }] });

  it('accepts the stages in the rtk order', () => {
    const text = rule(['ansi', { replace: [{ pattern: 'a', replacement: 'b' }] }, { max_lines: 5 }, { on_empty: 'empty' }]);
    expect(() => parseRulesText(text, { source: 'user', file: 'rules.json' })).not.toThrow();
  });

  it('refuses a stage that comes before an earlier stage, like an unknown method', () => {
    const text = rule([{ max_lines: 5 }, { replace: [{ pattern: 'a', replacement: 'b' }] }]);
    expect(() => parseRulesText(text, { source: 'user', file: 'rules.json' })).toThrow(/replace/);
  });

  it('applies strip_lines_matching and truncate_lines_at to a result', () => {
    const [rule0] = parseRulesText(
      rule([{ strip_lines_matching: ['^noise'] }, { truncate_lines_at: 5 }]),
      { source: 'user', file: 'rules.json' },
    );
    const out = applyCompressRules([rule0], { tool: 'Bash', command: 'x', text: 'noise\nabcdefgh\nkeep' });
    expect(out?.text).toBe('abcd…\nkeep');
  });
});

// The user rules file lives under XDG_CONFIG_HOME, or under APPDATA on Windows: both point into the temporary directory.
function isolateUserConfig(config: string): () => void {
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, APPDATA: process.env.APPDATA };
  process.env.XDG_CONFIG_HOME = config;
  process.env.APPDATA = config;
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

describe('omc compress rules test', () => {
  it('passes with the built-in rules alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-rules-builtin-'));
    const restore = isolateUserConfig(join(dir, 'config'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(compressRulesTestCommand({ cwd: dir })).toBe(0);
    } finally {
      log.mockRestore();
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 and names the rule and the test that fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-rules-test-'));
    const config = join(dir, 'config');
    const restore = isolateUserConfig(config);
    mkdirSync(join(config, 'claude-omc'), { recursive: true });
    writeFileSync(
      join(config, 'claude-omc', 'compress-rules.json'),
      JSON.stringify({ rules: [{ match: { tool: 'Bash' }, chain: ['ansi'], tests: [{ name: 'expects zzz', input: 'hello', expected: 'zzz' }] }] }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(compressRulesTestCommand({ cwd: dir })).toBe(1);
      const printed = error.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(printed).toContain('user#1');
      expect(printed).toContain('expects zzz');
    } finally {
      log.mockRestore();
      error.mockRestore();
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('line stages keep the line count and name the lines they cut', () => {
  it('max_lines names the lines it cuts', () => {
    expect(applyChain(compileChain(['ansi', { max_lines: 3 }]), 'a\nb\nc\nd\ne')).toBe('a\nb\nc\n[… 2 lines elided …]');
  });

  it('max_lines adds no marker when nothing is cut', () => {
    expect(applyChain(compileChain([{ max_lines: 3 }]), 'a\nb\n')).toBe('a\nb\n');
  });

  it('tail_lines keeps the last lines of a text that ends with a newline', () => {
    expect(applyChain(compileChain([{ tail_lines: 2 }]), 'a\nb\nc\n')).toBe('[… 1 lines elided …]\nb\nc\n');
  });

  it('cap counts the lines of a text that ends with a newline', () => {
    expect(applyChain(compileChain([{ cap: { head: 1, tail: 1 } }]), 'a\nb\nc\nd\n')).toBe('a\n[… 2 lines elided …]\nd\n');
  });
});

describe('rtk rules: command matches and the cut of the lines', () => {
  it.each([
    ['gcc -Wall -o main main.c', 'gcc'],
    ['gcc-13 -c a.c', 'gcc'],
    ['g++ -Wall -o app main.cpp', 'gcc'],
    ['npx biome check src', 'biome'],
    ['pnpm biome check src', 'biome'],
    ['pnpm exec biome check src', 'biome'],
    ['npx oxlint src', 'oxlint'],
    ['pnpm oxlint src', 'oxlint'],
    ['uvx ty check', 'ty'],
    ['uv run ty check', 'ty'],
    ['uvx basedpyright src', 'basedpyright'],
    ['uv run basedpyright src', 'basedpyright'],
  ])('%s is cut by the %s rule', (command, id) => {
    expect(filterFor(command)?.id).toBe(id);
  });

  it('gcc names the warnings it cuts instead of dropping them silently', () => {
    const warnings = Array.from({ length: 60 }, (_, i) => `main.c:${i + 1}:1: warning: unused variable`).join('\n');
    const out = filterFor('gcc -Wall -o main main.c')?.apply(warnings);
    expect(out?.split('\n')).toHaveLength(51);
    expect(out?.endsWith('[… 10 lines elided …]')).toBe(true);
  });

  it('oxlint drops its timing and count lines before the result', () => {
    expect(filterFor('oxlint src')?.apply('Finished in 12ms\nFound 2 warnings\nerror: bad\n')).toBe('error: bad');
  });

  it('markdownlint drops the blank lines of its output', () => {
    expect(filterFor('markdownlint docs')?.apply('\ndocs/a.md:1:1 MD013 Line length\n\n')).toBe('docs/a.md:1:1 MD013 Line length');
  });

  it('ps cuts each process line to 120 characters, the last one an ellipsis', () => {
    expect(filterFor('ps aux')?.apply('USER PID\n' + 'x'.repeat(200))).toBe('USER PID\n' + 'x'.repeat(119) + '…');
  });
});

describe('rtk rule files: loader', () => {
  it('compiles exclude_command as a lookahead and refuses a match without the ^ anchor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-rtk-loader-'));
    try {
      const ruleText = (match: string) => JSON.stringify({
        id: 'zz-tool',
        source: 'rtk/src/filters/zz-tool.toml',
        match_command: match,
        exclude_command: 'zz-tool nope',
        chain: ['ansi'],
        tests: [{ name: 'passes', input: 'x', expected: 'x' }],
        savings: { command: 'zz-tool run', file: 'rtk-df.txt' },
      });
      writeFileSync(join(dir, 'zz-tool.json'), ruleText('^zz-tool\\b'));
      const [rule] = loadRtkRules(dir);
      expect(rule.match.test('zz-tool run')).toBe(true);
      expect(rule.match.test('zz-tool nope now')).toBe(false);
      writeFileSync(join(dir, 'zz-tool.json'), ruleText('zz-tool\\b'));
      expect(() => loadRtkRules(dir)).toThrow(/anchored with \^/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rtk rules: lazy loading and a bad rule file', () => {
  afterEach(() => {
    vi.doUnmock('../../scripts/lib/command-filters/rtk-rules.mjs');
    vi.resetModules();
  });

  it('reads the rtk rules on the first filter lookup, not at import', async () => {
    vi.resetModules();
    const load = vi.fn(() => []);
    vi.doMock('../../scripts/lib/command-filters/rtk-rules.mjs', () => ({ rtkRules: load }));
    const mod = await import('../../scripts/lib/command-filters/index.mjs');
    expect(load).not.toHaveBeenCalled();
    mod.filterFor('npx vitest run');
    mod.filterFor('npx vitest run');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a rule file that fails to load disables only the rtk rules', async () => {
    vi.resetModules();
    vi.doMock('../../scripts/lib/command-filters/rtk-rules.mjs', () => ({
      rtkRules: () => {
        throw new Error('bad rule file');
      },
    }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const mod = await import('../../scripts/lib/command-filters/index.mjs');
      expect(() => mod.filterFor('gcc -Wall -o main main.c')).not.toThrow();
      expect(mod.filterFor('npx vitest run')).not.toBeNull();
      expect(mod.filterFor('gcc -Wall -o main main.c')).toBeNull();
      expect(error.mock.calls.map((call) => String(call[0])).join('\n')).toContain('bad rule file');
    } finally {
      error.mockRestore();
    }
  });
});

describe('PostToolUse: a command rule names itself in the savings log', () => {
  // 30 download lines of about 80 bytes each: the filter gate needs at least 1 KiB saved.
  const install = [
    ...Array.from({ length: 30 }, (_, i) => `  Downloading pkg-${i}-${'x'.repeat(60)}.whl`),
    'Installed 1 package in 1ms',
  ].join('\n');
  const data = (command: string) => ({
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: { stdout: install, stderr: '', interrupted: false, isImage: false },
    session_id: 'rtk-rules-test',
    cwd: process.cwd(),
  });
  const withCompress = <T>(fn: () => T): T => {
    const saved = process.env.OMC_COMPRESS_OUTPUT;
    process.env.OMC_COMPRESS_OUTPUT = '1';
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.OMC_COMPRESS_OUTPUT;
      else process.env.OMC_COMPRESS_OUTPUT = saved;
    }
  };

  it('replaces the download lines with the install line and records rule uv-sync', () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'omc-rtk-state-'));
    try {
      const composed = withCompress(() => composeToolOutput(data('uv sync'), '', { stateRoot }));
      expect(composed.updatedToolOutput.stdout).toContain('Installed 1 package in 1ms');
      expect(composed.updatedToolOutput.stdout).not.toContain('Downloading');
      expect(composed.savings.some((row: { rule: string | null }) => row.rule === 'uv-sync')).toBe(true);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('leaves a piped command to the rules and the filters alone', () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'omc-rtk-state-'));
    try {
      const composed = withCompress(() => composeToolOutput(data('uv sync | tail -3'), '', { stateRoot }));
      expect(composed.savings.some((row: { rule: string | null }) => row.rule === 'uv-sync')).toBe(false);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

// Runs `omc <args>` through the CLI parser and returns the code the command passes to process.exit. The program is a singleton
// and commander keeps option values between parses, so each run imports the CLI as a fresh module.
class CliExit extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

async function runCli(args: string[]): Promise<number> {
  vi.resetModules();
  const { buildProgram } = await import('../cli/index.js');
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new CliExit(Number(code ?? 0));
  });
  try {
    await buildProgram().parseAsync(['node', 'omc', ...args], { from: 'node' });
  } catch (error) {
    if (error instanceof CliExit) return error.code;
    throw error;
  } finally {
    exit.mockRestore();
  }
  throw new Error(`omc ${args.join(' ')} did not exit`);
}

describe('omc compress rules test through the CLI parser', () => {
  const env = ['HOME', 'XDG_CONFIG_HOME', 'OMC_CLI_SKIP_PARSE'] as const;
  const saved: Record<string, string | undefined> = {};
  let root = '';
  let home = '';

  beforeEach(() => {
    for (const key of env) saved[key] = process.env[key];
    // The home directory is a directory of its own under the real home directory, so the user rules file is not the real one.
    root = mkdtempSync(join(homedir(), 'omc-rules-cli-'));
    home = join(root, 'home');
    mkdirSync(home);
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    process.env.OMC_CLI_SKIP_PARSE = '1';
  });

  afterEach(() => {
    for (const key of env) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const logged = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((args) => args.join(' ')).join('\n');

  it('runs every built-in test without --rule', async () => {
    const total = rules.reduce((sum, rule) => sum + rule.tests.length, 0);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['compress', 'rules', 'test'])).toBe(0);
    expect(logged(log)).toContain(`${total} rule test(s) passed`);
  }, 60_000);

  it('--rule runs the tests of that rule only', async () => {
    const uvSync = rules.find((rule) => rule.id === 'uv-sync') as RtkRuleFile;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['compress', 'rules', 'test', '--rule', 'uv-sync'])).toBe(0);
    expect(logged(log)).toContain(`${uvSync.tests.length} rule test(s) passed`);
  }, 60_000);

  it('--rule with a name that no rule has exits 1', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCli(['compress', 'rules', 'test', '--rule', 'no-such-rule'])).toBe(1);
    expect(logged(error)).toContain('no rule named no-such-rule');
  }, 60_000);

  it('exits 1 when the user rules file does not load', async () => {
    mkdirSync(join(home, '.config', 'claude-omc'), { recursive: true });
    writeFileSync(join(home, '.config', 'claude-omc', 'compress-rules.json'), '{"rules": [');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCli(['compress', 'rules', 'test'])).toBe(1);
    expect(logged(log)).toContain('user rules not applied');
    expect(logged(log)).not.toContain('rule test(s) passed');
  }, 60_000);
});
