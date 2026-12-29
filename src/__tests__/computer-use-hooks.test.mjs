import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import {
  TREE_BUDGET_BYTES,
  computerFailureNote,
  observeComputerResult,
  trimTree,
} from '../../scripts/computer-observe.mjs';
import { computerGuardReason } from '../../scripts/computer-guard.mjs';
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';

const ROOT = process.cwd();
const RUN_CJS = join(ROOT, 'scripts', 'run.cjs');
const GUARD = join(ROOT, 'scripts', 'computer-guard.mjs');
const POST = join(ROOT, 'scripts', 'post-tool-verifier.mjs');
const FAILURE = join(ROOT, 'scripts', 'post-tool-use-failure.mjs');

const CUA_TYPE = 'mcp__cua__type_text';
const CUA_LAUNCH = 'mcp__cua__launch_app';
const CUA_TREE = 'mcp__cua__get_window_state';
const CUA_FAILURE = 'mcp__cua__get_window_state';
const CUA_SET_VALUE = 'mcp__cua__set_value';
const CUA_TYPE_CHARS = 'mcp__cua__type_text_chars';
// 'ghp_' followed by 36 characters: the shape of a GitHub token.
const GITHUB_TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyz'}`;

const FOCUS_ROW = 900;
// A window snapshot of about 98 KB: a header line and one element line per row. The row FOCUS_ROW carries the focused field.
const treeText = (rows = 1400) => {
  const lines = [`window_id=7 pid=42 elements=${rows}`, ''];
  for (let i = 0; i < rows; i++) {
    lines.push(`  [${i}] <push button> "Button ${i} ${'x'.repeat(40)}"${i === FOCUS_ROW ? ' focused' : ''}`);
  }
  return lines.join('\n');
};
const hasFocusedRow = (text) => text.split('\n').some(line => line.startsWith(`  [${FOCUS_ROW}] `) && line.endsWith(' focused'));
const bytes = (text) => Buffer.byteLength(text, 'utf8');

// The variables the hooks read are reset, so a switch set by the developer's shell does not leak into a test.
function hookEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OMC_STATE_DIR: '',
    CLAUDE_PLUGIN_ROOT: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_REDACT_TOOL_OUTPUT: '0',
    OMC_COMPUTER: '',
    ...extra,
  };
}

// Runs one hook the way the plugin does (scripts/run.cjs) and parses its JSON answer.
function runThroughRunner(script, payload, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'computer-use-guard-'));
  try {
    const stdout = execFileSync('node', [RUN_CJS, script], {
      cwd: home,
      input: JSON.stringify({ session_id: 'cua-guard', cwd: home, ...payload }),
      encoding: 'utf-8',
      env: hookEnv(home, { CLAUDE_PLUGIN_ROOT: ROOT, ...extra }),
      timeout: 20_000,
    });
    return JSON.parse(stdout.trim());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Runs one hook script directly and parses its JSON answer.
function runDirect(script, payload, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'computer-use-hook-'));
  try {
    const stdout = execFileSync('node', [script], {
      cwd: home,
      input: JSON.stringify({ session_id: 'cua-hook', cwd: home, ...payload }),
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
      env: hookEnv(home, extra),
      timeout: 20_000,
    });
    return JSON.parse(stdout.trim());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const preToolUse = (tool_name, tool_input) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'toolu_c1' });

describe('computer guard (PreToolUse, opt-in OMC_COMPUTER=1)', () => {
  const on = { OMC_COMPUTER: '1' };

  it('denies type_text with a credential-shaped text, without repeating the text', () => {
    const out = runThroughRunner(GUARD, preToolUse(CUA_TYPE, { text: `token ${GITHUB_TOKEN}` }), on);
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).not.toContain(GITHUB_TOKEN);
  });

  it('denies launch_app of a terminal', () => {
    const out = runThroughRunner(GUARD, preToolUse(CUA_LAUNCH, { name: 'gnome-terminal' }), on);
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('allows launch_app of an ordinary application and ordinary typed text', () => {
    expect(runThroughRunner(GUARD, preToolUse(CUA_LAUNCH, { name: 'firefox' }), on).hookSpecificOutput).toBeUndefined();
    expect(runThroughRunner(GUARD, preToolUse(CUA_TYPE, { text: 'hello world' }), on).hookSpecificOutput).toBeUndefined();
  });

  it('denies the other text-typing tools with a credential in their text or value field', () => {
    expect(computerGuardReason(preToolUse(CUA_TYPE_CHARS, { text: GITHUB_TOKEN }))).not.toBeNull();
    expect(computerGuardReason(preToolUse(CUA_SET_VALUE, { value: GITHUB_TOKEN }))).not.toBeNull();
    expect(computerGuardReason(preToolUse(CUA_SET_VALUE, { value: 'hello world' }))).toBeNull();
    expect(computerGuardReason(preToolUse('mcp__cua__paste', { text: GITHUB_TOKEN }))).not.toBeNull();
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { name: 'Keeper' }))).not.toBeNull();
  });

  it('denies Proton Pass by its display name, program name and bundle id', () => {
    for (const input of [{ name: 'Proton Pass' }, { name: 'ProtonPass.exe' }, { launch_path: '/usr/bin/proton-pass' }, { bundle_id: 'me.proton.pass' }]) {
      expect(computerGuardReason(preToolUse(CUA_LAUNCH, input))).not.toBeNull();
    }
  });

  it('denies Warp and Hyper by bundle id', () => {
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { bundle_id: 'dev.warp.Warp-Stable' }))).not.toBeNull();
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { bundle_id: 'co.zeit.hyper' }))).not.toBeNull();
  });

  it('denies Keeper by a name that starts with it, and allows Bookkeeper and Timekeeper', () => {
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { name: 'KeeperPasswordManager.exe' }))).not.toBeNull();
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { name: 'Bookkeeper' }))).toBeNull();
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { name: 'Timekeeper' }))).toBeNull();
  });

  it('denies a terminal by a short name, a path, a .exe name, or a long name or bundle id', () => {
    const terminals = [
      { name: 'pwsh' }, { name: 'D:\\tools\\pwsh.exe' }, { name: 'cmd' }, { name: 'CMD.EXE' }, { name: 'kgx' },
      { bundle_id: 'org.gnome.Console' }, { name: 'ptyxis' }, { name: 'ghostty' }, { name: 'foot' },
      { launch_path: '/usr/bin/foot' }, { name: 'urxvt' },
    ];
    for (const input of terminals) {
      expect(computerGuardReason(preToolUse(CUA_LAUNCH, input))).not.toBeNull();
    }
  });

  it('denies cmd.exe or another short denied name in quotes, with a path, or with arguments', () => {
    const programs = [
      { name: '"C:\\Windows\\System32\\cmd.exe" /c dir' }, { name: 'C:\\Windows\\System32\\cmd.exe /k echo hi' },
      { name: 'cmd /c whoami' }, { launch_path: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo' },
      { launch_path: "'/usr/bin/foot' --server" },
    ];
    for (const input of programs) {
      expect(computerGuardReason(preToolUse(CUA_LAUNCH, input))).not.toBeNull();
    }
  });

  it('allows a program with arguments that only contain a short denied name', () => {
    expect(computerGuardReason(preToolUse(CUA_LAUNCH, { name: 'notes.exe /open cmd' }))).toBeNull();
  });

  it('allows a program that only contains a short denied name, such as foot in footage', () => {
    const programs = [{ name: 'footage' }, { name: 'Footnote' }, { launch_path: '/opt/barefoot/bin/notes' }, { name: 'cmdline-tools' }];
    for (const input of programs) {
      expect(computerGuardReason(preToolUse(CUA_LAUNCH, input))).toBeNull();
    }
  });

  it('does nothing without OMC_COMPUTER=1', () => {
    const out = runThroughRunner(GUARD, preToolUse(CUA_TYPE, { text: GITHUB_TOKEN }));
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  it('does nothing for a tool that is not a computer-use tool', () => {
    const out = runThroughRunner(GUARD, preToolUse('mcp__github__type_text', { text: GITHUB_TOKEN }), on);
    expect(out.hookSpecificOutput).toBeUndefined();
  });
});

describe('computer observation (PostToolUse, opt-in OMC_COMPUTER=1)', () => {
  it('cuts the tree of an 80 KB snapshot to the budget, keeps the focused row and the screenshot', () => {
    const tree = treeText();
    expect(bytes(tree)).toBeGreaterThan(80_000);
    const image = { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png' };
    const out = runDirect(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: CUA_TREE,
      tool_input: { pid: 42, window_id: 7 },
      tool_response: { content: [{ type: 'text', text: tree }, image] },
    }, { OMC_COMPUTER: '1' });
    const blocks = out.hookSpecificOutput.updatedToolOutput;
    expect(Array.isArray(blocks)).toBe(true);
    expect(bytes(blocks[0].text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(hasFocusedRow(blocks[0].text)).toBe(true);
    expect(blocks[1]).toEqual(image);
  });

  it('cuts a result that is only the array of blocks, as an object result is cut', () => {
    const image = { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png' };
    const blocks = [{ type: 'text', text: treeText() }, image];
    const direct = observeComputerResult(CUA_TREE, blocks);
    expect(direct.changed).toBe(true);
    expect(Array.isArray(direct.value)).toBe(true);
    expect(bytes(direct.value[0].text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(hasFocusedRow(direct.value[0].text)).toBe(true);
    expect(direct.value[1]).toEqual(image);

    const out = runDirect(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: CUA_TREE,
      tool_input: { pid: 42, window_id: 7 },
      tool_response: blocks,
    }, { OMC_COMPUTER: '1' });
    const replaced = out.hookSpecificOutput.updatedToolOutput;
    expect(Array.isArray(replaced)).toBe(true);
    expect(bytes(replaced[0].text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(hasFocusedRow(replaced[0].text)).toBe(true);
  });

  it('masks a credential that lies across the cut before the cut, so no part of it is returned', () => {
    // The row starts with `  [7] <text> "` (14 bytes), then the filler, then the URL. The password starts at byte 11946 of the row.
    // The focused row is shortened to 11941 bytes of its value, so the cut keeps the first 9 characters of the password and the masking must run before the cut. The masking runs before the cut, so no part of it is returned.
    const password = 'S3cretPassw0rd';
    const url = `postgres://admin:${password}@db`;
    const row = `  [7] <text> "${'x'.repeat(11915)}${url}${'x'.repeat(20000)}" focused`;
    const out = runDirect(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: CUA_TREE,
      tool_input: { pid: 42, window_id: 7 },
      tool_response: { content: [{ type: 'text', text: ['window_id=7 pid=42 elements=2', row].join('\n') }] },
    }, { OMC_COMPUTER: '1', OMC_REDACT_TOOL_OUTPUT: '1' });
    expect(JSON.stringify(out)).not.toContain('S3c');
    const blocks = out.hookSpecificOutput.updatedToolOutput;
    expect(bytes(blocks[0].text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(blocks[0].text).toContain('…" focused');
    expect(blocks[0].text).toContain('admin:***@db');
  });

  it('answers without a replacement when the switch is off', () => {
    const out = runDirect(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: CUA_TREE,
      tool_input: { pid: 42, window_id: 7 },
      tool_response: { content: [{ type: 'text', text: treeText() }] },
    });
    expect(out.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
  });

  it('keeps a tree that fits the budget and a result without a tree unchanged', () => {
    const small = { content: [{ type: 'text', text: 'window_id=7 pid=42 elements=1\n\n  [0] <push button> "OK"' }] };
    expect(observeComputerResult(CUA_TREE, small)).toEqual({ changed: false, value: small });
    const plain = { content: [{ type: 'text', text: 'Typed text into the focused desktop application.' }] };
    expect(observeComputerResult(CUA_TREE, plain)).toEqual({ changed: false, value: plain });
  });

  it('keeps the head of the tree and the focused rows, and marks what was cut', () => {
    const cut = trimTree(treeText(), TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.startsWith('window_id=7 pid=42 elements=1400')).toBe(true);
    expect(hasFocusedRow(cut)).toBe(true);
    expect(cut).toContain('lines omitted');
  });

  it('does not take a row for focused when the word is only in a label', () => {
    const decoy = `  [1200] <push button> "focused report"`;
    const lines = treeText().split('\n');
    lines[1200 + 2] = decoy;
    const cut = trimTree(lines.join('\n'), TREE_BUDGET_BYTES);
    expect(cut).not.toContain(decoy);
  });

  it('keeps the rows after a large focused row near the head, and counts that row once', () => {
    const focusedRow = `  [1] <text> "${'y'.repeat(5980)}" focused`;
    const rows = Array.from({ length: 100 }, (_, i) => `row-${i} ${'z'.repeat(90)}`);
    const cut = trimTree(['window header', focusedRow, ...rows].join('\n'), TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.split('\n')).toContain(focusedRow);
    expect(cut.split('\n').filter(line => line === focusedRow)).toHaveLength(1);
    expect(cut).toContain('row-0 ');
    expect(cut).toContain('lines omitted');
  });

  it('shortens a focused row that alone exceeds the budget to the budget, and marks the cut with an ellipsis', () => {
    const row = `  [7] <text> "${'x'.repeat(20000)}" focused`;
    const cut = trimTree(['window header', row].join('\n'), TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.startsWith('[tree trimmed: 1 lines omitted]\n  [7] <text> "xxx')).toBe(true);
    expect(cut.endsWith('…" focused')).toBe(true);
  });

  it('cuts a focused row with no quoted value to the budget, and marks the cut with the row mark', () => {
    const row = `  [7] <text> focused ${'x'.repeat(20000)}`;
    const cut = trimTree(['window header', row].join('\n'), TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.startsWith('[tree trimmed: 1 lines omitted]\n  [7] <text> focused xxx')).toBe(true);
    expect(cut.endsWith(' [focused row trimmed]')).toBe(true);
  });

  it('keeps a focused row that fits whole when another focused row must be cut, the shortened row keeps its ellipsis', () => {
    const small = '  [1] <push button> "OK" focused';
    const big = `  [2] <text> "${'y'.repeat(11990)}" focused`;
    const cut = trimTree(['window header', small, big].join('\n'), TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.split('\n')).toContain(small);
    expect(cut).toContain('  [2] <text> "yyy');
    expect(cut.split('\n').filter((line) => line.endsWith('…" focused'))).toHaveLength(1);
    expect(cut).not.toContain('[focused row trimmed]');
  });
});

describe('computer observation failure (composeToolOutput, OMC_COMPUTER=1)', () => {
  it('keeps the result and adds a notice when the cut fails', () => {
    // A result whose content cannot be read makes the cut throw; the masking is off in this case.
    const unreadable = { get content() { throw new Error('unreadable'); } };
    const saved = { OMC_COMPUTER: process.env.OMC_COMPUTER, OMC_REDACT_TOOL_OUTPUT: process.env.OMC_REDACT_TOOL_OUTPUT };
    process.env.OMC_COMPUTER = '1';
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    try {
      const out = composeToolOutput({ tool_name: CUA_TREE, tool_response: unreadable }, 'tree');
      expect(out.updatedToolOutput).toBeUndefined();
      expect(out.message).toBe('tree | [OBSERVE] the element tree was not trimmed');
      expect(out.rows).toEqual([{ tool_name: CUA_TREE, reason: 'cut-error' }]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('computer failure note (PostToolUseFailure, opt-in OMC_COMPUTER=1)', () => {
  it('names a window that was not found and a missing permission', () => {
    expect(computerFailureNote(CUA_FAILURE, '{"code":"window_not_found"}')).toContain('window was not found');
    expect(computerFailureNote(CUA_FAILURE, '{"code":"accessibility_permission_denied"}')).toContain('permission was denied');
    expect(computerFailureNote(CUA_FAILURE, '{"code":"window_target_not_found"}')).toContain('window was not found');
    expect(computerFailureNote(CUA_FAILURE, 'permission denied: screen recording')).toContain('permission was denied');
  });

  it('adds nothing for other errors and for tools that are not computer-use tools', () => {
    expect(computerFailureNote(CUA_FAILURE, 'timeout')).toBe('');
    expect(computerFailureNote('Bash', '{"code":"window_not_found"}')).toBe('');
  });

  it('adds the note to the guidance of the hook only with OMC_COMPUTER=1', () => {
    const payload = {
      hook_event_name: 'PostToolUseFailure',
      tool_name: CUA_FAILURE,
      tool_input: { window_id: 7 },
      tool_use_id: 'toolu_c2',
      error: '{"code":"window_not_found"}',
      is_interrupt: false,
    };
    const on = runDirect(FAILURE, payload, { OMC_COMPUTER: '1' });
    expect(on.hookSpecificOutput.additionalContext).toContain('window was not found');
    const off = runDirect(FAILURE, payload);
    expect(off.hookSpecificOutput.additionalContext).not.toContain('window was not found');
  });
});
