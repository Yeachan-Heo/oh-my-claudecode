/**
 * Shape probe of tool results (OMC_PROBE_TOOL_RESPONSE=<file>): one JSON line per call with the shape of the result and
 * no credential value, at most 20 lines per tool, and a write error that never breaks the hook.
 */

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { appendToolResponseProbe, toolResponseSkeleton } from '../../scripts/lib/tool-response-probe.mjs';

const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const SCRIPT_PATH = join(process.cwd(), 'scripts', 'post-tool-verifier.mjs');

const bashData = (stdout) => ({
  tool_name: 'Bash',
  tool_input: { command: 'env' },
  tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
});

describe('toolResponseSkeleton', () => {
  it('keeps the keys and types of an object, the length of a string and a sample of at most 200 characters', () => {
    const skeleton = toolResponseSkeleton({ stdout: `${'x'.repeat(300)}`, interrupted: false, list: [1, 2] });
    expect(skeleton.type).toBe('object');
    expect(Object.keys(skeleton.keys)).toEqual(['stdout', 'interrupted', 'list']);
    expect(skeleton.keys.stdout).toEqual({ type: 'string', length: 300, sample: 'x'.repeat(200) });
    expect(skeleton.keys.interrupted).toEqual({ type: 'boolean' });
    expect(skeleton.keys.list).toEqual({ type: 'array', length: 2, first: { type: 'number' } });
  });

  it('masks a credential in the sample', () => {
    const skeleton = toolResponseSkeleton(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`);
    expect(skeleton.sample).not.toContain(AWS_SECRET);
  });
});

describe('appendToolResponseProbe', () => {
  it('appends one line with the tool name, the input keys and the result skeleton, without the secret value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-response-probe-'));
    try {
      const file = join(dir, 'probe.jsonl');
      appendToolResponseProbe(file, bashData(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\nok`));
      const text = readFileSync(file, 'utf-8');
      expect(text.trim().split('\n')).toHaveLength(1);
      expect(text).not.toContain(AWS_SECRET);
      const row = JSON.parse(text);
      expect(row.tool_name).toBe('Bash');
      expect(row.tool_input_keys).toEqual(['command']);
      expect(row.tool_response.type).toBe('object');
      expect(Object.keys(row.tool_response.keys)).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes at most 20 lines for one tool', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-response-probe-cap-'));
    try {
      const file = join(dir, 'probe.jsonl');
      for (let i = 0; i < 25; i++) appendToolResponseProbe(file, bashData(`run ${i}`));
      appendToolResponseProbe(file, { tool_name: 'Read', tool_input: {}, tool_response: 'text' });
      const rows = readFileSync(file, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
      expect(rows.filter((row) => row.tool_name === 'Bash')).toHaveLength(20);
      expect(rows.filter((row) => row.tool_name === 'Read')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not throw when the file cannot be written', () => {
    expect(() => appendToolResponseProbe(join(tmpdir(), 'no-such-dir-probe', 'probe.jsonl'), bashData('ok'))).not.toThrow();
  });
});

describe('the hook process with the probe switch', () => {
  it('still answers continue when the probe file cannot be written', () => {
    const home = mkdtempSync(join(tmpdir(), 'tool-response-probe-hook-'));
    try {
      const out = JSON.parse(execFileSync('node', [SCRIPT_PATH], {
        cwd: home,
        input: JSON.stringify({ hook_event_name: 'PostToolUse', ...bashData('ok'), session_id: 'probe-hook', cwd: home }),
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, USERPROFILE: home, OMC_PROBE_TOOL_RESPONSE: join(home, 'missing', 'probe.jsonl'), OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '', DISABLE_OMC: '', OMC_SKIP_HOOKS: '' },
        timeout: 10_000,
      }));
      expect(out.continue).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('writes one probe line for a Bash call', () => {
    const home = mkdtempSync(join(tmpdir(), 'tool-response-probe-line-'));
    try {
      const file = join(home, 'probe.jsonl');
      writeFileSync(file, '');
      execFileSync('node', [SCRIPT_PATH], {
        cwd: home,
        input: JSON.stringify({ hook_event_name: 'PostToolUse', ...bashData(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`), session_id: 'probe-line', cwd: home }),
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, USERPROFILE: home, OMC_PROBE_TOOL_RESPONSE: file, OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '', DISABLE_OMC: '', OMC_SKIP_HOOKS: '' },
        timeout: 10_000,
      });
      const lines = readFileSync(file, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain(AWS_SECRET);
      expect(Object.keys(JSON.parse(lines[0]).tool_response.keys)).toHaveLength(4);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
