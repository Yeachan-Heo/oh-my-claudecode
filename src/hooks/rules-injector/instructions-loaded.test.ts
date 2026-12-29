import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRulesInjectorHook } from './index.js';
import {
  clearInstructionsLoaded,
  loadInstructionsLoadedRealPaths,
  recordInstructionsLoaded,
} from './instructions-loaded.js';
import { getRulesInjectorStoragePath } from './constants.js';
import { clearInjectedRules } from './storage.js';
import { createDirectoryReadmeInjectorHook } from '../directory-readme-injector/index.js';

const ENV_KEYS = ['OMC_HOME', 'CLAUDE_CONFIG_DIR', 'OMC_RULES_NATIVE_DEDUPE'] as const;
const RULE_BODY = 'NATIVE RULE BODY';
const CURSOR_BODY = 'CURSOR RULE BODY';

describe('InstructionsLoaded journal', () => {
  let root: string;
  let saved: Record<string, string | undefined>;
  let project: string;
  let sessionId: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'instructions-loaded-'));
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.OMC_HOME = join(root, 'omc-home');
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config');
    delete process.env.OMC_RULES_NATIVE_DEDUPE;
    project = join(root, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, 'src'), { recursive: true });
    mkdirSync(join(project, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(project, '.cursor', 'rules'), { recursive: true });
    // `paths` is an alias for `globs` in the rule parser, so the Claude Code rule applies to src/** here.
    writeFileSync(join(project, '.claude', 'rules', 'r.md'), `---\npaths: src/**\n---\n${RULE_BODY}`);
    writeFileSync(join(project, '.cursor', 'rules', 'c.mdc'), `---\nglobs: src/**\n---\n${CURSOR_BODY}`);
    writeFileSync(join(project, 'src', 'a.ts'), 'export {};');
    writeFileSync(join(project, 'src', 'b.ts'), 'export {};');
    sessionId = `journal-${Math.random().toString(36).slice(2)}`;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const injectedForWrite = (sid: string) => createRulesInjectorHook(project)
    .processToolExecution('write', join(project, 'src', 'b.ts'), sid);

  it('gives a rule to the main session and to a subagent once each, and skips a rule the session loaded natively', () => {
    const hook = createRulesInjectorHook(project);
    // A subagent (agent id given) keeps its own injected-rule record, while the journal is read by the session id.
    const write = (agentId?: string) => hook.processToolExecution('write', join(project, 'src', 'b.ts'), sessionId, Infinity, undefined, undefined, agentId);
    expect(write('agent-1')).toContain(RULE_BODY);
    expect(write('agent-1')).not.toContain(RULE_BODY);
    expect(write()).toContain(RULE_BODY);
    expect(write()).not.toContain(RULE_BODY);

    recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'path_glob_match');
    const native = createRulesInjectorHook(project).processToolExecution('write', join(project, 'src', 'b.ts'), sessionId, Infinity, undefined, undefined, 'agent-2');
    expect(native).not.toContain(RULE_BODY);
    expect(native).toContain(CURSOR_BODY);
  });

  describe('journal file', () => {
    it('appends one JSON line with realpath, load_reason and ts', () => {
      const rule = join(project, '.claude', 'rules', 'r.md');
      recordInstructionsLoaded(sessionId, rule, 'path_glob_match', 1234);
      const lines = readFileSync(join(getRulesInjectorStoragePath(), `${sessionId}.instructions-loaded.jsonl`), 'utf-8')
        .trimEnd()
        .split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual({
        realpath: realpathSync(rule),
        load_reason: 'path_glob_match',
        ts: 1234,
      });
    });

    it('stores a symlink by the realpath of its target', () => {
      const target = join(project, '.claude', 'rules', 'r.md');
      const link = join(project, 'linked-rule.md');
      symlinkSync(target, link);
      recordInstructionsLoaded(sessionId, link, 'session_start');
      expect([...loadInstructionsLoadedRealPaths(sessionId)]).toEqual([realpathSync(target)]);
    });

    it('reads an empty set when there is no journal and skips a torn line', () => {
      expect(loadInstructionsLoadedRealPaths(sessionId).size).toBe(0);
      recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'session_start');
      const file = join(getRulesInjectorStoragePath(), `${sessionId}.instructions-loaded.jsonl`);
      writeFileSync(file, `${readFileSync(file, 'utf-8')}{"realpath":"/torn`);
      expect([...loadInstructionsLoadedRealPaths(sessionId)]).toEqual([realpathSync(join(project, '.claude', 'rules', 'r.md'))]);
    });

    it('clears the journal', () => {
      recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'compact');
      clearInstructionsLoaded(sessionId);
      expect(loadInstructionsLoadedRealPaths(sessionId).size).toBe(0);
      expect(existsSync(join(getRulesInjectorStoragePath(), `${sessionId}.instructions-loaded.jsonl`))).toBe(false);
      expect(() => clearInstructionsLoaded(sessionId)).not.toThrow();
    });
  });

  describe('rules injector', () => {
    it('injects both rule sources when the journal is empty', () => {
      const text = injectedForWrite(sessionId);
      expect(text).toContain(RULE_BODY);
      expect(text).toContain(CURSOR_BODY);
    });

    it('leaves out a rule file that Claude Code loaded natively and keeps the other source', () => {
      recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'path_glob_match');
      const text = injectedForWrite(sessionId);
      expect(text).not.toContain(RULE_BODY);
      expect(text).toContain(CURSOR_BODY);
    });

    it('injects the native rule again once the journal is cleared at a compaction', () => {
      recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'path_glob_match');
      clearInstructionsLoaded(sessionId);
      expect(injectedForWrite(sessionId)).toContain(RULE_BODY);
    });

    it('injects a cleared rule again after the injected-rules state is cleared at a compaction', () => {
      expect(injectedForWrite(sessionId)).toContain(CURSOR_BODY);
      expect(injectedForWrite(sessionId)).not.toContain(CURSOR_BODY);
      clearInjectedRules(sessionId);
      expect(injectedForWrite(sessionId)).toContain(CURSOR_BODY);
    });

    it('does not persist journal entries as injected, so a cleared journal does not hide the rule later', () => {
      recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'path_glob_match');
      expect(injectedForWrite(sessionId)).not.toContain(RULE_BODY);
      clearInstructionsLoaded(sessionId);
      // A fresh hook instance reads the persisted session state, which must not contain the journal entry.
      expect(createRulesInjectorHook(project).processToolExecution('write', join(project, 'src', 'b.ts'), sessionId))
        .toContain(RULE_BODY);
    });

    it('injects both sources when OMC_RULES_NATIVE_DEDUPE=0, even with a journal entry', () => {
      recordInstructionsLoaded(sessionId, join(project, '.claude', 'rules', 'r.md'), 'path_glob_match');
      process.env.OMC_RULES_NATIVE_DEDUPE = '0';
      const text = injectedForWrite(sessionId);
      expect(text).toContain(RULE_BODY);
      expect(text).toContain(CURSOR_BODY);
    });
  });

  describe('directory context injector', () => {
    const agentsPath = () => join(project, 'src', 'AGENTS.md');

    beforeEach(() => {
      writeFileSync(agentsPath(), 'NESTED AGENTS BODY');
    });

    it('leaves out an AGENTS.md that is in the journal', () => {
      recordInstructionsLoaded(sessionId, agentsPath(), 'nested_traversal');
      const text = createDirectoryReadmeInjectorHook(project)
        .processToolExecution('read', join(project, 'src', 'a.ts'), sessionId);
      expect(text).not.toContain('NESTED AGENTS BODY');
    });

    it('injects an AGENTS.md that is not in the journal', () => {
      const text = createDirectoryReadmeInjectorHook(project)
        .processToolExecution('read', join(project, 'src', 'a.ts'), sessionId);
      expect(text).toContain('NESTED AGENTS BODY');
    });

    it('injects an AGENTS.md in the journal when OMC_RULES_NATIVE_DEDUPE=0', () => {
      recordInstructionsLoaded(sessionId, agentsPath(), 'nested_traversal');
      process.env.OMC_RULES_NATIVE_DEDUPE = '0';
      const text = createDirectoryReadmeInjectorHook(project)
        .processToolExecution('read', join(project, 'src', 'a.ts'), sessionId);
      expect(text).toContain('NESTED AGENTS BODY');
    });
  });
});
