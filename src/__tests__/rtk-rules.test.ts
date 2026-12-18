/**
 * Output rules ported from rtk (Apache-2.0) onto the compression core of E01: the rule files under
 * scripts/lib/command-filters/rules/ are registered as command filters, the stage methods of rtk run in the rtk order, and
 * the PostToolUse hook names the rule in the savings log. Each rule's tests must pass, and each rule must cut at least 20%
 * of its own sample output.
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { commandFilters, filterFor } from '../../scripts/lib/command-filters/index.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { applyCompressRules, parseRulesText } from '../../scripts/lib/compress-rules.mjs';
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
  'gcc', 'shellcheck', 'pre-commit', 'uv-sync', 'poetry-install', 'turbo', 'nx', 'biome', 'oxlint', 'ty',
  'basedpyright', 'yamllint', 'markdownlint', 'hadolint', 'df', 'du', 'ps',
];

const ruleFiles = readdirSync(RULES).filter((name) => name.endsWith('.json')).sort();
const rules: RtkRuleFile[] = ruleFiles.map((name) => JSON.parse(readFileSync(new URL(name, RULES), 'utf8')));

describe('rtk rule files', () => {
  it('ship the 17 ported rules, one file per id', () => {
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

  it.each(rules.map((rule) => [rule.id, rule] as const))('%s cuts at least 20% of its sample output', (id, rule) => {
    const sample = readFileSync(new URL(rule.savings.file, FIXTURES), 'utf8');
    const out = filterFor(rule.savings.command).apply(sample);
    expect(bytes(out), id).toBeLessThanOrEqual(bytes(sample) * 0.8);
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
    expect(out.text).toBe('abcde\nkeep');
  });
});

describe('omc compress rules test', () => {
  it('passes with the built-in rules alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-rules-builtin-'));
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(dir, 'config');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(compressRulesTestCommand({ cwd: dir })).toBe(0);
    } finally {
      log.mockRestore();
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 and names the rule and the test that fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-rules-test-'));
    const config = join(dir, 'config');
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = config;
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
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
      rmSync(dir, { recursive: true, force: true });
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
