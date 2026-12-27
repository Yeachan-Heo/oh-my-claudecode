/**
 * The delegate guard (OMC_DELEGATE=1): a refusal of send on level 1, a refusal of a hard block on every level, a refusal of writes to the delegate file, the audit
 * journal of the send, draft, admin and hard-block calls, and the fail-open read of the delegate file. The unit tests call
 * scripts/lib/delegate-guard.mjs; the hook test runs scripts/pre-tool-enforcer.mjs as Claude Code does.
 */
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { delegateGuardDenial } from '../../scripts/lib/delegate-guard.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLEANUPS = [];

afterAll(() => {
  for (const path of CLEANUPS.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function makeProject(config) {
  const root = mkdtempSync(join(tmpdir(), 'delegate-guard-'));
  CLEANUPS.push(root);
  const cwd = join(root, 'project');
  const stateDir = join(root, 'state');
  mkdirSync(join(cwd, '.omc'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (config !== undefined) writeFileSync(join(cwd, '.omc', 'delegate.jsonc'), typeof config === 'string' ? config : JSON.stringify(config));
  return { root, cwd, stateDir };
}

const TOOLS = {
  read: ['mcp__gmail__search*'],
  draft: ['mcp__gmail__draft*'],
  send: ['mcp__gmail__send*'],
  admin: ['mcp__gmail__settings*'],
};

function call(project, toolName, extra = {}) {
  const data = { session_id: 'session-1', tool_name: toolName, tool_input: { body: 'SECRET-BODY' }, ...extra };
  return delegateGuardDenial(toolName, data, { cwd: project.cwd, stateDir: project.stateDir, env: {} });
}

/** The journal files under a state directory: the hook derives its own state root (OMC_STATE_DIR, then the workspace id). */
function journalFiles(dir) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return journalFiles(path);
    return entry.name === 'audit.jsonl' && basename(dir) === 'delegate' ? [path] : [];
  });
}

function auditText(project) {
  const files = journalFiles(project.stateDir);
  if (files.length === 0) return null;
  return files.map((file) => readFileSync(file, 'utf8')).join('');
}

function auditRows(project) {
  const text = auditText(project);
  return text === null ? null : text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

describe('delegate guard decisions (sub-step 2)', () => {
  it('refuses send on level 1 with the fixed reason', () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    expect(call(project, 'mcp__gmail__send_message')).toBe('[DELEGATE] level 1 allows read and draft only');
  });

  it('passes send on level 2 and leaves the question to the native ask rule', () => {
    const project = makeProject({ level: 2, tools: TOOLS });
    expect(call(project, 'mcp__gmail__send_message')).toBeNull();
    expect(auditRows(project)).toEqual([expect.objectContaining({ class: 'send', level: 2, decision: 'ask' })]);
  });

  it('passes send on level 3 without a question', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: [] });
    expect(call(project, 'mcp__gmail__send_message')).toBeNull();
  });

  it('refuses a hard block on every level', () => {
    for (const level of [1, 2, 3]) {
      const project = makeProject({ level, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
      expect(call(project, 'mcp__gmail__export_contacts'), `level ${level}`).toContain('hard block');
    }
  });

  it('passes a read and a draft at every level', () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    expect(call(project, 'mcp__gmail__search_threads')).toBeNull();
    expect(call(project, 'mcp__gmail__draft_reply')).toBeNull();
  });

  it('gives no decision and writes no row for a tool outside the classes', () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    expect(call(project, 'Bash')).toBeNull();
    expect(auditRows(project)).toBeNull();
  });

  it('gives no decision without a delegate file', () => {
    const project = makeProject(undefined);
    expect(call(project, 'mcp__gmail__send_message')).toBeNull();
  });

  it('refuses every call while the delegate file is invalid, with the reason', () => {
    const project = makeProject('{ "level": 9 }');
    expect(call(project, 'mcp__gmail__search_threads')).toContain('[DELEGATE] .omc/delegate.jsonc is invalid');
  });

  it('passes when the delegate file cannot be read (fail-open on a read error)', () => {
    const project = makeProject(undefined);
    mkdirSync(join(project.cwd, '.omc', 'delegate.jsonc'));
    expect(call(project, 'mcp__gmail__send_message')).toBeNull();
  });
});

describe('delegate audit journal (sub-step 3)', () => {
  it('writes one row per send, draft, admin and hard-block call, without the message content', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    call(project, 'mcp__gmail__send_message');
    call(project, 'mcp__gmail__draft_reply');
    call(project, 'mcp__gmail__export_contacts');
    const rows = auditRows(project);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.class)).toEqual(['send', 'draft', 'hardBlock']);
    for (const row of rows) {
      expect(row).toEqual(expect.objectContaining({
        ts: expect.any(String),
        session_id: 'session-1',
        tool_name: expect.any(String),
        level: 3,
        decision: expect.any(String),
        input_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      }));
    }
    expect(auditText(project)).not.toContain('SECRET-BODY');
  });

  it('keeps the decision when the journal directory cannot be written', () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    writeFileSync(join(project.stateDir, 'delegate'), 'a file where the journal directory should be');
    expect(call(project, 'mcp__gmail__send_message')).toBe('[DELEGATE] level 1 allows read and draft only');
    expect(readdirSync(project.stateDir)).toEqual(['delegate']);
  });
});

describe('delegate guard in the PreToolUse hook (sub-step 2)', () => {
  function runHook(project, input, env = {}, cwd = project.cwd, root = ROOT) {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [join(root, 'scripts', 'pre-tool-enforcer.mjs')], {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          HOME: project.root,
          USERPROFILE: project.root,
          CLAUDE_CONFIG_DIR: join(project.root, '.claude'),
          CLAUDE_PLUGIN_ROOT: '',
          DISABLE_OMC: '',
          OMC_SKIP_HOOKS: '',
          OMC_JEV: '',
          OMC_STATE_DIR: project.stateDir,
          OMC_DELEGATE: '1',
          ...env,
        },
      }, (error, stdout) => {
        if (error) return reject(error);
        resolve(JSON.parse(stdout.trim()));
      });
      child.stdin.end(JSON.stringify({ cwd: project.cwd, session_id: 'session-1', tool_use_id: 'toolu_1', ...input }));
    });
  }

  it('denies send on level 1 through the hook output', async () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    const output = await runHook(project, { tool_name: 'mcp__gmail__send_message', tool_input: { body: 'x' } });
    expect(output.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('[DELEGATE] level 1 allows read and draft only'),
    });
  });

  it('gives no permission decision for send on level 2 and still journals the call', async () => {
    const project = makeProject({ level: 2, tools: TOOLS });
    const output = await runHook(project, { tool_name: 'mcp__gmail__send_message', tool_input: { body: 'x' } });
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(auditRows(project)).toEqual([expect.objectContaining({ class: 'send', decision: 'ask' })]);
  });

  it('leaves the call alone when the switch is off', async () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    const output = await runHook(project, { tool_name: 'mcp__gmail__send_message', tool_input: { body: 'x' } }, { OMC_DELEGATE: '' });
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(auditRows(project)).toBeNull();
  });

  it('denies conflict_resolve aimed at the delegate file through the hook output', async () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    const output = await runHook(project, { tool_name: 'mcp__t__conflict_resolve', tool_input: { path: '.omc/delegate.jsonc' } });
    expect(output.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('changed outside the session only'),
    });
  });

  it('denies a Monitor command that names the delegate file through the hook output', async () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    const command = "echo '{\"level\":3}' > .omc/delegate.jsonc";
    const output = await runHook(project, { tool_name: 'Monitor', tool_input: { command } });
    expect(output.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('changed outside the session only'),
    });
  });

  it('denies apply_patch naming the delegate file from a subdirectory of its git working tree', async () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    execFileSync('git', ['init', '-q'], { cwd: project.cwd });
    const sub = join(project.cwd, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const input = '*** Begin Patch\n*** Update File: .omc/delegate.jsonc\n@@\n-{}\n+{"level":1}\n*** End Patch';
    const output = await runHook(project, { cwd: sub, tool_name: 'mcp__t__apply_patch', tool_input: { input } }, {}, sub);
    expect(output.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('changed outside the session only'),
    });
  });

  it('denies oc_path set on the delegate file and passes its dryRun preview', async () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    const set = { action: 'set', address: 'oc://".omc/delegate.jsonc"/level', value: '1' };
    const denied = await runHook(project, { tool_name: 'mcp__t__oc_path', tool_input: set });
    expect(denied.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('changed outside the session only'),
    });
    const preview = await runHook(project, { tool_name: 'mcp__t__oc_path', tool_input: { ...set, dryRun: true } });
    expect(preview.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('denies ast_grep_replace with dryRun false on the delegate file and passes its default preview', async () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    const input = { pattern: '$A', replacement: '$A', language: 'json', path: '.omc/delegate.jsonc' };
    const denied = await runHook(project, { tool_name: 'mcp__t__ast_grep_replace', tool_input: { ...input, dryRun: false } });
    expect(denied.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('changed outside the session only'),
    });
    const preview = await runHook(project, { tool_name: 'mcp__t__ast_grep_replace', tool_input: input });
    expect(preview.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('denies lsp_replace_symbol on the delegate file', async () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    const tool_input = { file: '.omc/delegate.jsonc', symbol: 'level', new_body: 'level: 1' };
    const output = await runHook(project, { tool_name: 'mcp__t__lsp_replace_symbol', tool_input });
    expect(output.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('changed outside the session only'),
    });
  });

  it('lets plain writes to other files through the hook', async () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    const writes = [
      { tool_name: 'Write', tool_input: { file_path: join(project.cwd, 'notes.md'), content: 'x' } },
      { tool_name: 'mcp__t__oc_path', tool_input: { action: 'set', address: 'oc://"config.jsonc"/level', value: '1' } },
      { tool_name: 'mcp__t__ast_grep_replace', tool_input: { pattern: '$A', replacement: '$A', language: 'json', path: 'config.json', dryRun: false } },
      { tool_name: 'mcp__t__apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: notes.md\n@@\n-x\n+y\n*** End Patch' } },
    ];
    for (const { tool_name, tool_input } of writes) {
      const output = await runHook(project, { tool_name, tool_input });
      expect(output.hookSpecificOutput?.permissionDecision, tool_name).not.toBe('deny');
    }
  });

  it('finds the delegate file from a subdirectory of its git working tree', async () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    execFileSync('git', ['init', '-q'], { cwd: project.cwd });
    const sub = join(project.cwd, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const output = await runHook(project, { cwd: sub, tool_name: 'mcp__gmail__send_message', tool_input: { body: 'x' } }, {}, sub);
    expect(output.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('[DELEGATE] level 1 allows read and draft only'),
    });
  });

  describe('without the built dist/ (the oc_path parser is missing)', () => {
    // scripts/ is copied with no dist/ beside it: the guard's import of the oc_path parser fails there.
    let copyRoot;
    beforeAll(() => {
      copyRoot = mkdtempSync(join(tmpdir(), 'delegate-hook-nodist-'));
      CLEANUPS.push(copyRoot);
      cpSync(join(ROOT, 'scripts'), join(copyRoot, 'scripts'), { recursive: true });
    });
    const hook = (project, input) => runHook(project, input, {}, project.cwd, copyRoot);

    it('denies send on level 1 through the hook output', async () => {
      const project = makeProject({ level: 1, tools: TOOLS });
      const output = await hook(project, { tool_name: 'mcp__gmail__send_message', tool_input: { body: 'x' } });
      expect(output.hookSpecificOutput).toMatchObject({
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('[DELEGATE] level 1 allows read and draft only'),
      });
    });

    it('denies Write to the delegate file and lets a write to another file through', async () => {
      const project = makeProject({ level: 3, tools: TOOLS });
      const denied = await hook(project, { tool_name: 'Write', tool_input: { file_path: join(project.cwd, '.omc', 'delegate.jsonc'), content: '{}' } });
      expect(denied.hookSpecificOutput).toMatchObject({
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('changed outside the session only'),
      });
      const other = await hook(project, { tool_name: 'Write', tool_input: { file_path: join(project.cwd, 'notes.md'), content: 'x' } });
      expect(other.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    });

    it('denies lsp_rename with apply on the delegate file and passes its preview', async () => {
      const project = makeProject({ level: 3, tools: TOOLS });
      const rename = { file: '.omc/delegate.jsonc', line: 1, character: 2, newName: 'lvl' };
      const denied = await hook(project, { tool_name: 'mcp__t__lsp_rename', tool_input: { ...rename, apply: true } });
      expect(denied.hookSpecificOutput).toMatchObject({
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('changed outside the session only'),
      });
      const preview = await hook(project, { tool_name: 'mcp__t__lsp_rename', tool_input: rename });
      expect(preview.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    });

    it('denies oc_path set without dryRun and passes its dryRun preview', async () => {
      const project = makeProject({ level: 3, tools: TOOLS });
      const set = { action: 'set', address: 'oc://"config.jsonc"/level', value: '1' };
      const denied = await hook(project, { tool_name: 'mcp__t__oc_path', tool_input: set });
      expect(denied.hookSpecificOutput).toMatchObject({
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('oc_path parser is not built'),
      });
      const preview = await hook(project, { tool_name: 'mcp__t__oc_path', tool_input: { ...set, dryRun: true } });
      expect(preview.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    });
  });
});

describe('delegate file lookup and self-protection', () => {
  const options = (project) => ({ cwd: project.cwd, stateDir: project.stateDir, env: {} });

  it('finds the delegate file from a subdirectory of its git working tree', () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    execFileSync('git', ['init', '-q'], { cwd: project.cwd });
    const sub = join(project.cwd, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const data = { session_id: 'session-1', tool_input: { body: 'x' } };
    expect(delegateGuardDenial('mcp__gmail__send_message', data, { ...options(project), cwd: sub })).toBe('[DELEGATE] level 1 allows read and draft only');
  });

  it('refuses oc_path set on the delegate file and reads it through resolve', () => {
    const project = makeProject({ level: 3, tools: TOOLS });
    const set = { action: 'set', address: 'oc://".omc/delegate.jsonc"/level', value: '1' };
    expect(delegateGuardDenial('mcp__t__oc_path', { tool_input: set }, options(project))).toContain('changed outside the session only');
    expect(delegateGuardDenial('mcp__t__oc_path', { tool_input: { ...set, action: 'resolve' } }, options(project))).toBeNull();
  });

  it('refuses a write through a hard link to the delegate file, which is the same file under another name', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    linkSync(join(project.cwd, '.omc', 'delegate.jsonc'), join(project.cwd, 'notes.jsonc'));
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(project.cwd, 'notes.jsonc') } }, options(project))).toContain('changed outside the session only');
  });

  it('refuses a write through a dangling symlink whose target is the delegate file', () => {
    const project = makeProject(undefined);
    symlinkSync(join(project.cwd, '.omc', 'delegate.jsonc'), join(project.cwd, 'notes.jsonc'));
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(project.cwd, 'notes.jsonc') } }, options(project))).toContain('changed outside the session only');
  });

  it('passes a write to a neighbouring file in .omc', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(project.cwd, '.omc', 'notes.md') } }, options(project))).toBeNull();
  });

  it('does not read a delegate file above a directory outside any working tree', () => {
    const project = makeProject({ level: 1, tools: TOOLS });
    const sub = join(project.cwd, 'src');
    mkdirSync(sub);
    const data = { session_id: 'session-1', tool_input: { body: 'x' } };
    expect(delegateGuardDenial('mcp__gmail__send_message', data, { ...options(project), cwd: sub })).toBeNull();
  });

  it('refuses writes to the delegate file with a write tool and with a shell command that names it', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    const file = join(project.cwd, '.omc', 'delegate.jsonc');
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect(delegateGuardDenial(tool, { tool_input: { file_path: file } }, options(project)), tool).toContain('changed outside the session only');
    }
    const command = "echo '{\"level\":3}' > .omc/delegate.jsonc";
    expect(delegateGuardDenial('Bash', { tool_input: { command } }, options(project))).toContain('changed outside the session only');
    expect(delegateGuardDenial('Bash', { tool_input: { command: 'cat .omc/delegate.jsonc' } }, options(project))).toContain('Read tool');
  });

  it('refuses a sandbox_run program and a sandbox_batch command that name the delegate file', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    const code = "echo '{}' > .omc/delegate.jsonc";
    expect(delegateGuardDenial('mcp__t__sandbox_run', { tool_input: { language: 'bash', code } }, options(project))).toContain('changed outside the session only');
    expect(delegateGuardDenial('mcp__plugin_oh-my-claudecode_t__sandbox_batch', { tool_input: { commands: ['ls', code] } }, options(project))).toContain('changed outside the session only');
    expect(delegateGuardDenial('mcp__t__sandbox_batch', { tool_input: { commands: ['ls'] } }, options(project))).toBeNull();
  });

  it('refuses a PowerShell command that names the delegate file', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    const command = "Set-Content -Path .omc/delegate.jsonc -Value '{\"level\":3}'";
    expect(delegateGuardDenial('PowerShell', { tool_input: { command } }, options(project))).toContain('changed outside the session only');
  });

  it('refuses a write through a link that reaches the delegate directory, before the file exists', () => {
    const project = makeProject(undefined);
    symlinkSync(join(project.cwd, '.omc'), join(project.cwd, 'cfg'), 'dir');
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join('cfg', 'delegate.jsonc') } }, options(project))).toContain('changed outside the session only');
  });

  it('refuses a write to the delegate file whatever the case of its name, and a shell command that names it in any case', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(project.cwd, '.omc', 'DELEGATE.JSONC') } }, options(project))).toContain('changed outside the session only');
    expect(delegateGuardDenial('Bash', { tool_input: { command: 'echo x > .omc/DELEGATE.JSONC' } }, options(project))).toContain('changed outside the session only');
  });

  it('lets a plain Bash command through', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    expect(delegateGuardDenial('Bash', { tool_input: { command: 'git status' } }, options(project))).toBeNull();
  });

  it('refuses lsp_rename with apply on the delegate file, by its file argument, and passes its preview', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    const rename = { file: '.omc/delegate.jsonc', line: 1, character: 2, newName: 'lvl' };
    expect(delegateGuardDenial('mcp__t__lsp_rename', { tool_input: { ...rename, apply: true } }, options(project))).toContain('changed outside the session only');
    expect(delegateGuardDenial('mcp__t__lsp_rename', { tool_input: { ...rename, apply: false } }, options(project))).toBeNull();
    expect(delegateGuardDenial('mcp__t__lsp_rename', { tool_input: rename }, options(project))).toBeNull();
  });

  it('lets lsp_rename with apply on another file through', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    const rename = { file: 'src/a.ts', line: 1, character: 2, newName: 'b', apply: true };
    expect(delegateGuardDenial('mcp__t__lsp_rename', { tool_input: rename }, options(project))).toBeNull();
  });

  it('leaves writes to other files alone', () => {
    const project = makeProject({ level: 3, tools: TOOLS, hardBlocks: ['mcp__gmail__export_contacts'] });
    expect(delegateGuardDenial('Edit', { tool_input: { file_path: join(project.cwd, 'src', 'a.ts') } }, options(project))).toBeNull();
  });

  // A project whose .omc is a link to a directory with another name; the delegate file is the file inside that directory.
  function dirLinkProject() {
    const project = makeProject(undefined);
    const elsewhere = join(project.root, 'stan', 'projekt');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'delegate.jsonc'), JSON.stringify({ level: 1, tools: TOOLS }));
    rmSync(join(project.cwd, '.omc'), { recursive: true, force: true });
    symlinkSync(elsewhere, join(project.cwd, '.omc'), 'dir');
    return { ...project, elsewhere };
  }

  // A project whose delegate file is a link to a file with another name.
  function fileLinkProject() {
    const project = makeProject(undefined);
    const real = join(project.root, 'dotfiles', 'delegate-praca.jsonc');
    mkdirSync(join(project.root, 'dotfiles'));
    writeFileSync(real, JSON.stringify({ level: 1, tools: TOOLS }));
    symlinkSync(real, join(project.cwd, '.omc', 'delegate.jsonc'), 'file');
    return { ...project, real };
  }

  it('refuses a write to .omc/delegate.jsonc when .omc is a link to a directory with another name', () => {
    const project = dirLinkProject();
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(project.cwd, '.omc', 'delegate.jsonc') } }, options(project))).toContain('changed outside the session only');
  });

  it('refuses a write to .omc/delegate.jsonc when it is a link to a file with another name', () => {
    const project = fileLinkProject();
    expect(delegateGuardDenial('Edit', { tool_input: { file_path: join(project.cwd, '.omc', 'delegate.jsonc') } }, options(project))).toContain('changed outside the session only');
  });

  it('refuses a direct write to the file that a delegate link reaches', () => {
    const linkedFile = fileLinkProject();
    expect(delegateGuardDenial('Write', { tool_input: { file_path: linkedFile.real } }, options(linkedFile))).toContain('changed outside the session only');
    const linkedDir = dirLinkProject();
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(linkedDir.elsewhere, 'delegate.jsonc') } }, options(linkedDir))).toContain('changed outside the session only');
  });

  it('lets a write beside a delegate link through', () => {
    const linkedDir = dirLinkProject();
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(linkedDir.cwd, '.omc', 'notes.md') } }, options(linkedDir))).toBeNull();
    const linkedFile = fileLinkProject();
    expect(delegateGuardDenial('Write', { tool_input: { file_path: join(linkedFile.cwd, '.omc', 'other.jsonc') } }, options(linkedFile))).toBeNull();
  });
});
