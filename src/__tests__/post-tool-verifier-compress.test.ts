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

const HOOK_PATH = fileURLToPath(new URL('../../scripts/post-tool-verifier.mjs', import.meta.url));
const KEY = 'sk-ant-api03-a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const SWITCHES = ['OMC_COMPRESS_OUTPUT', 'OMC_COMPRESS_TOOLS', 'OMC_COMPUTER', 'OMC_REDACT_TOOL_OUTPUT'] as const;

// About 60 KB of distinct lines with an error line and a summary line; the key sits in the middle, where the cut drops it.
const bigLog = () => {
  const lines = Array.from({ length: 700 }, (_, i) => `${i} ${'x'.repeat(80)} ok`);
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
  Object.assign(process.env, env);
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
      OMC_REDACT_TOOL_OUTPUT: '',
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
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-1', agent_id: 'a1', tool_response: response }, { OMC_COMPRESS_OUTPUT: '1' });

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
    compressed({ tool_name: 'Bash', session_id: 'sess-store', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: '1' });
    const dir = join(stateRoot, 'state', 'compress', 'sess-store');
    const files = readdirSync(dir).filter((name) => name.endsWith('.txt'));

    expect(files).toHaveLength(1);
    const original = readFileSync(join(dir, files[0]), 'utf8');
    expect(original).not.toContain(KEY);
    expect(original).toContain('ERROR: connection refused on port 5432');
  });

  it('with the shadow switch changes nothing and counts the saving with the agent', () => {
    const out = compressed({ tool_name: 'Bash', session_id: 'sess-shadow', agent_id: 'a1', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toHaveLength(1);
    expect(out.savings[0]).toMatchObject({ agent: 'a1', tool: 'Bash', kind: 'log', shadow: true });
    expect(out.savings[0].before - out.savings[0].after).toBeGreaterThan(40_000);
  });

  it('returns no replacement and no saving without the switch', () => {
    const out = compressed({ tool_name: 'Bash', tool_response: bashResult(bigLog()) }, {});
    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.savings).toEqual([]);
  });

  it('keeps a Read result whatever the switch says', () => {
    const out = compressed({ tool_name: 'Read', tool_response: bigLog() }, { OMC_COMPRESS_OUTPUT: '1' });
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('keeps the masked result and the message when the original cannot be stored', () => {
    const blocker = join(stateDir, 'not-a-directory');
    writeFileSync(blocker, 'x');
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 's', tool_response: bashResult(bigLog()) }, 'message', { stateRoot: blocker }),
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
      composeToolOutput({ tool_name: 'Bash', session_id: 's', tool_response: bashResult(plain) }, 'message', { stateRoot: blocker }),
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
      composeToolOutput({ tool_name: 'Bash', session_id: session, tool_response: bashResult(text) }, '', { stateRoot, literals: [AWS_SECRET, LIT] }),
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

describe('composeToolOutput: a filtered result that is JSON', () => {
  it('stores the original and adds the marker, as for any other filtered kind', () => {
    const stdout = goTestJson();
    const data = { tool_name: 'Bash', session_id: 'sess-filter-json', tool_input: { command: 'go test -v ./...' }, tool_response: bashResult(stdout) };
    const out = compressed(data, { OMC_COMPRESS_OUTPUT: '1' });

    expect(out.updatedToolOutput.stdout.startsWith('[{"id":0,')).toBe(true);
    expect(out.updatedToolOutput.stdout).toContain('kind=json');
    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.savings).toEqual([expect.objectContaining({ tool: 'Bash', kind: 'json', rule: 'go-test', shadow: false })]);
    const dir = join(stateRoot, 'state', 'compress', 'sess-filter-json');
    const files = readdirSync(dir).filter((name) => name.endsWith('.txt'));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]), 'utf8')).toBe(stdout);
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
    const response = bashResult(bigJson());
    const shadow = compressed({ tool_name: 'Bash', session_id: 'sess-parity', tool_response: response }, { OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-parity'))).toBe(false);
    const on = compressed({ tool_name: 'Bash', session_id: 'sess-parity', tool_response: response }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(shadow.savings).toHaveLength(1);
    expect(shadow.savings[0]).toMatchObject({ kind: 'json', shadow: true });
    expect(on.savings[0]).toMatchObject({ kind: 'json', shadow: false });
    expect(shadow.savings[0].after).toBe(on.savings[0].after);
  });

  it('counts a log cut with the marker the on mode adds', () => {
    const response = bashResult(bigLog());
    const shadow = compressed({ tool_name: 'Bash', session_id: 'sess-parity-log', tool_response: response }, { OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-parity-log'))).toBe(false);
    const on = compressed({ tool_name: 'Bash', session_id: 'sess-parity-log', tool_response: response }, { OMC_COMPRESS_OUTPUT: '1' });

    expect(shadow.savings[0]).toMatchObject({ kind: 'log', shadow: true });
    expect(shadow.savings[0].after).toBe(on.savings[0].after);
  });
});

describe('composeToolOutput: masking and content rules with the cut', () => {
  it('cuts the masked text, so a key in a kept tail line is not in the replacement', () => {
    const text = bigLog().replace('3 failed, 997 passed in 41.2s', `ANTHROPIC_API_KEY=${KEY}`);
    const out = compressed(
      { tool_name: 'Bash', session_id: 'sess-mask-tail', tool_response: bashResult(text) },
      { OMC_COMPRESS_OUTPUT: '1', OMC_REDACT_TOOL_OUTPUT: '1' },
    );

    expect(out.updatedToolOutput.stdout).toContain('[omc-compressed: ');
    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
  });

  it('keeps the masking replacement when the original cannot be stored', () => {
    const blocker = join(stateDir, 'blocked-state-root');
    writeFileSync(blocker, 'x');
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1', OMC_REDACT_TOOL_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 'sess-mask-store', tool_response: bashResult(bigLog()) }, '', { stateRoot: blocker }),
    );

    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
    expect(out.updatedToolOutput.stdout).not.toContain('[omc-compressed: ');
  });

  it('writes a budget row when the withheld text replaces the result with the compression alone', () => {
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 'sess-budget', tool_response: bashResult(bigLog()) }, '', { stateRoot, budgetMs: 0 }),
    );
    expect(out.updatedToolOutput.stdout).toBe('[output withheld: not scanned]');
    expect(out.rows).toEqual([expect.objectContaining({ tool_name: 'Bash', reason: 'budget' })]);
  });

  it('keeps the content rules text in the message with the switch on', () => {
    const out = withEnv({ OMC_COMPRESS_OUTPUT: '1' }, () =>
      composeToolOutput({ tool_name: 'Bash', session_id: 'sess-rules', tool_response: bashResult(bigLog()) }, 'message', {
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
    const out = runHook({ tool_name: 'Bash', session_id: 'hook-shadow', agent_id: 'a1', tool_input: { command: 'cat big.log' }, tool_response: bashResult(bigLog()) }, { OMC_STATE_DIR: stateDir, OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(out.hookSpecificOutput?.updatedToolOutput).toBeUndefined();

    const rows = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.session === 'hook-shadow')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ session: 'hook-shadow', agent: 'a1', tool: 'Bash', kind: 'log', rule: null, shadow: true });
    expect(typeof rows.at(-1).ts).toBe('string');
  });

  it('writes the filter id as the rule of the saving row', () => {
    runHook({ tool_name: 'Bash', session_id: 'hook-rule', tool_input: { command: 'git status' }, tool_response: bashResult(gitStatusOutput()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    const rows = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.session === 'hook-rule')).toEqual([expect.objectContaining({ kind: 'filter', rule: 'git-status' })]);
  });

  it('replaces stdout with the switch on and writes no row when the switch is off', () => {
    const on = runHook({ tool_name: 'Bash', session_id: 'hook-on', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: '1' });
    expect(bytes(on.hookSpecificOutput.updatedToolOutput.stdout)).toBeLessThanOrEqual(9 * 1024);

    const rows = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.session === 'hook-on' && row.shadow === false)).toHaveLength(1);

    const before = existsSync(savingsPath()) ? readFileSync(savingsPath(), 'utf8') : '';
    const off = runHook({ tool_name: 'Bash', session_id: 'hook-off', tool_response: bashResult(bigLog()) });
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
    runHook({ tool_name: 'Bash', session_id: 'hook-retention', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    const sessions = readFileSync(savingsPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line).session);
    expect(sessions).not.toContain('old');
    expect(sessions).toContain('recent');
    expect(sessions).toContain('hook-retention');
  });

  it('prunes the log at most once a day', () => {
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    appendFileSync(savingsPath(), JSON.stringify({ ts: old, session: 'old-again', agent: null, tool: 'Bash', kind: 'log', rule: null, before: 60000, after: 3000, shadow: true }) + '\n');

    runHook({ tool_name: 'Bash', session_id: 'hook-same-day', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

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

    runHook({ tool_name: 'Bash', session_id: 'hook-stale-stamp', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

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

    runHook({ tool_name: 'Bash', session_id: 'hook-idle', tool_response: bashResult(bigLog()) }, { OMC_COMPRESS_OUTPUT: 'shadow' });

    expect(existsSync(idle)).toBe(false);
    expect(existsSync(join(stateRoot, 'state', 'compress', 'sess-store'))).toBe(true);
  });

  it('prunes the request originals under the home directory in a run that writes no row', () => {
    const dir = join(home, '.omc', 'state', 'compress');
    const old = join(dir, 'sess-old-request');
    const fresh = join(dir, 'sess-fresh-request');
    mkdirSync(old, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(old, 'abc123def456.txt'), 'old original');
    writeFileSync(join(fresh, 'abc123def456.txt'), 'fresh original');
    const then = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    utimesSync(old, then, then);
    rmSync(`${dir}.pruned`, { force: true });

    runHook({ tool_name: 'Bash', session_id: 'hook-home-prune', tool_response: bashResult('ok') });

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe('composeToolOutput: a stored secret literal in a compressed result', () => {
  // A value outside every secret pattern: only the literal masks it. It sits in the head, the middle and the tail of the log.
  const PLAIN = 'zaq-plain-4411';
  const plainLog = () => {
    const lines = Array.from({ length: 700 }, (_, i) => `${i} ${'x'.repeat(80)} ok`);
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
        composeToolOutput({ tool_name: 'Bash', session_id: 'sess-plain', tool_response: bashResult(plainLog()) }, '', { stateRoot: root, literals: [PLAIN] }),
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

  it('replaces the Bash stdout with its masked text in shadow mode when a literal is stored', () => {
    const out = withLiteral({ tool_name: 'Bash', session_id: 'sess-lit-shadow', tool_response: bashResult(literalStdout) }, { OMC_COMPRESS_OUTPUT: 'shadow' });
    expect(out.updatedToolOutput.stdout).toContain('ERROR:');
    expect(out.updatedToolOutput.stdout).not.toContain(LIT);
    expect(out.updatedToolOutput.stdout).not.toContain(KEY);
  });

  it('stores the masked original and replaces the stdout in on mode, with neither the literal nor the credential', () => {
    const session = 'sess-lit-on';
    const out = withLiteral({ tool_name: 'Bash', session_id: session, tool_response: bashResult(literalStdout) }, { OMC_COMPRESS_OUTPUT: '1' });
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
        { tool_name: 'Bash', session_id: session, tool_response: bashResult(stdout) },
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
