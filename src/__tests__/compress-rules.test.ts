/**
 * The rules file of the tool-result compression (scripts/lib/compress-rules.mjs): the user file and the project file, the trust
 * gate of the project file by its sha256, the method chain, the CLI (`omc compress rules validate|explain`, `omc compress trust`)
 * and the PostToolUse path (composeToolOutput with OMC_COMPRESS_OUTPUT=1), where a trusted rule cuts a result before the
 * generic compressor.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';

// The answer at the terminal: the trust command reads it through readline/promises, as the ssh command does (ssh.test.ts).
const readlineMock = vi.hoisted(() => ({ answers: [] as string[] }));
vi.mock('readline/promises', () => ({
  createInterface: () => {
    const closeListeners: Array<() => void> = [];
    return {
      question: () => Promise.resolve(readlineMock.answers.shift() ?? ''),
      once: (_event: string, listener: () => void) => {
        closeListeners.push(listener);
      },
      close: () => {
        for (const listener of closeListeners.splice(0)) listener();
      },
    };
  },
}));

// The hook's state root resolver (scripts/lib/state-root.mjs), the one the PostToolUse hook calls for the rules of a call.
const STATE_ROOT = new URL('../../scripts/lib/state-root.mjs', import.meta.url).href;

import {
  applyCompressRules,
  claimCompressNotice,
  hashText,
  loadCompressRules,
  parseRulesText,
  readRulesFile,
  ruleFilePaths,
  trustRuleFile,
} from '../../scripts/lib/compress-rules.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { compressRulesExplainCommand, compressRulesValidateCommand, compressTrustCommand } from '../cli/commands/compress.js';

const MAKE_RULE = { match: { tool: 'Bash', command: '^make ' }, chain: ['ansi', 'dedup', { cap: { head: 5, tail: 5 } }] };
// 300 distinct lines of about 3.5 KB: below the 4 KiB floor of the generic compressor, so only a rule can cut them.
const makeTest = () => Array.from({ length: 300 }, (_, i) => `test ${i} ok`).join('\n');
const ELIDED = '[… 290 lines elided …]';

let root = '';
let home = '';
let project = '';
let stateRoot = '';
const saved: Record<string, string | undefined> = {
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  OMC_COMPRESS_OUTPUT: process.env.OMC_COMPRESS_OUTPUT,
  OMC_OUTPUT_INDEX: process.env.OMC_OUTPUT_INDEX,
  OMC_STATE_DIR: process.env.OMC_STATE_DIR,
  USERPROFILE: process.env.USERPROFILE,
};

const projectFile = () => join(stateRoot, 'compress-rules.json');
const userFile = () => join(home, '.config', 'claude-omc', 'compress-rules.json');
const trustFile = () => join(home, '.config', 'claude-omc', 'compress-trust.json');
const writeRules = (file: string, rules: unknown[]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ rules }));
};
const trustProject = () => trustRuleFile(projectFile(), trustFile());
// Runs the trust command as in a terminal: stdin and stdout are TTYs, and the answer comes from the readline mock.
async function trustAtTerminal(): Promise<number> {
  const savedIn = process.stdin.isTTY;
  const savedOut = process.stdout.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    return await compressTrustCommand({ cwd: project });
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: savedIn, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: savedOut, configurable: true });
  }
}
const load = () => loadCompressRules(ruleFilePaths({ stateRoot }));
// The applied rule; a test fails at this line when no rule applied.
const applied = (result: ReturnType<typeof applyCompressRules>) => {
  if (result === null) throw new Error('no rule applied');
  return result;
};
const bashData = (session: string, stdout: string) => ({
  tool_name: 'Bash',
  session_id: session,
  cwd: project,
  tool_input: { command: 'make test' },
  tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
});

beforeEach(() => {
  // Under homedir(), not tmpdir(): the state root is the one getOmcRoot gives for the project, the same call as the CLI makes.
  root = mkdtempSync(join(homedir(), 'omc-compress-rules-'));
  home = join(root, 'home');
  project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.OMC_COMPRESS_OUTPUT;
  delete process.env.OMC_OUTPUT_INDEX;
  delete process.env.OMC_STATE_DIR;
  readlineMock.answers.length = 0;
  stateRoot = getOmcRoot(project);
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('compress rules: trust gate of the project file', () => {
  it('ignores an untrusted project file and reports one notice', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    const { rules, notices } = load();
    expect(rules).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('omc compress trust');
    expect(applyCompressRules(rules, { tool: 'Bash', command: 'make test', text: makeTest() })).toBeNull();
  });

  it('cuts make test to 10 lines and one elided marker once the project file is trusted', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const { rules, notices } = load();
    expect(notices).toEqual([]);
    const result = applied(applyCompressRules(rules, { tool: 'Bash', command: 'make test', text: makeTest() }));
    expect(result.id).toBe('project#1');
    const lines = result.text.split('\n');
    expect(lines).toHaveLength(11);
    expect(lines.slice(0, 5)).toEqual(['test 0 ok', 'test 1 ok', 'test 2 ok', 'test 3 ok', 'test 4 ok']);
    expect(lines[5]).toBe(ELIDED);
    expect(lines[10]).toBe('test 299 ok');
  });

  it('treats the project file as untrusted again after one changed byte', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    writeFileSync(projectFile(), `${readFileSync(projectFile(), 'utf8')} `);
    const { rules, notices } = load();
    expect(rules).toHaveLength(0);
    expect(notices).toHaveLength(1);
  });

  it('trust refuses a project file that changed after it was shown', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    const shown = hashText(readFileSync(projectFile(), 'utf8'));
    writeRules(projectFile(), [{ match: { tool: 'Bash', command: '^npm ' }, chain: ['ansi'] }]);
    expect(() => trustRuleFile(projectFile(), trustFile(), new Date(), shown)).toThrow(/changed after it was shown/);
    expect(existsSync(trustFile())).toBe(false);
  });

  it('trusting the same bytes twice keeps the rule applied', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    trustProject();
    expect(load().rules).toHaveLength(1);
  });
});

describe('compress rules: order and passthrough', () => {
  it('runs user rules before project rules and the first match wins', () => {
    writeRules(userFile(), [{ match: { tool: 'Bash' }, chain: [{ cap: { head: 2, tail: 2 } }] }]);
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const { rules } = load();
    expect(rules.map((rule: { id: string }) => rule.id)).toEqual(['user#1', 'project#1']);
    const result = applied(applyCompressRules(rules, { tool: 'Bash', command: 'make test', text: makeTest() }));
    expect(result.id).toBe('user#1');
    expect(result.text.split('\n')).toHaveLength(5);
  });

  it('passthrough keeps the text unchanged and stops the later rules', () => {
    writeRules(userFile(), [{ match: { tool: 'Bash', command: '^make ' }, passthrough: true }]);
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const { rules } = load();
    const result = applyCompressRules(rules, { tool: 'Bash', command: 'make test', text: makeTest() });
    expect(result).toEqual({ id: 'user#1', passthrough: true, text: makeTest() });
  });

  it('applies no rule to a tool that the match does not name', () => {
    writeRules(userFile(), [MAKE_RULE]);
    const { rules } = load();
    expect(applyCompressRules(rules, { tool: 'Grep', command: null, text: makeTest() })).toBeNull();
  });
});

describe('compress rules: methods', () => {
  it('errors-only keeps the matching lines and leaves a result without a match unchanged', () => {
    writeRules(userFile(), [{ match: { tool: 'Bash' }, chain: [{ 'errors-only': 'ERROR' }] }]);
    const { rules } = load();
    const text = 'build step\nERROR one\nok\nERROR two\nok';
    expect(applied(applyCompressRules(rules, { tool: 'Bash', command: 'make', text })).text).toBe('ERROR one\nERROR two');
    expect(applyCompressRules(rules, { tool: 'Bash', command: 'make', text: 'ok\nok' })).toBeNull();
  });

  it('refuses a regex with a nested quantifier in errors-only and in match.command', () => {
    const text = (rule: unknown) => JSON.stringify({ rules: [rule] });
    expect(() => parseRulesText(text({ match: { tool: 'Bash' }, chain: [{ 'errors-only': '(a+)+$' }] }), { source: 'user', file: 'user.json' }))
      .toThrow('nested quantifier');
    expect(() => parseRulesText(text({ match: { tool: 'Bash', command: '^(\\s+)+x' }, chain: ['ansi'] }), { source: 'user', file: 'user.json' }))
      .toThrow('nested quantifier');
    expect(parseRulesText(text({ match: { tool: 'Bash' }, chain: [{ 'errors-only': 'ERROR|FAIL' }] }), { source: 'user', file: 'user.json' })).toHaveLength(1);
  });

  it.each([
    ['replace', [{ pattern: '(a+)+$', replacement: '' }]],
    ['match_output', [{ pattern: '(a+)+$', message: 'ok' }]],
    ['strip_lines_matching', ['ok', '(a+)+$']],
    ['keep_lines_matching', ['(a+)+$']],
  ])('refuses a regex with a nested quantifier in %s', (method, argument) => {
    const text = JSON.stringify({ rules: [{ match: { tool: 'Bash' }, chain: [{ [method]: argument }] }] });
    expect(() => parseRulesText(text, { source: 'user', file: 'user.json' })).toThrow('nested quantifier');
  });

  it('replace substitutes every match of a line, with the groups of the pattern', () => {
    const rules = parseRulesText(JSON.stringify({ rules: [{ match: { tool: 'Bash' }, chain: [{ replace: [{ pattern: '(\\d+)ms', replacement: '$1s' }, { pattern: 'o', replacement: '0' }] }] }] }), { source: 'user', file: 'user.json' });
    const out = applyCompressRules(rules, { tool: 'Bash', command: 'x', text: 'ran 250ms, then 40ms\nfoo boo' });
    expect(out?.text).toBe('ran 250s, then 40s\nf00 b00');
  });

  it('keep_lines_matching keeps the lines that match any pattern, in their order', () => {
    const rules = parseRulesText(JSON.stringify({ rules: [{ match: { tool: 'Bash' }, chain: [{ keep_lines_matching: ['^a', '^c'] }] }] }), { source: 'user', file: 'user.json' });
    const out = applyCompressRules(rules, { tool: 'Bash', command: 'x', text: 'a1\nb\na2\nc' });
    expect(out?.text).toBe('a1\na2\nc');
  });

  it('grep-group writes a repeated path once and keeps every line number', () => {
    writeRules(userFile(), [{ match: { tool: 'Grep' }, chain: ['grep-group'] }]);
    const { rules } = load();
    const text = 'src/a.ts:1:foo\nsrc/a.ts:2:bar\nsrc/a.ts:9:baz\nREADME: note';
    expect(applied(applyCompressRules(rules, { tool: 'Grep', command: null, text })).text).toBe(
      'src/a.ts\n  1:foo\n  2:bar\n  9:baz\nREADME: note',
    );
  });

  it('rejects a method argument of the wrong shape with the rule number and the chain position', () => {
    const path = userFile();
    writeRules(path, [MAKE_RULE, { match: { tool: 'Bash' }, chain: ['ansi', { cap: { head: -1, tail: 2 } }] }]);
    expect(() => readRulesFile(path, 'user')).toThrow(/rule 2.*chain item 2.*cap/);
  });
});

describe('compress rules: validate, explain and trust commands', () => {
  it('validate names the unknown method and the rule number', () => {
    writeRules(projectFile(), [MAKE_RULE, { match: { tool: 'Bash' }, chain: ['cutt'] }]);
    expect(() => readRulesFile(projectFile(), 'project')).toThrow(/rule 2.*unknown method "cutt"/);
  });

  it('the validate command prints the error and returns 1', () => {
    writeRules(projectFile(), [MAKE_RULE, { match: { tool: 'Bash' }, chain: ['cutt'] }]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(compressRulesValidateCommand({ cwd: project })).toBe(1);
    expect(errors.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(/rule 2.*unknown method "cutt"/);
  });

  it('the validate command returns 0 when no rule file exists', () => {
    expect(compressRulesValidateCommand({ cwd: project })).toBe(0);
  });

  it('explain prints the number of the rule that the command matches', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const lines = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(compressRulesExplainCommand('make test', { cwd: project })).toBe(0);
    expect(lines.mock.calls.map((call) => String(call[0])).join('\n')).toContain('project#1');
  });

  it('explain reports that no rule matches an unmatched command', () => {
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const lines = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(compressRulesExplainCommand('ls -la', { cwd: project })).toBe(0);
    expect(lines.mock.calls.map((call) => String(call[0])).join('\n')).toContain('no rule matches');
  });

  it('trust refuses an invalid project file and writes no trust entry', async () => {
    writeRules(projectFile(), [{ match: { tool: 'Bash' }, chain: ['cutt'] }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await compressTrustCommand({ cwd: project, interactive: true, answer: () => 'yes' })).toBe(1);
    expect(existsSync(trustFile())).toBe(false);
  });

  it('trust returns 1 when the project has no rule file', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await compressTrustCommand({ cwd: project })).toBe(1);
  });

  it('trust without an interactive terminal asks nothing and writes no trust entry', async () => {
    writeRules(projectFile(), [MAKE_RULE]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const answer = vi.fn(() => 'yes');
    expect(await compressTrustCommand({ cwd: project, interactive: false, answer })).toBe(1);
    expect(answer).not.toHaveBeenCalled();
    expect(existsSync(trustFile())).toBe(false);
  });

  it('trust stores the file only after a yes, and shows the rules as JSON lines', async () => {
    writeRules(projectFile(), [MAKE_RULE]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await compressTrustCommand({ cwd: project, interactive: true, answer: () => 'no' })).toBe(1);
    expect(existsSync(trustFile())).toBe(false);
    expect(await compressTrustCommand({ cwd: project, interactive: true, answer: () => 'yes' })).toBe(0);
    expect(load().rules).toHaveLength(1);
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain('"match"');
  });

  it('trust without an answer reads the yes from the terminal and trusts the file', async () => {
    writeRules(projectFile(), [MAKE_RULE]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    readlineMock.answers.push('yes');
    expect(await trustAtTerminal()).toBe(0);
    expect(readlineMock.answers).toEqual([]);
    expect(load().rules).toHaveLength(1);
  });

  it('trust without an answer leaves the file untrusted when the terminal answer is not yes', async () => {
    writeRules(projectFile(), [MAKE_RULE]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    readlineMock.answers.push('no');
    expect(await trustAtTerminal()).toBe(1);
    expect(existsSync(trustFile())).toBe(false);
  });

  it('trust from a subdirectory of a git repository trusts the rules of its root, and the hook applies them', async () => {
    const repo = join(root, 'repo');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore', windowsHide: true });
    writeRules(join(getOmcRoot(repo), 'compress-rules.json'), [MAKE_RULE]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await compressTrustCommand({ cwd: sub, interactive: true, answer: () => 'yes' })).toBe(0);
    process.env.OMC_COMPRESS_OUTPUT = '1';
    const { resolveOmcStateRoot } = await import(STATE_ROOT);
    const hookStateRoot = await resolveOmcStateRoot(sub);
    const composed = composeToolOutput({ ...bashData('s-git-subdir', makeTest()), cwd: sub }, '', { stateRoot: hookStateRoot });
    expect(composed.savings[0]).toMatchObject({ kind: 'rule', rule: 'project#1' });
  });

  it('trust from a submodule under OMC_STATE_DIR trusts the rules of the submodule, and the hook applies them', async () => {
    const source = join(root, 'source');
    const superproject = join(root, 'super');
    const sub = join(superproject, 'libs', 'sub');
    mkdirSync(source);
    mkdirSync(superproject);
    const identity = ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid'];
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
    git(source, ['init', '--quiet']);
    git(source, [...identity, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    git(superproject, ['init', '--quiet']);
    git(superproject, [...identity, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    git(superproject, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', source, 'libs/sub']);
    process.env.OMC_STATE_DIR = join(root, 'state');
    writeRules(join(getOmcRoot(sub), 'compress-rules.json'), [MAKE_RULE]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await compressTrustCommand({ cwd: sub, interactive: true, answer: () => 'yes' })).toBe(0);
    process.env.OMC_COMPRESS_OUTPUT = '1';
    const { resolveOmcStateRoot } = await import(STATE_ROOT);
    const hookStateRoot = await resolveOmcStateRoot(sub);
    const composed = composeToolOutput({ ...bashData('s-submodule', makeTest()), cwd: sub }, '', { stateRoot: hookStateRoot });
    expect(composed.savings[0]).toMatchObject({ kind: 'rule', rule: 'project#1' });
  });
});

describe('compress rules: notice once per session', () => {
  it('claims the notice of a session only once', () => {
    expect(claimCompressNotice(stateRoot, 's1')).toBe(true);
    expect(claimCompressNotice(stateRoot, 's1')).toBe(false);
    expect(claimCompressNotice(stateRoot, 's2')).toBe(true);
  });
});

describe('compress rules: PostToolUse path', () => {
  it('cuts a trusted make test result with its rule and records the rule in the saving', () => {
    process.env.OMC_COMPRESS_OUTPUT = '1';
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const composed = composeToolOutput(bashData('s-trusted', makeTest()), '', { stateRoot });
    expect(composed.updatedToolOutput.stdout).toContain(ELIDED);
    expect(composed.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(composed.savings[0]).toMatchObject({ kind: 'rule', rule: 'project#1', shadow: false });
  });

  it('leaves a rule cut that saves under 1 KiB as it was, with no stored file', () => {
    process.env.OMC_COMPRESS_OUTPUT = '1';
    writeRules(userFile(), [{ match: { tool: 'Bash', command: '^make ' }, chain: ['ansi'] }]);
    const coloured = Array.from({ length: 30 }, (_, i) => `\u001b[32mtest ${i} ok\u001b[0m`).join('\n');
    const composed = composeToolOutput(bashData('s-small-rule', coloured), '', { stateRoot });
    expect(composed.updatedToolOutput).toBeUndefined();
    expect(composed.savings).toEqual([]);
  });

  it('reads the project rules of the state root for a call from a subdirectory', () => {
    process.env.OMC_COMPRESS_OUTPUT = '1';
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const sub = join(project, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const composed = composeToolOutput({ ...bashData('s-subdir', makeTest()), cwd: sub }, '', { stateRoot });
    expect(composed.savings[0]).toMatchObject({ kind: 'rule', rule: 'project#1' });
  });

  it('adds no rules notice in shadow mode', () => {
    process.env.OMC_COMPRESS_OUTPUT = 'shadow';
    writeRules(projectFile(), [MAKE_RULE]);
    const composed = composeToolOutput(bashData('s-shadow', makeTest()), '', { stateRoot });
    expect(composed.message ?? '').not.toContain('omc compress trust');
  });

  it('leaves an untrusted result unchanged and adds the notice once per session', () => {
    process.env.OMC_COMPRESS_OUTPUT = '1';
    writeRules(projectFile(), [MAKE_RULE]);
    const first = composeToolOutput(bashData('s-untrusted', makeTest()), '', { stateRoot });
    expect(first.updatedToolOutput).toBeUndefined();
    expect(first.message).toContain('omc compress trust');
    const second = composeToolOutput(bashData('s-untrusted', makeTest()), '', { stateRoot });
    expect(second.message).toBe('');
  });

  it('shadow mode with the output index on writes no index file and no original', () => {
    process.env.OMC_COMPRESS_OUTPUT = 'shadow';
    process.env.OMC_OUTPUT_INDEX = '1';
    writeRules(projectFile(), [MAKE_RULE]);
    trustProject();
    const composed = composeToolOutput(bashData('s-shadow-index', makeTest()), '', { stateRoot });
    expect(composed.updatedToolOutput).toBeUndefined();
    expect(composed.savings[0]).toMatchObject({ kind: 'rule', rule: 'project#1', shadow: true });
    expect(existsSync(join(stateRoot, 'state', 'fts', 'output.db'))).toBe(false);
    expect(existsSync(join(stateRoot, 'state', 'compress'))).toBe(false);
  });

  it('names the sha12 of an indexed JSON cut with its output_fetch call', () => {
    process.env.OMC_COMPRESS_OUTPUT = '1';
    process.env.OMC_OUTPUT_INDEX = '1';
    // Two key sets of half the items each: no table; the cut keeps the first and the last three items and the outliers.
    const items = Array.from({ length: 40 }, (_, i) => (i % 2 === 0
      ? { id: i, name: `item ${i}`, detail: 'x'.repeat(200) }
      : { code: i, label: `other ${i}`, note: 'y'.repeat(200) }));
    const json = JSON.stringify(items);
    // Only a tool named in OMC_COMPRESS_TOOLS takes the generic compressor; Bash cuts by its filters and rules.
    const composed = (() => {
      process.env.OMC_COMPRESS_TOOLS = 'mcp__srv__search';
      try {
        return composeToolOutput({ tool_name: 'mcp__srv__search', session_id: 's-json-index', tool_response: json }, '', { stateRoot });
      } finally {
        delete process.env.OMC_COMPRESS_TOOLS;
      }
    })();
    const sha12 = hashText(json).slice(0, 12);
    expect(composed.updatedToolOutput).toEqual(expect.stringContaining('[omc-compressed: '));
    expect(composed.updatedToolOutput).toEqual(expect.stringContaining(`output_fetch {sha: ${sha12}}`));
    expect(composed.savings[0]).toMatchObject({ shadow: false });
  });
});

