import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, it, vi } from 'vitest';
import {
  TREE_BUDGET_BYTES,
  computerFailureNote,
  observeComputerResult,
  trimTree,
} from '../../scripts/computer-observe.mjs';
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { isComputerTool } from '../../scripts/lib/computer-use.mjs';

const ROOT = process.cwd();
const RUN_CJS = join(ROOT, 'scripts', 'run.cjs');
const GUARD = join(ROOT, 'scripts', 'computer-guard.mjs');
const POST = join(ROOT, 'scripts', 'post-tool-verifier.mjs');
const FAILURE = join(ROOT, 'scripts', 'post-tool-use-failure.mjs');

const CUA_TYPE = 'mcp__cua__type_text';
const CUA_LAUNCH = 'mcp__cua__launch_app';
const CUA_SET_VALUE = 'mcp__qwen-cua-driver__set_value';
const CUA_PASTE = 'mcp__qwen-cua-driver__paste';
const CUA_TREE = 'mcp__cua__get_window_state';
const CUA_FAILURE = 'mcp__cua__get_window_state';
// 'ghp_' followed by 36 characters: the shape of a GitHub token.
const GITHUB_TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyz'}`;

const FOCUS_ROW = 900;
// A window snapshot of about 98 KB: a header line and one element line per row, in the driver's row shape (the role without
// its AX prefix, the quoted label, then the bare fields such as `focused`), as the app snapshot renders it (project_app_nodes and
// format_app_body in platform-macos ax/tree.rs and ax/projection.rs): `[N]` at the depth indent, with no bullet. The row FOCUS_ROW
// carries the focused field.
const treeText = (rows = 1400, row = (i) => `  [${i}] Button "Button ${i} ${'x'.repeat(40)}"${i === FOCUS_ROW ? ' focused' : ''}`) => {
  const lines = [`window_id=7 pid=42 elements=${rows}`, ''];
  for (let i = 0; i < rows; i++) lines.push(row(i));
  return lines.join('\n');
};
const hasFocusedRow = (text) => text.split('\n').some(line => line.startsWith(`  [${FOCUS_ROW}] `) && line.endsWith(' focused'));

// Sets environment variables for one call and restores them after it.
function withEnv(vars, run) {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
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
    OMC_REDACT_TOOL_OUTPUT: '',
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

  it('does nothing without OMC_COMPUTER=1', () => {
    const out = runThroughRunner(GUARD, preToolUse(CUA_TYPE, { text: GITHUB_TOKEN }));
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  it('does nothing for a tool that is not a computer-use tool', () => {
    const out = runThroughRunner(GUARD, preToolUse('mcp__github__type_text', { text: GITHUB_TOKEN }), on);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  const denied = (tool, input) => runThroughRunner(GUARD, preToolUse(tool, input), on).hookSpecificOutput?.permissionDecision;

  it('denies launch_app of a terminal named by display name, path or bundle id', () => {
    expect(denied(CUA_LAUNCH, { name: 'Ghostty' })).toBe('deny');
    expect(denied(CUA_LAUNCH, { name: 'Warp' })).toBe('deny');
    expect(denied(CUA_LAUNCH, { name: '/usr/bin/bash' })).toBe('deny');
    expect(denied(CUA_LAUNCH, { name: 'Safari', bundle_id: 'com.agilebits.onepassword7' })).toBe('deny');
    expect(denied(CUA_LAUNCH, { name: 'Editor', launch_path: 'C:\\Program Files\\Windows Terminal\\wt.exe' })).toBe('deny');
  });

  it('denies launch_app of a password manager', () => {
    expect(denied(CUA_LAUNCH, { name: 'Bitwarden' })).toBe('deny');
    expect(denied(CUA_LAUNCH, { name: 'KeePassXC' })).toBe('deny');
  });

  it('does not deny an application whose name only contains a short terminal name', () => {
    expect(denied(CUA_LAUNCH, { name: 'Footage' })).toBeUndefined();
    expect(denied(CUA_LAUNCH, { name: 'Shell Script Editor' })).toBeUndefined();
  });

  it('denies a credential typed by set_value and by paste, not only by type_text', () => {
    expect(denied(CUA_SET_VALUE, { app: 'Editor', element: 3, value: GITHUB_TOKEN })).toBe('deny');
    expect(denied(CUA_PASTE, { app: 'Editor', text: GITHUB_TOKEN })).toBe('deny');
    expect(denied(CUA_SET_VALUE, { app: 'Editor', element: 3, value: 'Quarterly report' })).toBeUndefined();
  });
});

describe('computer-use tool names', () => {
  it('counts a tool whose server segment contains cua, and not one that only has cua in its tool name', () => {
    expect(isComputerTool('mcp__qwen-cua-driver__type_text')).toBe(true);
    expect(isComputerTool('mcp__cua__get_window_state')).toBe(true);
    expect(isComputerTool('mcp__my_cua__type_text')).toBe(true);
    expect(isComputerTool('mcp__ops__evacuate_nodes')).toBe(false);
    expect(isComputerTool('mcp__CUA__type_text')).toBe(false);
    expect(isComputerTool('Bash')).toBe(false);
  });

  it('gives the PreToolUse hook the same matcher as the scripts use', () => {
    const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf-8')).hooks.PreToolUse;
    const entry = hooks.find(item => item.hooks.some(hook => hook.args?.at(-1)?.endsWith('computer-guard.mjs')));
    expect(entry.matcher).toBe('^mcp__(?:(?!__).)*cua');
    for (const name of ['mcp__qwen-cua-driver__type_text', 'mcp__cua__x', 'mcp__ops__evacuate_nodes', 'Bash']) {
      expect(new RegExp(entry.matcher).test(name), name).toBe(isComputerTool(name));
    }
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
    const decoy = '  [1200] Button "focused report"';
    const lines = treeText().split('\n');
    lines[1200 + 2] = decoy;
    const cut = trimTree(lines.join('\n'), TREE_BUDGET_BYTES);
    expect(cut).not.toContain(decoy);
  });

  it('keeps a focused row from the driver shape even when it falls after the cut, and says how to read the rest', () => {
    const focusedLate = 1300;
    const tree = treeText(1400, (i) => `  [${i}] Button "Button ${i} ${'x'.repeat(40)}"${i === focusedLate ? ' focused' : ''}`);
    const cut = trimTree(tree, TREE_BUDGET_BYTES);
    expect(cut.split('\n').some(line => line.startsWith(`  [${focusedLate}] `) && line.endsWith(' focused'))).toBe(true);
    expect(cut).toContain('get_window_state again with query or max_elements');
  });

  it('keeps a late focused row in the bullet form of the other renderer (format_node_line_with_index)', () => {
    const focusedLate = 1300;
    const tree = treeText(1400, (i) => `  - [${i}] AXButton "Button ${i} ${'x'.repeat(40)}"${i === focusedLate ? ' focused' : ''}`);
    const cut = trimTree(tree, TREE_BUDGET_BYTES);
    expect(cut.split('\n').some(line => line.startsWith(`  - [${focusedLate}] `) && line.endsWith(' focused'))).toBe(true);
  });

  // The marker and a focused row that is nearly the whole budget do not fit together: the quoted value gives way, not the flag.
  it.each([11900, 13000])('keeps the word focused of a row with a %i-byte value when the marker and the row are over the budget', (size) => {
    const row = (i) => (i === 20
      ? `  [20] TextArea "Note" value="${'A'.repeat(size)}" focused`
      : `  [${i}] Button "Save ${i}"`);
    const lines = ['window_id=7 pid=42 elements=21', ''];
    for (let i = 0; i < 21; i++) lines.push(row(i));
    const tree = lines.join('\n');

    const cut = trimTree(tree, TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.startsWith('[tree trimmed:')).toBe(true);
    expect(cut.split('\n').some(line => line.startsWith('  [20] TextArea "Note" value="') && line.endsWith('" focused'))).toBe(true);

    const result = observeComputerResult(CUA_TREE, { content: [{ type: 'text', text: tree }] }, TREE_BUDGET_BYTES);
    expect(result.changed).toBe(true);
    expect(result.value.content[0].text.endsWith('" focused')).toBe(true);
  });

  it('shares the room between the focused rows: a short row keeps its size and the long row gets the rest', () => {
    const short = '  [1] Button "ok" focused';
    const long = `  [2] TextArea "Note" value="${'A'.repeat(30000)}" focused`;
    const tree = ['window_id=7 pid=42 elements=2', '', short, long].join('\n');

    const cut = trimTree(tree, TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.split('\n')).toContain(short);
    const kept = cut.split('\n').find(line => line.startsWith('  [2] TextArea "Note" value="'));
    expect(kept.endsWith('" focused')).toBe(true);
    // An even share of the room would cut the long row to about 5900 bytes.
    expect(bytes(kept)).toBeGreaterThan(11000);
  });

  it('keeps the budget when the focused rows have no quoted text to shorten, and when the marker alone is over the room', () => {
    const lines = ['window_id=7 pid=42 elements=60', ''];
    // Every row is focused, so the focused rows alone are over the room and the head of the tree is not kept.
    for (let i = 0; i < 60; i++) lines.push(`  [${i}] group ${'g'.repeat(250)} focused`);
    const tree = lines.join('\n');

    const cut = trimTree(tree, TREE_BUDGET_BYTES);
    expect(bytes(cut)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(cut.startsWith('[tree trimmed:')).toBe(true);

    const small = trimTree(tree, 100);
    expect(bytes(small)).toBeLessThanOrEqual(100);
  });
});

describe('computer failure note (PostToolUseFailure, opt-in OMC_COMPUTER=1)', () => {
  // The texts the qwen-cua-driver fork and the upstream driver return (packages/cua-driver window_target.rs, server.rs and
  // trycua/cua get_window_state.rs).
  it.each([
    '{"code":"window_target_not_found","effect":"refused","pid":42,"candidates":[]}',
    '{"code":"window_id_not_found","stale_pid_alive":true}',
    '{"code":"px_window_not_found"}',
    'Window target pid 42, window_id 7 is stale or no longer running; refresh list_windows.',
  ])('names a window that was not found: %s', (error) => {
    expect(computerFailureNote(CUA_FAILURE, error)).toContain('window was not found');
  });

  it.each([
    '{"code":"permission_denied"}',
    '{"code":"accessibility_permission_denied"}',
    '{"code":"screen_recording_permission_denied"}',
    '{"code":"tcc_permission_denied"}',
    'Permission denied: Cua Driver refuses operations that target its own authorization process.',
  ])('names a missing permission: %s', (error) => {
    expect(computerFailureNote(CUA_FAILURE, error)).toContain('permission was denied');
  });

  it('does not name a window for a code that only starts with window', () => {
    expect(computerFailureNote(CUA_FAILURE, '{"code":"window_id_required"}')).toBe('');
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

  it('adds the note for the driver text of a stale window id', () => {
    const payload = {
      hook_event_name: 'PostToolUseFailure',
      tool_name: CUA_FAILURE,
      tool_input: { pid: 42, window_id: 7 },
      tool_use_id: 'toolu_c3',
      error: '{"code":"window_id_not_found","stale_pid_alive":true}',
      is_interrupt: false,
    };
    const on = runDirect(FAILURE, payload, { OMC_COMPUTER: '1' });
    expect(on.hookSpecificOutput.additionalContext).toContain('window was not found');
  });
});

describe('composeToolOutput with the computer-use cut and the output masking', () => {
  // A PostToolUse result of an MCP tool: the content array is the replacement (replacementValue in tool-output-redact.mjs).
  const treeData = (text) => ({ tool_name: CUA_TREE, tool_response: { content: [{ type: 'text', text }] } });
  const on = { OMC_COMPUTER: '1', OMC_REDACT_TOOL_OUTPUT: '1' };

  it('cuts a tree over 12000 bytes and masks the token in the kept part', () => {
    const tree = treeText(1400, (i) => (i === 0
      ? `  [0] Button "${GITHUB_TOKEN}"`
      : `  [${i}] Button "Button ${i} ${'x'.repeat(40)}"`));
    const composed = withEnv(on, () => composeToolOutput(treeData(tree), 'message'));
    const text = composed.updatedToolOutput[0].text;
    expect(bytes(text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(text).toContain('lines omitted');
    expect(text).not.toContain(GITHUB_TOKEN);
  });

  it('masks a token in a short tree that needs no cut', () => {
    const short = `window_id=7 pid=42 elements=1\n\n  [0] Button "${GITHUB_TOKEN}"`;
    const composed = withEnv(on, () => composeToolOutput(treeData(short), 'message'));
    const text = composed.updatedToolOutput[0].text;
    expect(text).not.toContain(GITHUB_TOKEN);
    expect(text).not.toContain('lines omitted');
  });

  it('replaces the result with the cut tree when masking finds nothing to change', () => {
    const composed = withEnv(on, () => composeToolOutput(treeData(treeText()), 'message'));
    expect(bytes(composed.updatedToolOutput[0].text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
    expect(composed.updatedToolOutput[0].text).toContain('lines omitted');
  });

  it('leaves a short tree without a token as it is', () => {
    const composed = withEnv(on, () => composeToolOutput(treeData('window_id=7 pid=42 elements=1\n\n  [0] Button "OK"'), 'message'));
    expect(composed.updatedToolOutput).toBeUndefined();
  });

  it('adds the content rules text to the message and masks it', () => {
    const commit = vi.fn();
    const composed = withEnv({ OMC_REDACT_TOOL_OUTPUT: '1' }, () => composeToolOutput(
      { tool_name: 'Bash', tool_response: 'ok' },
      'message',
      { contentRules: { text: `rule text ${GITHUB_TOKEN}`, commit } },
    ));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(composed.message).toContain('rule text');
    expect(composed.message).not.toContain(GITHUB_TOKEN);
  });

  it('cuts the tree without OMC_REDACT_TOOL_OUTPUT too', () => {
    const composed = withEnv({ OMC_COMPUTER: '1', OMC_REDACT_TOOL_OUTPUT: '' }, () => composeToolOutput(treeData(treeText()), 'message'));
    expect(bytes(composed.updatedToolOutput[0].text)).toBeLessThanOrEqual(TREE_BUDGET_BYTES);
  });
});
