/**
 * Masking of tool results in the PostToolUse hook (OMC_REDACT_TOOL_OUTPUT=1): redactToolResponse keeps the shape of the
 * result, composeToolOutput returns the replacement only when something changed, and a budget that runs out withholds the
 * part it did not scan.
 */

import { describe, expect, it, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { NO_REPLACE, WITHHELD_MARKER, appendRedactRows, redactToolResponse, withheldToolResponse } from '../../scripts/lib/tool-output-redact.mjs';

// Masking throws on a text that holds the marker: the failure path of composeToolOutput (a masking that runs out of stack).
vi.mock('../../scripts/lib/jev-mask.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    maskHighConfidenceSecrets: (text, options) => {
      if (String(text).includes('MASK-FAILS')) throw new RangeError('Maximum call stack size exceeded');
      return actual.maskHighConfidenceSecrets(text, options);
    },
  };
});

const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const GITHUB_TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyz'}`;
const SCRIPT_PATH = join(process.cwd(), 'scripts', 'post-tool-verifier.mjs');

const withSwitch = (value, fn) => {
  const previous = process.env.OMC_REDACT_TOOL_OUTPUT;
  if (value === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT;
  else process.env.OMC_REDACT_TOOL_OUTPUT = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT;
    else process.env.OMC_REDACT_TOOL_OUTPUT = previous;
  }
};

const bashResult = (stdout) => ({ stdout, stderr: '', interrupted: false, isImage: false });

// A result of about 1.5 MB whose secret sits in its second half.
const largeOutputWithSecret = () => {
  const lines = Array.from({ length: 49_000 }, () => 'benign line of ordinary output\n');
  lines[30_000] = `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\n`;
  return lines.join('');
};

afterEach(() => {
  NO_REPLACE.delete('Bash');
});

describe('composeToolOutput: the replacement of a Bash result', () => {
  it('replaces the result with the same four keys when the switch is on', () => {
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\nok`) }));
    expect(Object.keys(out.updatedToolOutput).sort()).toEqual(['interrupted', 'isImage', 'stderr', 'stdout']);
    expect(out.updatedToolOutput.stdout).not.toContain(AWS_SECRET);
    expect(out.updatedToolOutput.stdout).toContain('ok');
  });

  it('returns no replacement when the switch and the compression are off', () => {
    // With the compression on (its default), a Bash result is masked by its credential patterns whatever the switch says; this case is the switch alone.
    const previous = process.env.OMC_COMPRESS_OUTPUT;
    process.env.OMC_COMPRESS_OUTPUT = '0';
    let out;
    try {
      out = withSwitch('0', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`) }));
    } finally {
      if (previous === undefined) delete process.env.OMC_COMPRESS_OUTPUT;
      else process.env.OMC_COMPRESS_OUTPUT = previous;
    }
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('keeps the output as the host sent it when the variable is not set (masking is off by default)', () => {
    const out = withSwitch(undefined, () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`) }));
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('returns no replacement for a result without a secret', () => {
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult('ok') }));
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('keeps the result of a Read of a TypeScript file', () => {
    const text = 'export const cfg = {\n  token: string;\n};\nconst maxTokens = 4096;\n';
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Read', tool_response: { type: 'text', file: { content: text } } }));
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('keeps the data of an image and every string of an object with isImage true', () => {
    const image = { type: 'image', data: `AKIAIOSFODNN7EXAMPLE${'A'.repeat(20)}` };
    const onlyImage = withSwitch('1', () => composeToolOutput({ tool_name: 'Read', tool_response: image }));
    expect(onlyImage.updatedToolOutput).toBeUndefined();
    const flagged = { isImage: true, stdout: `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}` };
    expect(redactToolResponse('Bash', flagged).value).toEqual(flagged);
  });

  it('masks the token in grep-style output and keeps the other lines', () => {
    const grepOut = `src/a.ts:3:const token = '${GITHUB_TOKEN}';\nsrc/b.ts:1:token\n`;
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(grepOut) }));
    expect(out.updatedToolOutput.stdout).not.toContain(GITHUB_TOKEN);
    expect(out.updatedToolOutput.stdout).toContain('src/b.ts:1:token');
  });
});

describe('composeToolOutput: the replacement of an MCP result', () => {
  it('replaces it with the masked array of content blocks', () => {
    const response = { content: [{ type: 'text', text: `found ${GITHUB_TOKEN} in src` }] };
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'mcp__plugin_oh-my-claudecode_t__ast_grep_search', tool_response: response }));
    expect(Array.isArray(out.updatedToolOutput)).toBe(true);
    expect(out.updatedToolOutput[0].type).toBe('text');
    expect(out.updatedToolOutput[0].text).not.toContain(GITHUB_TOKEN);
    expect(out.updatedToolOutput[0].text).toContain('in src');
  });
});

describe('composeToolOutput: a stored value is masked whatever the switch says', () => {
  it.each([['unset', undefined], ['empty', ''], ['0', '0']])('replaces the stored value in a Bash result when the switch is %s', (_name, value) => {
    const out = withSwitch(value, () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult('token=stored-value-7 ok') }, '', { literals: ['stored-value-7'] }));
    expect(out.updatedToolOutput.stdout).toBe('token=[REDACTED] ok');
  });
});

describe('composeToolOutput: without the masking switch a stored literal alone builds the replacement', () => {
  const withCompression = (value, fn) => {
    const previous = process.env.OMC_COMPRESS_OUTPUT;
    if (value === undefined) delete process.env.OMC_COMPRESS_OUTPUT;
    else process.env.OMC_COMPRESS_OUTPUT = value;
    try {
      return fn();
    } finally {
      if (previous === undefined) delete process.env.OMC_COMPRESS_OUTPUT;
      else process.env.OMC_COMPRESS_OUTPUT = previous;
    }
  };

  it.each([['unset', undefined], ['shadow', 'shadow']])('does not publish a credential pattern that is not a stored literal (compression %s)', (_name, compression) => {
    const out = withCompression(compression, () => withSwitch(undefined, () => composeToolOutput(
      { tool_name: 'Bash', tool_response: bashResult(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`) },
      '',
      { literals: ['stored-value-7'] },
    )));
    expect(out.updatedToolOutput).toBeUndefined();
  });

  it('replaces only the stored literal and leaves a credential pattern as the host sent it', () => {
    const stdout = `token=stored-value-7 ok\nAWS_SECRET_ACCESS_KEY=${AWS_SECRET}`;
    const out = withCompression(undefined, () => withSwitch(undefined, () => composeToolOutput(
      { tool_name: 'Bash', tool_response: bashResult(stdout) },
      '',
      { literals: ['stored-value-7'] },
    )));
    expect(out.updatedToolOutput.stdout).toBe(`token=[REDACTED] ok\nAWS_SECRET_ACCESS_KEY=${AWS_SECRET}`);
  });
});

describe('composeToolOutput: the message, the notices and the log rows', () => {
  it('masks a secret in the message when the switch is on', () => {
    const message = `note\nAWS_SECRET_ACCESS_KEY=${AWS_SECRET}`;
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult('ok') }, message));
    expect(out.message).toBe('note\nAWS_SECRET_ACCESS_KEY=***');
  });

  it('masks the union of a stored literal and a credential pattern in the message when redaction is on', () => {
    const out = withSwitch('1', () => composeToolOutput(
      { tool_name: 'Bash', tool_response: bashResult('ok') },
      'note: run curl --password=private-alphabetic-value',
      { literals: ['pass'] },
    ));
    expect(out.message).not.toContain('private-alphabetic-value');
  });

  it('leaves the message as it is when the switch is off', () => {
    const message = `hint: AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`;
    const out = withSwitch('0', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult('ok') }, message));
    expect(out.message).toBe(message);
  });

  it('replaces the result with the masking notice when the result cannot be read, and adds the notice to the message', () => {
    const response = {};
    Object.defineProperty(response, 'stdout', { enumerable: true, get() { throw new Error('boom'); } });
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: response }, 'note'));
    expect(out.updatedToolOutput).toBe('[REDACT] masking failed');
    expect(out.message).toBe('note | [REDACT] masking failed');
  });

  it('replaces every text value of a result whose masking throws, keeps its keys and types, and keeps the secret out', () => {
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(`MASK-FAILS AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`) }, ''));
    expect(Object.keys(out.updatedToolOutput).sort()).toEqual(['interrupted', 'isImage', 'stderr', 'stdout']);
    expect(out.updatedToolOutput.stdout).toBe('[REDACT] masking failed');
    expect(JSON.stringify(out.updatedToolOutput)).not.toContain(AWS_SECRET);
  });

  it('replaces the message with the masking notice alone when masking the message throws', () => {
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult('ok') }, `MASK-FAILS AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`));
    expect(out.message).toBe('[REDACT] masking failed');
  });

  it('leaves a tool the host rejects as replacement unchanged, with its notice and a log row', () => {
    NO_REPLACE.add('Bash');
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`) }, ''));
    expect(out.updatedToolOutput).toBeUndefined();
    expect(out.message).toBe('[REDACT] Bash output contains a credential pattern and could not be masked');
    expect(out.rows).toEqual([{ tool_name: 'Bash', size: expect.any(Number), reason: 'no-replace' }]);
  });

  it('withholds the part not scanned when the budget is spent, and logs its size as budget', () => {
    const stdout = 'benign\n'.repeat(100);
    const out = withSwitch('1', () => composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(stdout) }, '', { budgetMs: 0 }));
    expect(out.updatedToolOutput.stdout).toBe(WITHHELD_MARKER);
    expect(out.rows).toEqual([{ tool_name: 'Bash', size: stdout.length, reason: 'budget' }]);
  });
});

const NOTICE = '[REDACT] masking failed';

describe('withheldToolResponse: the replacement keeps the keys and only the short identifiers of the result shape', () => {
  it('keeps a Grep mode and an Agent status, and replaces the text under the other keys', () => {
    expect(withheldToolResponse('Grep', { mode: 'content', content: 'AWS_SECRET_ACCESS_KEY=abc' }, NOTICE)).toEqual({ mode: 'content', content: NOTICE });
    expect(withheldToolResponse('Agent', { status: 'completed', result: 'token ghp_x' }, NOTICE)).toEqual({ status: 'completed', result: NOTICE });
  });

  it('keeps a block type that is a short identifier, and replaces its text', () => {
    expect(withheldToolResponse('Bash', { type: 'text', text: 'secret' }, NOTICE)).toEqual({ type: 'text', text: NOTICE });
  });

  it('replaces a type, a mode or a status that is not a short identifier', () => {
    expect(withheldToolResponse('Bash', { type: 'postgres://u:pw@h' }, NOTICE)).toEqual({ type: NOTICE });
    expect(withheldToolResponse('Grep', { mode: 'content with spaces' }, NOTICE)).toEqual({ mode: NOTICE });
    expect(withheldToolResponse('Agent', { status: 'x'.repeat(41) }, NOTICE)).toEqual({ status: NOTICE });
  });

  it('keeps a short identifier of 40 characters at most, and an empty text', () => {
    expect(withheldToolResponse('Agent', { status: 'x'.repeat(40), stdout: '' }, NOTICE)).toEqual({ status: 'x'.repeat(40), stdout: '' });
  });

  it('replaces the text of a type inside an array and inside an object of an array', () => {
    expect(withheldToolResponse('Bash', { rows: [{ type: ['AWS_SECRET_ACCESS_KEY=abc'] }] }, NOTICE)).toEqual({ rows: [{ type: [NOTICE] }] });
  });
});

describe('composeToolOutput: a masking failure of a Grep or an Agent result keeps its mode or status', () => {
  it.each([
    ['Grep', { mode: 'content', content: `MASK-FAILS AWS_SECRET_ACCESS_KEY=${AWS_SECRET}` }, { mode: 'content', content: NOTICE }],
    ['Agent', { status: 'completed', result: `MASK-FAILS AWS_SECRET_ACCESS_KEY=${AWS_SECRET}` }, { status: 'completed', result: NOTICE }],
  ])('replaces the result of a %s tool and keeps its shape value', (tool, response, expected) => {
    const out = withSwitch('1', () => composeToolOutput({ tool_name: tool, tool_response: response }, ''));
    expect(out.updatedToolOutput).toEqual(expected);
    expect(JSON.stringify(out.updatedToolOutput)).not.toContain(AWS_SECRET);
  });
});

describe('redactToolResponse', () => {
  it('masks the union of a stored literal and a credential pattern on the original text', () => {
    const out = redactToolResponse('Bash', bashResult('curl --password=private-alphabetic-value'), { literals: ['pass'] });
    expect(out.value.stdout).toBe('curl --[REDACTED]word=***');
    expect(out.value.stdout).not.toContain('private-alphabetic-value');
  });

  it('withholds every string when the budget is already spent, and counts the characters', () => {
    const text = 'line one\nline two\n';
    const out = redactToolResponse('Bash', bashResult(text), { budgetMs: 0 });
    expect(out.changed).toBe(true);
    expect(out.value.stdout).toBe(WITHHELD_MARKER);
    expect(out.unscanned).toBe(text.length);
  });

  it('withholds the text when the budget runs out during the literal scan', () => {
    const text = 'a'.repeat(5000);
    const literal = 'a'.repeat(1000);
    const now = vi.spyOn(Date, 'now');
    try {
      for (const patterns of [false, true]) {
        let calls = 0;
        now.mockImplementation(() => (calls++ === 0 ? 0 : calls < 6 ? 50 : 200));
        const out = redactToolResponse('Bash', bashResult(text), { budgetMs: 100, literals: [literal], patterns });
        expect(out.value.stdout).toBe(WITHHELD_MARKER);
        expect(out.unscanned).toBe(text.length);
      }
    } finally {
      now.mockRestore();
    }
  });

  it('masks a 1.5 MB result with the secret in its second half, well within the hook limit', () => {
    const text = largeOutputWithSecret();
    expect(text.length).toBeGreaterThan(1_400_000);
    const started = Date.now();
    const out = redactToolResponse('Bash', bashResult(text));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out.value.stdout).not.toContain(AWS_SECRET);
    expect(out.value.stdout).toContain('benign line of ordinary output');
  });
});

describe('appendRedactRows', () => {
  it('appends one JSON line per row and creates the directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-output-redact-rows-'));
    try {
      const file = join(dir, 'state', 'tool-output-redact', 'redact.jsonl');
      appendRedactRows(file, [{ tool_name: 'Bash', size: 10, reason: 'budget' }]);
      appendRedactRows(file, [{ tool_name: 'Read', size: 3, reason: 'no-replace' }]);
      const lines = readFileSync(file, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
      expect(lines.map((row) => [row.tool_name, row.reason])).toEqual([['Bash', 'budget'], ['Read', 'no-replace']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the hook process', () => {
  it('replaces a large Bash result within the hook limit', () => {
    const home = mkdtempSync(join(tmpdir(), 'tool-output-redact-hook-'));
    try {
      const started = Date.now();
      const out = JSON.parse(execFileSync('node', [SCRIPT_PATH], {
        cwd: home,
        input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat big.txt' }, tool_response: bashResult(largeOutputWithSecret()), session_id: 'redact-large', cwd: home }),
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, HOME: home, USERPROFILE: home, OMC_REDACT_TOOL_OUTPUT: '1', OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '', DISABLE_OMC: '', OMC_SKIP_HOOKS: '' },
        timeout: 10_000,
      }));
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(out.hookSpecificOutput.updatedToolOutput.stdout).not.toContain(AWS_SECRET);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps a large Bash result as the host sent it when the switch is not set', () => {
    const home = mkdtempSync(join(tmpdir(), 'tool-output-redact-unset-'));
    try {
      const env = { ...process.env, HOME: home, USERPROFILE: home, OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '', DISABLE_OMC: '', OMC_SKIP_HOOKS: '' };
      delete env.OMC_REDACT_TOOL_OUTPUT;
      const out = JSON.parse(execFileSync('node', [SCRIPT_PATH], {
        cwd: home,
        input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat big.txt' }, tool_response: bashResult(largeOutputWithSecret()), session_id: 'redact-unset', cwd: home }),
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        env,
        timeout: 10_000,
      }));
      expect(out.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
