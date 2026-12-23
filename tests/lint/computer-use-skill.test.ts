import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFrontmatter } from '../../src/utils/frontmatter.js';
import { DENIED_APPS, DENIED_PROGRAMS } from '../../scripts/computer-guard.mjs';
import { TREE_BUDGET_BYTES, computerFailureNote } from '../../scripts/computer-observe.mjs';
import { isComputerTool } from '../../scripts/lib/computer-use.mjs';

const REPO = join(import.meta.dirname, '../..');
const SKILL_MD = join(REPO, 'skills/computer-use/SKILL.md');
const SKILL_BYTE_LIMIT = 5200;
const DESCRIPTION_BYTE_LIMIT = 240;
const COMPUTER_TOOL = 'mcp__qwen-cua-driver__get_window_state';
// The failure codes the skill lists, each of which must yield a state note for a computer tool.
const FAILURE_CODES = ['window_not_found', 'permission_denied'];
// The error codes of the driver, each of which must yield a state note although the skill does not list it.
const DRIVER_CODES = [
  'window_target_not_found',
  'window_id_not_found',
  'px_window_not_found',
  'accessibility_permission_denied',
  'screen_recording_permission_denied',
];
// The source files the skill names as the contract.
const NAMED_FILES = ['scripts/computer-guard.mjs', 'scripts/computer-observe.mjs', 'scripts/lib/computer-use.mjs', 'src/cli/commands/gui.ts'];

describe('computer-use skill', () => {
  it('ships SKILL.md with name computer-use and a description within the shim budget', () => {
    expect(existsSync(SKILL_MD), 'skills/computer-use/SKILL.md exists').toBe(true);
    const { metadata } = parseFrontmatter(readFileSync(SKILL_MD, 'utf-8'));
    expect(metadata.name).toBe('computer-use');
    expect(typeof metadata.description).toBe('string');
    expect(Buffer.byteLength(metadata.description as string)).toBeGreaterThan(0);
    expect(Buffer.byteLength(metadata.description as string)).toBeLessThanOrEqual(DESCRIPTION_BYTE_LIMIT);
    // Model-invoked: the description is the trigger, so the skill must not be manual-only.
    expect(metadata['disable-model-invocation']).not.toBe(true);
  });

  it('keeps SKILL.md within the body size limit', () => {
    expect(Buffer.byteLength(readFileSync(SKILL_MD, 'utf-8'))).toBeLessThanOrEqual(SKILL_BYTE_LIMIT);
  });

  it('documents the opt-in switch, the guard denials and the observation budget the tree implements', () => {
    const body = readFileSync(SKILL_MD, 'utf-8');
    for (const term of [
      'OMC_COMPUTER=1',
      'omc gui install',
      'get_window_state',
      'launch_app',
      'type_text',
      'DENIED_APPS',
      'credential',
      String(TREE_BUDGET_BYTES),
      'focused',
      'window_not_found',
      'permission_denied',
    ]) {
      expect(body, `SKILL.md names ${term}`).toContain(term);
    }
  });

  it('names the guard and cut lists and the files that define them, and the lists are not empty', () => {
    const body = readFileSync(SKILL_MD, 'utf-8');
    for (const name of ['DENIED_APPS', 'DENIED_PROGRAMS', 'TREE_BUDGET_BYTES']) {
      expect(body, `SKILL.md names ${name}`).toContain(name);
    }
    for (const file of NAMED_FILES) {
      expect(body, `SKILL.md names ${file}`).toContain(file);
      expect(existsSync(join(REPO, file)), `${file} exists`).toBe(true);
    }
    expect(DENIED_APPS.length).toBeGreaterThan(0);
    expect(DENIED_PROGRAMS.length).toBeGreaterThan(0);
    expect(TREE_BUDGET_BYTES).toBeGreaterThan(0);
  });

  it('gives a state note for every failure code the skill lists', () => {
    const body = readFileSync(SKILL_MD, 'utf-8');
    for (const code of FAILURE_CODES) {
      expect(body, `SKILL.md lists ${code}`).toContain(code);
      expect(computerFailureNote(COMPUTER_TOOL, code), code).not.toBe('');
    }
    expect(computerFailureNote(COMPUTER_TOOL, 'the window is stale or no longer running'), 'stale window').not.toBe('');
    for (const code of DRIVER_CODES) {
      expect(computerFailureNote(COMPUTER_TOOL, code), code).not.toBe('');
    }
    expect(computerFailureNote('Bash', 'window_target_not_found')).toBe('');
  });

  it('matches a tool by the server segment of its name, with the same matcher in the PreToolUse hook', () => {
    const hooks = JSON.parse(readFileSync(join(REPO, 'hooks/hooks.json'), 'utf-8')).hooks.PreToolUse as Array<{
      matcher: string;
      hooks: Array<{ args?: string[] }>;
    }>;
    const entry = hooks.find(item => item.hooks.some(hook => hook.args?.at(-1)?.endsWith('computer-guard.mjs')));
    expect(entry?.matcher).toBe('^mcp__(?:(?!__).)*[Cc][Uu][Aa]');
    const names = {
      'mcp__qwen-cua-driver__type_text': true,
      'mcp__CUA__type_text': true,
      'mcp__Qwen-Cua-Driver__type_text': true,
      mcp__cua__get_window_state: true,
      mcp__my_cua__type_text: true,
      mcp__ops__evacuate_nodes: false,
      Bash: false,
    };
    for (const [name, expected] of Object.entries(names)) {
      expect(isComputerTool(name), name).toBe(expected);
      expect(new RegExp(entry!.matcher).test(name), name).toBe(expected);
    }
  });

  it('names no driver tool or field that the tree does not implement', () => {
    const body = readFileSync(SKILL_MD, 'utf-8');
    // Verdict fields, element addressing, delivery modes and recording exist only in the upstream driver, not in this tree.
    for (const absent of ['element_index', 'delivery_mode', 'suspected_noop', 'verify_state', 'start_recording', 'replay_trajectory', 'bring_to_front', 'computer_use(']) {
      expect(body, `SKILL.md must not name ${absent}`).not.toContain(absent);
    }
  });

  it('attributes the adapted ideas to the MIT-licensed Hermes Agent skill', () => {
    expect(readFileSync(SKILL_MD, 'utf-8')).toMatch(/Hermes Agent[\s\S]*MIT|MIT[\s\S]*Hermes Agent/);
  });
});
