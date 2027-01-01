/**
 * Compression of tool results in the PostToolUse hook (OMC_COMPRESS_OUTPUT=1|shadow): composeToolOutput cuts the text of the
 * default tool (Bash stdout) after masking, stores the masked original and replaces the result. `shadow` only counts, with
 * the size the `on` mode writes. The hook process writes one savings row per compressed call, and prunes the log once a day:
 * rows older than 30 days go, and so do the stored originals of sessions idle for 30 days.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { registerCommandFilter } from '../../scripts/lib/command-filters/index.mjs';

const HOOK_PATH = fileURLToPath(new URL('../../scripts/post-tool-verifier.mjs', import.meta.url));
const KEY = 'sk-ant-api03-a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const SWITCHES = ['OMC_COMPRESS_OUTPUT', 'OMC_COMPRESS_TOOLS', 'OMC_COMPUTER', 'OMC_REDACT_TOOL_OUTPUT'] as const;

// The command of a known test run: its filter drops the passing lines and keeps the error and summary lines.
const VITEST = { command: 'npx vitest run' };
// About 60 KB of vitest output with an error line and a summary line; the key sits in the middle, where it is masked.
const bigLog = () => {
  const lines = Array.from({ length: 700 }, (_, i) => `✓ src/module-${i}.test.ts (3 tests) ${'x'.repeat(80)}`);
  lines[300] = `ANTHROPIC_API_KEY=${KEY}`;
  lines[350] = 'ERROR: connection refused on port 5432';
  lines[699] = '3 failed, 997 passed in 41.2s';
  return lines.join('\n');
};

const bashResult = (stdout: string) => ({ stdout, stderr: 'warn: slow', interrupted: false, isImage: false });

// `git status` with 40 modified and 40 untracked files: about 2.6 KB, so the generic compressor leaves it alone.
const gitStatusOutput = () => {
  const modified = Array.from({ length: 40 }, (_, i) => `\tmodified:   src/module${i % 4}/file-${i}.ts`);
  const untracked = Array.from({ length: 40 }, (_, i) => `\tnotes/week-${i}.md`);
  return [
    'On branch main',
    '',
    'Changes not staged for commit:',
    '  (use "git add <file>..." to update what will be committed)',
    ...modified,
    '',
    'Untracked files:',
    '  (use "git add <file>..." to include in what will be committed)',
    ...untracked,
    '',
    'no changes added to commit (use "git add" and/or "git commit -a")',
    '',
  ].join('\n');
};

let stateDir = '';
let home = '';
let stateRoot = '';
let savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-compress-state-'));
  home = mkdtempSync(join(tmpdir(), 'omc-compress-home-'));
  savedEnv = Object.fromEntries(['OMC_STATE_DIR', ...SWITCHES].map((name) => [name, process.env[name]]));
  process.env.OMC_STATE_DIR = stateDir;
  for (const name of SWITCHES) delete process.env[name];
  stateRoot = await resolveOmcStateRoot(home);
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const withEnv = <T>(env: Record<string, string>, fn: () => T): T => {
  for (const name of SWITCHES) delete process.env[name];
  // The masking switch is off unless a test names it.
  Object.assign(process.env, { OMC_REDACT_TOOL_OUTPUT: '0' }, env);
  try {
    return fn();
  } finally {
    for (const name of SWITCHES) delete process.env[name];
  }
};

const compressed = (data: Record<string, unknown>, env: Record<string, string>) =>
  withEnv(env, () => composeToolOutput(data, '', { stateRoot }));

const savingsPath = () => join(stateRoot, 'state', 'compress', 'savings.jsonl');

const runHook = (input: Record<string, unknown>, env: Record<string, string> = {}) => {
  const out = execFileSync('node', [HOOK_PATH], {
    cwd: home,
    input: JSON.stringify({ hook_event_name: 'PostToolUse', cwd: home, ...input }),
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMC_STATE_DIR: stateDir,
      CLAUDE_PLUGIN_ROOT: '',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_REDACT_TOOL_OUTPUT: '0',
      OMC_COMPRESS_OUTPUT: '',
      OMC_COMPRESS_TOOLS: '',
      ...env,
    },
    timeout: 20_000,
  });
  return JSON.parse(out);
};

describe('composeToolOutput: the replacement of a Bash result', () => {
  it('cuts stdout to at most 9 KiB and keeps stderr, interrupted and isImage', () => {
    const response = bashResult(bigLog());
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-1', agent_id: 'a1', tool_input: VITEST, tool_response: response }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput).toBeDefined();
    expect(bytes(out.updatedToolOutput.stdout)).toBeLessThanOrEqual(9 * 1024);
    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.stdout).toContain('ERROR: connection refused on port 5432');
    expect(out.updatedToolOutput.stderr).toBe(response.stderr);
    expect(out.updatedToolOutput.interrupted).toBe(false);
    expect(out.updatedToolOutput.isImage).toBe(false);
    expect(Object.keys(out.updatedToolOutput).sort()).toEqual(['interrupted', 'isImage', 'stderr', 'stdout']);
  });

  it('stores the original with the key masked, under the session of the call', () => {
    compressed({ tool_name: 'Bash', session_id: 'sess-store', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: '1' });
    const dir = join(stateRoot, 'state', 'compress', 'sess-store');
    const files = readdirSync(dir).filter((name) => name.endsWith('.txt'));

    expect(files).toHaveLength(1);
    const original = readFileSync(join(dir, files[0]), 'utf8');
    expect(original).not.toContain(KEY);
    expect(original).toContain('ERROR: connection refused on port 5432');
  });

  it('with the shadow switch changes nothing and counts the saving with the agent', () => {
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-shadow', agent_id: 'a1', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toHaveLength(1);
    expect(out.savings[0]).toMatchObject({ agent: 'a1', tool: 'Bash', kind: 'filter', rule: 'js-test', shadow: true });
    expect(out.savings[0].before - out.savings[0].after).toBeGreaterThan(40_000);
  });

  it('returns no replacement and no saving for an unknown command, with the switch unset', () => {
    const data = { tool_name: 'Bash', tool_input: { command: 'make-report --all' }, tool_response: bashResult(bigLog().replace(`ANTHROPIC_API_KEY=${KEY}`, 'no credential here')) };
    const out = compressed(data, {});
    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
  });

  it('leaves a Bash result that nothing shortens as the host sent it, with the masking off and the switch unset', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-unset-off', tool_input: { command: 'cat big.log' }, tool_response: bashResult(bigLog()) };
    const out = compressed(data, {});

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
  });

  it('replaces the key in the stdout with the switch set to 1, with the masking off', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-unset-on', tool_input: { command: 'cat big.log' }, tool_response: bashResult(bigLog()) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput.stdout).toContain('ERROR: connection refused on port 5432');
    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
  });

  it('cuts a vitest run only with OMC_COMPRESS_OUTPUT=1, since vitest is not in the default set, and nothing with 0', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-default', tool_input: VITEST, tool_response: bashResult(bigLog()) };
    expect(compressed(data, {}).savings).toEqual([]);
    expect(compressed(data, { OMC_COMPRESS_OUTPUT: '1' }).savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'filter', rule: 'js-test', shadow: false })]);
    const off = compressed(data, { OMC_COMPRESS_OUTPUT: '0' });
    expect(off.updatedToolOutput).toBeUndefined();
    expect(off.savings).toEqual([]);
  });

  it.each(['cat big.log', 'sudo cat big.log', "sed -n '1,400p' big.log", 'head -n 400 big.log', 'tail -n 400 big.log', 'cat big.log | head -n 300', 'grep -rn ERROR .', 'rg ERROR .'])(
    'leaves the output of %s as it is, with the switch unset',
    (command) => {
      const data = { tool_name: 'Bash', session_id: 'sess-reads', tool_input: { command }, tool_response: bashResult(bigLog().replace(`ANTHROPIC_API_KEY=${KEY}`, 'no credential here')) };
      const out = compressed(data, {});
      expect(out.updatedToolOutput).toBeUndefined();
      expect(out.savings).toEqual([]);
    },
  );

  it('keeps a Read result whatever the switch says', () => {
    const out = compressed({ tool_name: 'Read', tool_response: bigLog() }, { OMC_COMPRESS_OUTPUT: '1' });
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('keeps the masked result and the message when the original cannot be stored', () => {
    const blocker = join(stateDir, 'not-a-directory');
    writeFileSync(blocker, 'x');
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 's', tool_input: VITEST, tool_response: bashResult(bigLog()) }, 'message', { stateRoot: blocker }),
    );
    // bigLog holds a key, so masking changed the result and its masked replacement stays; the cut is not made.
    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
    expect(out.updatedToolOutput.stdout).not.toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.stdout).toContain('ERROR: connection refused on port 5432');
    expect(out.message).toBe('message');
  });

  it('keeps the result as it was when masking changed nothing and the original cannot be stored', () => {
    const blocker = join(stateDir, 'not-a-directory-plain');
    writeFileSync(blocker, 'x');
    const plain = bigLog().replace(`ANTHROPIC_API_KEY=${KEY}`, 'no credential here');
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 's', tool_input: VITEST, tool_response: bashResult(plain) }, 'message', { stateRoot: blocker }),
    );
    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.message).toBe('message');
  });

  it('keeps a stored literal and an AWS secret key out of the compressed replacement and the stored original', () => {
    const AWS_SECRET = 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY';
    const LIT = 'stored-literal-7f3a9c2e';
    const text = bigLog()
      .replace(`ANTHROPIC_API_KEY=${KEY}`, `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`)
      .replace('ERROR: connection refused on port 5432', `ERROR: ${LIT} refused on port 5432`);
    const session = 'sess-literal-aws';
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: session, tool_input: VITEST, tool_response: bashResult(text) }, '', { stateRoot, literals: [AWS_SECRET, LIT] }),
    );
    const replacement = JSON.stringify(out.updatedToolOutput);
    expect(replacement).toContain('[omc-compressed: ');
    expect(replacement).not.toContain(AWS_SECRET);
    expect(replacement).not.toContain(LIT);
    const dir = join(stateRoot, 'state', 'compress', session);
    const originals = readdirSync(dir).filter((name) => name.endsWith('.txt')).map((name) => readFileSync(join(dir, name), 'utf8'));
    expect(originals).toHaveLength(1);
    expect(originals[0]).not.toContain(AWS_SECRET);
    expect(originals[0]).not.toContain(LIT);
  });
});

describe('composeToolOutput: the command filter of a Bash result', () => {
  it('cuts a git status result with its filter and names the filter in the saving', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-filter', tool_input: { command: 'git status' }, tool_response: bashResult(gitStatusOutput()) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput.stdout).toContain('modified (40):');
    expect(out.updatedToolOutput.stdout).toContain('kind=filter');
    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'filter', rule: 'git-status', shadow: false })]);
  });

  it('keeps a piped git status as it is, because the filter is not chosen for it', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-piped', tool_input: { command: 'git status | tail -3' }, tool_response: bashResult(gitStatusOutput()) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
  });

  it('cuts a cargo test run only with OMC_COMPRESS_OUTPUT=1, since cargo is not in the default set', () => {
    const cargoRun = ['running 400 tests', ...Array.from({ length: 400 }, (_, i) => `test tests::${'x'.repeat(40)}_${i} ... ok`), 'test result: ok. 400 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s', ''].join('\n');
    const data = { tool_name: 'Bash', session_id: 'sess-cargo-default', tool_input: { command: 'cargo test' }, tool_response: bashResult(cargoRun) };
    const unset = compressed(data, {});
    expect(unset.updatedToolOutput).toBeUndefined();
    expect(unset.savings).toEqual([]);

    const on = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });
    expect(on.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(on.savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'filter', rule: 'cargo', shadow: false })]);
  });

  it('counts the filter saving in shadow mode without a replacement', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-filter-shadow', tool_input: { command: 'git status' }, tool_response: bashResult(gitStatusOutput()) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: 'shadow' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([expect.objectContaining({ kind: 'filter', rule: 'git-status', shadow: true })]);
  });
});

// `go test -v` of a test that prints a JSON document: the `=== RUN`, `--- PASS`, `PASS` and `ok` lines are the go-test filter's noise.
const goTestJson = () => {
  const noise = Array.from({ length: 300 }, (_, i) => `=== RUN   TestReport/case_${i}\n    --- PASS: TestReport/case_${i} (0.00s)`);
  const items = Array.from({ length: 120 }, (_, i) => ({ id: i, name: `job-${i}`, status: i === 60 ? 'error' : 'ok', ms: 40 + (i % 13), tags: ['alpha', 'beta'] }));
  return [...noise, JSON.stringify(items, null, 2), '--- PASS: TestReport (0.02s)', 'PASS', 'ok  \texample/pkg\t0.021s', ''].join('\n');
};

describe('composeToolOutput: a go test -json result', () => {
  it('cuts a go test run with the switch unset, since go test is in the default set', () => {
    const data = { tool_name: 'Bash', session_id: 'sess-go-default', tool_input: { command: 'go test -v ./...' }, tool_response: bashResult(goTestJson()) };
    const out = compressed(data, {});

    expect(out.updatedToolOutput.stdout).not.toContain('=== RUN');
    expect(out.savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'filter', rule: 'go-test', shadow: false })]);
  });

  it('replaces the stdout with a shortened, masked text with the switch unset, with the masking off', () => {
    const stdout = goTestJson().replace('"name": "job-5"', `"name": "job-5", "key": "${KEY}"`);
    const data = { tool_name: 'Bash', session_id: 'sess-go-masked', tool_input: { command: 'go test -v ./...' }, tool_response: bashResult(stdout) };
    const out = compressed(data, { OMC_REDACT_TOOL_OUTPUT: '0' });

    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.stdout).not.toContain('=== RUN');
    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
    expect(out.savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'filter', rule: 'go-test', shadow: false })]);
  });

  it('drops the run lines and keeps the JSON document of the test output whole', () => {
    const stdout = goTestJson();
    const data = { tool_name: 'Bash', session_id: 'sess-filter-json', tool_input: { command: 'go test -v ./...' }, tool_response: bashResult(stdout) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput.stdout).not.toContain('=== RUN');
    expect(out.updatedToolOutput.stdout).toContain('"name": "job-119"');
    expect(out.updatedToolOutput.stdout).toContain('"status": "error"');
  });

  it('does not cut a text that already carries the marker, even when a filter applies to its command', () => {
    const marked = `${gitStatusOutput()}\n[omc-compressed: 4000→2600 B, kind=filter, original: /tmp/original.txt]`;
    const data = { tool_name: 'Bash', session_id: 'sess-filter-marked', tool_input: { command: 'git status' }, tool_response: bashResult(marked) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
  });
});

const bigJson = () =>
  JSON.stringify(
    Array.from({ length: 1000 }, (_, i) => ({
      id: i,
      name: `job-${i}`,
      status: i === 400 ? 'error' : 'ok',
      ms: i === 700 ? 9000 : 40 + (i % 13),
      [`extra${i % 7}`]: i,
    })),
  );

describe('composeToolOutput: shadow counts the cut the on mode writes', () => {
  it('counts a JSON cut with the size of the on mode row, and stores nothing', () => {
    const response = bigJson();
    const shadow = compressed({ tool_name: 'mcp__srv__search', session_id: 'sess-parity', tool_response: response }, { OMC_COMPRESS_OUTPUT: 'shadow', OMC_COMPRESS_TOOLS: 'mcp__srv__search' });
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-parity'))).toBe(false);
    const on = compressed({ tool_name: 'mcp__srv__search', session_id: 'sess-parity', tool_response: response }, { OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: 'mcp__srv__search' });

    expect(shadow.savings).toHaveLength(1);
    expect(shadow.savings[0]).toMatchObject({ kind: 'json', shadow: true });
    expect(on.savings[0]).toMatchObject({ kind: 'json', shadow: false });
    expect(shadow.savings[0].after).toBe(on.savings[0].after);
  });

  it('counts a log cut with the marker the on mode adds', () => {
    const response = bashResult(bigLog());
    const shadow = compressed({ tool_name: 'Bash', session_id: 'sess-parity-log', tool_input: VITEST, tool_response: response }, { OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-parity-log'))).toBe(false);
    const on = compressed({ tool_name: 'Bash', session_id: 'sess-parity-log', tool_input: VITEST, tool_response: response }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(shadow.savings[0]).toMatchObject({ kind: 'filter', rule: 'js-test', shadow: true });
    expect(shadow.savings[0].after).toBe(on.savings[0].after);
  });
});

describe('composeToolOutput: masking and content rules with the cut', () => {
  it('cuts the masked text, so a key in a kept tail line is not in the replacement', () => {
    const text = bigLog().replace('3 failed, 997 passed in 41.2s', `ANTHROPIC_API_KEY=${KEY}`);
    const out = compressed(
      { tool_name: 'Bash', session_id: 'sess-mask-tail', tool_input: VITEST, tool_response: bashResult(text) },
      { OMC_COMPRESS_OUTPUT: '1', OMC_REDACT_TOOL_OUTPUT: '1' },
    );

    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
  });

  it('keeps the masking replacement when the original cannot be stored', () => {
    const blocker = join(stateDir, 'blocked-state-root');
    writeFileSync(blocker, 'x');
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1', OMC_REDACT_TOOL_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 'sess-mask-store', tool_input: VITEST, tool_response: bashResult(bigLog()) }, '', { stateRoot: blocker }),
    );

    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
    expect(out.updatedToolOutput.stdout).not.toContain('[omc-compressed: ');
  });

  it('writes a budget row when the withheld text replaces the result with the compression alone', () => {
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 'sess-budget', tool_response: bashResult(bigLog()) }, '', { stateRoot, budgetMs: 0 }),
    );
    expect(out.updatedToolOutput.stdout).toBe('[output withheld: masking time budget (3 s) ran out before this part was scanned]');
    expect(out.rows).toEqual([expect.objectContaining({ tool_name: 'Bash', reason: 'budget' })]);
  });

  it('keeps the content rules text in the message with the switch on', () => {
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 'sess-rules', tool_input: VITEST, tool_response: bashResult(bigLog()) }, 'message', {
        stateRoot,
        contentRules: { text: 'RULE TEXT', commit: () => {} },
      }),
    );

    expect(out.message).toBe('message | RULE TEXT');
    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
  });
});

describe('composeToolOutput: the other default tools and OMC_COMPRESS_TOOLS', () => {
  it('cuts a string result of WebFetch, Grep and Glob only when OMC_COMPRESS_TOOLS names them', () => {
    for (const tool_name of ['WebFetch', 'Grep', 'Glob']) {
      const data = { tool_name, session_id: 'sess-tools', tool_response: bigLog() };
      expect(compressed(data, { OMC_COMPRESS_OUTPUT: '1' }).updatedToolOutput, tool_name).toBeUndefined();
      const named = compressed(data, { OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: tool_name });
      expect(named.updatedToolOutput, tool_name).toEqual(expect.stringContaining('[omc-compressed: '));
    }
  });

  it('masks but does not cut an object result of a default tool whose shape is not known', () => {
    const out = compressed({ tool_name: 'Grep', tool_response: { content: bigLog() } }, { OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: 'Grep' });
    expect(out.updatedToolOutput).toEqual({ content: expect.any(String) });
    expect(out.updatedToolOutput.content).not.toContain(KEY);
    expect(out.updatedToolOutput.content).not.toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.content).toContain('ERROR: connection refused on port 5432');
  });

  it('keeps an object result of a default tool whose shape is not known when masking changed nothing', () => {
    const plain = bigLog().replace(`ANTHROPIC_API_KEY=${KEY}`, 'no credential here');
    const out = compressed({ tool_name: 'Grep', tool_response: { content: plain } }, { OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: 'Grep' });
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('compresses an MCP tool only when OMC_COMPRESS_TOOLS names it', () => {
    const data = { tool_name: 'mcp__srv__search', tool_response: bigLog() };
    expect(compressed(data, { OMC_COMPRESS_OUTPUT: '1' }).updatedToolOutput).toBeUndefined();
    const named = compressed(data, { OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: 'mcp__srv__search' });
    expect(named.updatedToolOutput).toEqual(expect.stringContaining('[omc-compressed: '));
  });
});

describe('composeToolOutput: an MCP result in content blocks', () => {
  const image = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  const mcpOn = { OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: 'mcp__srv__search' };
  type Block = { type: string; text?: string };

  it('cuts each text block of an array, and keeps the array and the other blocks', () => {
    const out = compressed({ tool_name: 'mcp__srv__search', session_id: 'sess-mcp-array', tool_response: [{ type: 'text', text: bigLog() }, image] }, mcpOn);
    const blocks = out.updatedToolOutput as Block[];

    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe('text');
    expect(blocks[0].text).toContain('[omc-compressed: ');
    expect(bytes(blocks[0].text!)).toBeLessThan(bytes(bigLog()));
    expect(blocks[1]).toEqual(image);
    expect(out.savings).toHaveLength(1);
  });

  it('cuts the content list of an object result, and returns the cut blocks', () => {
    const out = compressed({ tool_name: 'mcp__srv__search', session_id: 'sess-mcp-content', tool_response: { content: [{ type: 'text', text: bigLog() }, image] } }, mcpOn);
    const blocks = out.updatedToolOutput as Block[];

    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks[0].text).toContain('[omc-compressed: ');
    expect(blocks[1]).toEqual(image);
  });

  it('keeps a block list whose texts are short as it is', () => {
    const out = compressed({ tool_name: 'mcp__srv__search', session_id: 'sess-mcp-small', tool_response: [{ type: 'text', text: 'short' }, image] }, mcpOn);

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
  });

  it('counts the cut block in shadow mode and replaces nothing', () => {
    const out = compressed({ tool_name: 'mcp__srv__search', session_id: 'sess-mcp-shadow', tool_response: [{ type: 'text', text: bigLog() }] }, { OMC_COMPRESS_OUTPUT: 'shadow', OMC_COMPRESS_TOOLS: 'mcp__srv__search' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toHaveLength(1);
  });
});

describe('composeToolOutput: a computer-use result whose element tree is cut', () => {
  it('keeps the tree cut and its focused row, and does not compress the result again', () => {
    const tool = 'mcp__cua__get_window_state';
    // The focused row is past the first lines and before the last ones, which the compression would drop.
    const rows = Array.from({ length: 700 }, (_, i) => `[${i}] AXButton "${'x'.repeat(40)} ${i}"`);
    rows[350] = '[350] AXTextField "name" focused';
    const composed = compressed(
      { tool_name: tool, session_id: 'sess-tree', tool_response: { content: [{ type: 'text', text: rows.join('\n') }] } },
      { OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: tool },
    );
    expect(composed.updatedToolOutput[0].text).toContain('[tree trimmed:');
    expect(composed.updatedToolOutput[0].text).toContain(rows[350]);
    expect(composed.savings).toEqual([]);
  });

  // A credential in the focused row: the replacement holds it masked, with the redaction switch on or off.
  const keyTool = 'mcp__cua__get_window_state';
  const keyTree = (count: number, focusAt: number) =>
    Array.from({ length: count }, (_, i) =>
      i === focusAt ? `[${i}] AXTextField "ANTHROPIC_API_KEY=${KEY}" focused` : `[${i}] AXButton "${'x'.repeat(40)} ${i}"`,
    ).join('\n');
  const keyResponse = (text: string) => ({ content: [{ type: 'text', text }] });

  it.each(['0', '1'])('masks a large tree with a credential in its focused row (OMC_REDACT_TOOL_OUTPUT=%s)', (redact) => {
    const composed = compressed(
      { tool_name: keyTool, session_id: `sess-tree-key-${redact}`, tool_response: keyResponse(keyTree(700, 350)) },
      { OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: keyTool, OMC_REDACT_TOOL_OUTPUT: redact },
    );
    const text = composed.updatedToolOutput[0].text as string;
    expect(text).toContain('[tree trimmed:');
    expect(text).toMatch(/\[350\] AXTextField .*focused/);
    expect(text).not.toContain(KEY);
    expect(composed.savings).toEqual([]);
  });

  it('masks a large tree in shadow mode with the redaction switch off', () => {
    const composed = compressed(
      { tool_name: keyTool, session_id: 'sess-tree-key-shadow', tool_response: keyResponse(keyTree(700, 350)) },
      { OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: 'shadow', OMC_COMPRESS_TOOLS: keyTool },
    );
    expect(composed.updatedToolOutput[0].text).toContain('[tree trimmed:');
    expect(composed.updatedToolOutput[0].text).not.toContain(KEY);
  });

  it('masks a small tree with a credential and does not compress it, with the switch on and the redaction switch off', () => {
    const composed = compressed(
      { tool_name: keyTool, session_id: 'sess-tree-small-key', tool_response: keyResponse(keyTree(120, 60)) },
      { OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: keyTool },
    );
    expect(composed.updatedToolOutput[0].text).not.toContain(KEY);
    expect(composed.updatedToolOutput[0].text).toMatch(/\[60\] AXTextField .*focused/);
    expect(composed.savings).toEqual([]);
  });

  it('leaves a small tree without a credential unchanged, with the switch on', () => {
    const composed = compressed(
      { tool_name: keyTool, session_id: 'sess-tree-small-plain', tool_response: keyResponse(keyTree(120, 60).replace(KEY, 'plain')) },
      { OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: '1', OMC_COMPRESS_TOOLS: keyTool },
    );
    expect(composed.updatedToolOutput).toBeUndefined();
    expect(composed.savings).toEqual([]);
  });
});

describe('composeToolOutput: a stored secret literal in a computer-use tree, without OMC_COMPRESS_TOOLS', () => {
  const LIT = 'stored-literal-7f3a9c2e';

  it.each(['shadow', '1'])('masks a credential and the literal in the focused row (OMC_COMPRESS_OUTPUT=%s)', (mode) => {
    const rows = Array.from({ length: 700 }, (_, i) => (i === 350 ? `[350] AXTextField "${KEY} ${LIT}" focused` : `[${i}] AXButton "${'x'.repeat(40)} ${i}"`));
    const out = withEnv({ OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: mode }, () =>
      composeToolOutput(
        { tool_name: 'mcp__cua__get_window_state', session_id: `sess-lit-tree-${mode}`, tool_response: { content: [{ type: 'text', text: rows.join('\n') }] } },
        '',
        { stateRoot, literals: [LIT] },
      ),
    );
    const text = out.updatedToolOutput[0].text as string;
    expect(text).toContain('[tree trimmed:');
    expect(text).toMatch(/\[350\] AXTextField .*focused/);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(LIT);
  });
});

describe('the hook process', () => {
  it('writes one saving row per compressed call and no replacement in shadow mode', () => {
    const out = runHook({ tool_name: 'Bash', session_id: 'hook-shadow', agent_id: 'a1', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_STATE_DIR: stateDir, OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(out.hookSpecificOutput?.updatedToolOutput).toBeUndefined();

    const rows = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.session === 'hook-shadow')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ session: 'hook-shadow', agent: 'a1', tool: 'Bash', kind: 'filter', rule: 'js-test', shadow: true });
    expect(typeof rows.at(-1).ts).toBe('string');
  });

  it('writes the filter id as the rule of the saving row', () => {
    runHook({ tool_name: 'Bash', session_id: 'hook-rule', tool_input: { command: 'git status' }, tool_response: bashResult(gitStatusOutput()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    const rows = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.session === 'hook-rule')).toEqual([expect.objectContaining({ kind: 'filter', rule: 'git-status' })]);
  });

  it('replaces stdout with the switch on and writes no row when the switch is off', () => {
    const on = runHook({ tool_name: 'Bash', session_id: 'hook-on', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: '1' });
    expect(bytes(on.hookSpecificOutput.updatedToolOutput.stdout)).toBeLessThanOrEqual(9 * 1024);

    const rows = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.session === 'hook-on' && row.shadow === false)).toHaveLength(1);

    const before = existsSync(savingsPath()) ? readFileSync(savingsPath(), 'utf8') : '';
    const off = runHook({ tool_name: 'Bash', session_id: 'hook-off', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: '0' });
    expect(off.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
    expect(existsSync(savingsPath()) ? readFileSync(savingsPath(), 'utf8') : '').toBe(before);
  });

  it.each(['true', '0', 'on', 'SHADOW'])('leaves the result unchanged and writes no row for OMC_COMPRESS_OUTPUT=%s', (value) => {
    const session = `hook-value-${value}`;
    const out = runHook({ tool_name: 'Bash', session_id: session, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: value });

    expect(out.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
    const rows = existsSync(savingsPath()) ? readFileSync(savingsPath(), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    expect(rows.filter((row) => row.session === session)).toHaveLength(0);
  });

  it('drops rows older than 30 days when the log is pruned', () => {
    mkdirSync(join(stateRoot, 'state', 'compress'), { recursive: true });
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    const recent = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    writeFileSync(savingsPath(), [
      JSON.stringify({ ts: old, session: 'old', agent: null, tool: 'Bash', kind: 'log', rule: null, before: 60000, after: 3000, shadow: true }),
      JSON.stringify({ ts: recent, session: 'recent', agent: null, tool: 'Bash', kind: 'log', rule: null, before: 60000, after: 3000, shadow: true }),
      '',
    ].join('\n'));

    rmSync(`${savingsPath()}.pruned`, { force: true });
    runHook({ tool_name: 'Bash', session_id: 'hook-retention', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    const sessions = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line).session);
    expect(sessions).not.toContain('old');
    expect(sessions).toContain('recent');
    expect(sessions).toContain('hook-retention');
  });

  it('prunes the log at most once a day', () => {
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    appendFileSync(savingsPath(), JSON.stringify({ ts: old, session: 'old-again', agent: null, tool: 'Bash', kind: 'log', rule: null, before: 60000, after: 3000, shadow: true }) + '\n');

    runHook({ tool_name: 'Bash', session_id: 'hook-same-day', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    const sessions = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line).session);
    expect(sessions).toContain('old-again');
    expect(sessions).toContain('hook-same-day');
  });

  it('prunes the log again once the stamp is more than a day old', () => {
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    appendFileSync(savingsPath(), JSON.stringify({ ts: old, session: 'old-stale', agent: null, tool: 'Bash', kind: 'log', rule: null, before: 60000, after: 3000, shadow: true }) + '\n');
    const stamp = `${savingsPath()}.pruned`;
    writeFileSync(stamp, '');
    const dayAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(stamp, dayAgo, dayAgo);

    runHook({ tool_name: 'Bash', session_id: 'hook-stale-stamp', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    const sessions = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line).session);
    expect(sessions).not.toContain('old-stale');
    expect(sessions).toContain('hook-stale-stamp');
  });

  it('removes the stored originals of sessions idle for 30 days, with the old rows', () => {
    const idle = join(stateRoot, 'state', 'compress', 'sess-idle');
    mkdirSync(idle, { recursive: true });
    writeFileSync(join(idle, 'abc123def456.txt'), 'old original');
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    utimesSync(idle, old, old);
    rmSync(`${savingsPath()}.pruned`, { force: true });

    runHook({ tool_name: 'Bash', session_id: 'hook-idle', tool_input: VITEST, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    expect(existsSync(idle)).toBe(false);
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-store'))).toBe(true);
  });
});

describe('composeToolOutput: a stored secret literal in a compressed result', () => {
  // A value outside every secret pattern: only the literal masks it. It sits in the head, the middle and the tail of the log.
  const PLAIN = 'zaq-plain-4411';
  const plainLog = () => {
    const lines = Array.from({ length: 700 }, (_, i) => `✓ src/module-${i}.test.ts (3 tests) ${'x'.repeat(80)}`);
    lines[0] = `token ${PLAIN} at the start`;
    lines[300] = `middle ${PLAIN}`;
    lines[699] = `summary ${PLAIN}`;
    return lines.join('\n');
  };
  const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]));

  it('answers the cut without the stored value, and keeps the original and the index row masked', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-compress-index-'));
    process.env.OMC_OUTPUT_INDEX = '1';
    try {
      const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
        composeToolOutput({ tool_name: 'Bash', session_id: 'sess-plain', tool_input: VITEST, tool_response: bashResult(plainLog()) }, '', { stateRoot: root, literals: [PLAIN] }),
      );
      expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
      expect(out.updatedToolOutput.stdout).not.toContain(PLAIN);
      const dir = join(root, 'state', 'compress', 'sess-plain');
      expect(readdirSync(dir).filter((name) => name.endsWith('.txt'))).toHaveLength(1);
      const files = filesUnder(root);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) expect(readFileSync(file).includes(PLAIN), file).toBe(false);
      expect(readFileSync(join(dir, readdirSync(dir).find((name) => name.endsWith('.txt')) as string), 'utf8')).toContain('[REDACTED]');
      expect(existsSync(join(root, 'state', 'fts', 'output.db'))).toBe(true);
    } finally {
      delete process.env.OMC_OUTPUT_INDEX;
      rmSync(root, { recursive: true, force: true });
    }
  });

});

describe('composeToolOutput: a stored secret literal in the shadow and on modes, and a failed masking', () => {
  const LIT = 'stored-literal-7f3a9c2e';
  const MASK_NOTICE = '[REDACT] masking failed';
  const withLiteral = (data: Record<string, unknown>, env: Record<string, string>) =>
    withEnv(env, () => composeToolOutput(data, '', { stateRoot, literals: [LIT] }));
  const literalStdout = bigLog().replace('ERROR: connection refused on port 5432', `ERROR: ${LIT} refused on port 5432`);
  const failingResponse = () => {
    const response = {};
    Object.defineProperty(response, 'stdout', { enumerable: true, get() { throw new Error('boom'); } });
    return response;
  };

  it.each(['shadow', '1'])('masks a credential and the literal in a computer-use tree (OMC_COMPRESS_OUTPUT=%s)', (mode) => {
    const rows = Array.from({ length: 700 }, (_, i) => (i === 350 ? `[350] AXTextField "${KEY} ${LIT}" focused` : `[${i}] AXButton "${'x'.repeat(40)} ${i}"`));
    const out = withLiteral(
      { tool_name: 'mcp__cua__get_window_state', session_id: `sess-lit-tree-${mode}`, tool_response: { content: [{ type: 'text', text: rows.join('\n') }] } },
      { OMC_COMPUTER: '1', OMC_COMPRESS_OUTPUT: mode },
    );
    const text = out.updatedToolOutput[0].text as string;
    expect(text).toContain('[tree trimmed:');
    expect(text).toMatch(/\[350\] AXTextField .*focused/);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(LIT);
  });

  it('replaces the Bash stdout with the stored literal masked and keeps the credential-pattern value, in shadow mode without OMC_REDACT_TOOL_OUTPUT', () => {
    const out = withLiteral({ tool_name: 'Bash', session_id: 'sess-lit-shadow', tool_response: bashResult(literalStdout) }, { OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(out.updatedToolOutput.stdout).toContain('ERROR:');
    expect(out.updatedToolOutput.stdout).not.toContain(LIT);
    // The credential pattern is masked only with OMC_REDACT_TOOL_OUTPUT=1, so its value is published as the host sent it.
    expect(out.updatedToolOutput.stdout).toContain(KEY);
  });

  it('stores the masked original and replaces the stdout in on mode, with neither the literal nor the credential', () => {
    const session = 'sess-lit-on';
    const out = withLiteral({ tool_name: 'Bash', session_id: session, tool_input: VITEST, tool_response: bashResult(literalStdout) }, { OMC_COMPRESS_OUTPUT: '1' });
    const replacement = JSON.stringify(out.updatedToolOutput);
    expect(replacement).not.toContain(LIT);
    expect(replacement).not.toContain(KEY);
    const dir = join(stateRoot, 'state', 'compress', session);
    const originals = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8'));
    expect(originals.length).toBeGreaterThan(0);
    for (const original of originals) {
      expect(original).not.toContain(LIT);
      expect(original).not.toContain(KEY);
    }
  });

  it.each(['shadow', '1'])('replaces the result with the masking notice when masking fails with a stored literal (OMC_COMPRESS_OUTPUT=%s)', (mode) => {
    const out = withLiteral({ tool_name: 'Bash', tool_response: failingResponse() }, { OMC_COMPRESS_OUTPUT: mode });
    expect(out.updatedToolOutput).toBe(MASK_NOTICE);
    expect(out.message).toContain(MASK_NOTICE);
  });

  it('sets no replacement when masking fails with the compression alone and no stored literal', () => {
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () => composeToolOutput({ tool_name: 'Bash', tool_response: failingResponse() }, '', { stateRoot }));
    expect(out.updatedToolOutput).toBeUndefined();
  });
});

describe('composeToolOutput: the known filters keep the error lines and the inline size', () => {
  it('keeps every failing and summary line of a known test run, at the head, in the middle and at the tail', () => {
    const lines = Array.from({ length: 700 }, (_, i) => `✓ src/case-${i}.test.ts (3 tests) ${'x'.repeat(60)}`);
    lines[2] = 'FAIL src/a.test.ts > head failure';
    lines[350] = 'FAIL src/b.test.ts > middle failure';
    lines[697] = 'FAIL src/c.test.ts > tail failure';
    lines.push('      Tests  3 failed | 697 passed (700)');
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-keep', tool_input: VITEST, tool_response: bashResult(lines.join('\n')) }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput.stdout).toContain('FAIL src/a.test.ts > head failure');
    expect(out.updatedToolOutput.stdout).toContain('FAIL src/b.test.ts > middle failure');
    expect(out.updatedToolOutput.stdout).toContain('FAIL src/c.test.ts > tail failure');
    expect(out.updatedToolOutput.stdout).toContain('      Tests  3 failed | 697 passed (700)');
    expect(out.updatedToolOutput.stdout).not.toContain('handles the request path');
  });

  it('does not use a cut whose body is above the inline size, and stores nothing', () => {
    const passing = Array.from({ length: 400 }, (_, i) => `✓ src/case-${i}.test.ts (3 tests) ${'z'.repeat(80)}`);
    const failing = Array.from({ length: 300 }, (_, i) => `FAIL src/module-${i}.test.ts > an error case ${'y'.repeat(60)}`);
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-big-cut', tool_input: VITEST, tool_response: bashResult([...passing, ...failing].join('\n')) }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-big-cut'))).toBe(false);
  });

  it('does not use a filter result that loses an error line, and keeps the result whole', () => {
    // Also drops the passing lines, so the saving passes the size floor and only the error-line guard can refuse the cut.
    registerCommandFilter({
      id: 'z30-drops-errors',
      match: /^z30-drops-errors$/,
      apply: (text: string) => text.split('\n').filter((line) => !/error/i.test(line) && !line.startsWith('✓')).join('\n'),
      fixtures: [],
    });
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-invariant', tool_input: { command: 'z30-drops-errors' }, tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.savings).toEqual([]);
    expect(out.updatedToolOutput.stdout).toContain('ERROR: connection refused on port 5432');
    expect(out.updatedToolOutput.stdout).toContain('✓ src/module-0.test.ts');
    expect(out.updatedToolOutput.stdout).not.toContain('[omc-compressed: ');
  });

  it('lets a filter drop its own progress line whose crate name contains error, but not a lost program error line', () => {
    registerCommandFilter({
      id: 'z31-own-lines',
      match: /^z31-own-lines$/,
      apply: (text: string) => text.split('\n').filter((line) => !/^ {3}Compiling /.test(line) && !/^program error/.test(line)).join('\n'),
      isOwnLine: (line: string) => /^ {3}Compiling /.test(line),
      fixtures: [],
    });
    const progress = Array.from({ length: 300 }, (_, i) => `   Compiling error-crate-${i} v1.0.0 (${'p'.repeat(60)})`);
    const data = (stdout: string) => ({ tool_name: 'Bash', session_id: 'sess-own-lines', tool_input: { command: 'z31-own-lines' }, tool_response: bashResult(stdout) });

    const blocked = compressed(data([...progress, 'program error: boom', ''].join('\n')), { OMC_COMPRESS_OUTPUT: '1' });
    expect(blocked.updatedToolOutput).toBeUndefined();
    expect(blocked.savings).toEqual([]);

    const allowed = compressed(data([...progress, 'result line', ''].join('\n')), { OMC_COMPRESS_OUTPUT: '1' });
    expect(allowed.savings).toEqual([expect.objectContaining({ kind: 'filter', rule: 'z31-own-lines', shadow: false })]);
  });
});

describe('composeToolOutput: a Bash command wrapped by secret proxy keeps its filter', () => {
  it('cuts the output with the filter of the command the proxy runs', () => {
    const command = "omc secret proxy --names API_KEY -- bash -c 'git status'";
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-wrapped', tool_input: { command }, tool_response: bashResult(gitStatusOutput()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(out.savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'filter', rule: 'git-status', shadow: true })]);
  });
});

describe('the hook with an unreadable secret store', () => {
  it.each(['1', 'shadow'])('stores, indexes and references no original while the store cannot be read (OMC_COMPRESS_OUTPUT=%s)', (mode) => {
    const omcHome = mkdtempSync(join(tmpdir(), 'omc-compress-secrets-'));
    try {
      mkdirSync(join(omcHome, 'secrets'), { recursive: true });
      writeFileSync(join(omcHome, 'secrets', 'store.json'), 'not json');
      // Not a credential pattern, so only the stored literals could mask it, and the store that holds them cannot be read.
      const VALUE = 'plain-stored-value-4c1e9b';
      const session = `sess-broken-store-${mode}`;
      const stdout = bigLog().replace('ERROR: connection refused on port 5432', `ERROR: ${VALUE} refused on port 5432`);
      const out = runHook(
        { tool_name: 'Bash', session_id: session, tool_input: VITEST, tool_response: bashResult(stdout) },
        { OMC_HOME: omcHome, OMC_ENABLE_TOOLS: 'secrets', OMC_COMPRESS_OUTPUT: mode, OMC_OUTPUT_INDEX: '1' },
      );

      expect(out.hookSpecificOutput.additionalContext).toContain('[SECRETS] the secret store cannot be read');
      expect(JSON.stringify(out)).not.toContain('[omc-compressed: ');
      expect(JSON.stringify(out)).not.toContain('output_fetch');
      expect(existsSync(join(stateRoot, 'state', 'compress', session))).toBe(false);
      expect(existsSync(join(stateRoot, 'state', 'fts', 'output.db'))).toBe(false);
      const written = existsSync(stateRoot) ? (readdirSync(stateRoot, { recursive: true }) as string[]) : [];
      for (const name of written) {
        const file = join(stateRoot, name);
        if (statSync(file).isFile()) expect(readFileSync(file, 'utf8')).not.toContain(VALUE);
      }
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });
});
