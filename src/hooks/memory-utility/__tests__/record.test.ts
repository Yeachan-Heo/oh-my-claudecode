import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fsp from 'fs/promises';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { wikiAddTool } from '../../../tools/wiki-tools.js';
import { wikiClaimTool, wikiClaimsTool, wikiEvidenceTool } from '../../../tools/wiki-claims-tools.js';
import { clearWorktreeCache, getOmcRoot } from '../../../lib/worktree-paths.js';
import { memoryStateRoot, resolveMemoryLocation } from '../../../lib/memory-location.js';
import { saveProjectMemory } from '../../project-memory/storage.js';
import { emptyState, writeState as writeRecallState } from '../../memory-recall/state.js';
import { writePage } from '../../wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../wiki/types.js';
import { recordFeedback, recordOwnerCorrection, recordPostTool, type PostToolEvent } from '../record.js';
import { recordOwnerCorrectionEvent, recordPostToolEvent } from '../bridge.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { readObservations } from '../../../lib/memory-utility/observations.js';
import { loadProjection, utilityEffects } from '../../../lib/memory-utility/projection.js';

const SESSION = 'session-utility-1';
const TEST_COMMAND = 'npm test';
const WIKI_QUERY = 'mcp__plugin_oh-my-claudecode_t__wiki_query';
const WIKI_READ = 'mcp__plugin_oh-my-claudecode_t__wiki_read';
const WIKI_CLAIMS = 'mcp__plugin_oh-my-claudecode_t__wiki_claims';

let root: string;
let home: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedConfig: string | undefined;
let savedCeiling: string | undefined;

beforeEach(async () => {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  root = realpathSync(await fsp.mkdtemp(path.join(os.homedir(), 'utility-root-')));
  home = await fsp.mkdtemp(path.join(os.homedir(), 'utility-home-'));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedConfig = process.env.CLAUDE_CONFIG_DIR;
  savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  // The test folders sit in the home directory, which may be a repository (dotfiles). Git stops at their parent folder,
  // so no test folder finds a repository above it.
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  // The home directory of the test on every platform: os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

function bashEvent(command: string, failed: boolean): PostToolEvent {
  return {
    sessionId: SESSION,
    toolName: 'Bash',
    toolInput: { command },
    responseText: failed ? 'Error: Exit code 1' : 'ok',
    bashOutcome: failed ? 'failed' : 'passed',
  };
}

function queryEvent(file: string): PostToolEvent {
  return {
    sessionId: SESSION,
    toolName: WIKI_QUERY,
    toolInput: { query: 'deploy' },
    responseText: `### 1. Deploy (decision, high)\n**File:** ${file} | **Tags:** deploy | **Score:** 1\n`,
    bashOutcome: 'inconclusive',
  };
}

function injected(id: string, turn: number) {
  return { [id]: { turn, sha256: 'a'.repeat(64), preview: 'Deploy notes.' } };
}

function wikiPage(filename: string, title: string, content: string): WikiPage {
  return {
    filename,
    content,
    frontmatter: {
      title,
      tags: [],
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
  };
}

/** A directory under the test root. It is no git repository unless a test makes it one. */
function folder(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  return dir;
}

function projectMemory(projectRoot = root) {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: TEST_COMMAND, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  } as never;
}

describe('post-tool observations', () => {
  it('records one set observation when the test passes after a failure and a recall', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, root, queryEvent('deploy.md'));
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    const rows = readObservations(root);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      scope: 'set',
      memory_ids: ['wiki:deploy'],
      label: 'helpful',
      evidence: 'deterministic_effect',
    });
  });

  it('attributes an indexed wiki_query result by its returned public id, including global and memory entries', async () => {
    await saveProjectMemory(root, projectMemory());
    const indexedEvent: PostToolEvent = {
      sessionId: SESSION,
      toolName: WIKI_QUERY,
      toolInput: { query: 'deploy' },
      responseText: [
        '### 1. Global deploy (decision, high)',
        '**File:** deploy.md | **Tags:** deploy | **Score:** 1',
        '**Id:** global:deploy',
        '**Preview:** Global deploy notes.',
        '',
        '### 2. Deploy directive (uncategorized, unknown)',
        '**File:** project-memory.json | **Tags:** deploy | **Score:** 0.9',
        '**Id:** directive:1700000000000',
      ].join('\n'),
      bashOutcome: 'inconclusive',
    };
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, root, indexedEvent);
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([
      ['directive:1700000000000', 'global:deploy'],
    ]);
  });

  it('canonicalizes a wiki_read given by title to the public page id', async () => {
    writePage(root, wikiPage('deploy-procedure.md', 'Deploy Procedure', 'Deploy notes.'));
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, root, {
      sessionId: SESSION,
      toolName: WIKI_READ,
      toolInput: { page: 'Deploy Procedure' },
      responseText: 'Deploy notes.',
      bashOutcome: 'inconclusive',
    });
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy-procedure']]);
  });

  it('keeps event order when a failure and the following observation overlap asynchronously', async () => {
    await saveProjectMemory(root, projectMemory());
    const failure = recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, root, queryEvent('deploy.md'));
    await failure;
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it('records nothing when the command passes without an earlier failure, or no recall came in between', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root)).toEqual([]);
  });

  it('ignores commands that are neither the project test nor the lint command', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, root, bashEvent('ls', true));
    await recordPostTool(root, root, queryEvent('deploy.md'));
    await recordPostTool(root, root, bashEvent('ls', false));

    expect(readObservations(root)).toEqual([]);
  });

  it('counts the items the recall hook injected since the failure as recalled', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    writeRecallState(root, SESSION, { ...emptyState(), turn: 1, injected: injected('wiki:deploy', 1) });
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it('counts an item the judge or the reranker injected since the failure as recalled', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
    writeRecallState(root, SESSION, { ...emptyState(), turn: 1, freeInjected: injected('wiki:deploy', 1) });
    await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it('reads the claim ids of a real wiki_claims result', async () => {
    const savedClaims = process.env.OMC_WIKI_CLAIMS;
    const originalCwd = process.cwd();
    process.env.OMC_WIKI_CLAIMS = '1';
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
      mkdirSync(path.join(root, 'docs'));
      writeFileSync(path.join(root, 'docs', 'a.md'), 'one\ntwo\nthree\n');
      execFileSync('git', ['add', 'docs/a.md'], { cwd: root });
      execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: root });
      process.chdir(root);
      clearWorktreeCache();

      await wikiAddTool.handler({ title: 'Auth', content: 'Login notes.', tags: ['memory'], workingDirectory: root });
      const evidence = await wikiEvidenceTool.handler({
        action: 'attach', kind: 'file', path: 'docs/a.md', privacyTier: 'internal', workingDirectory: root,
      });
      const evidenceId = (JSON.parse(evidence.content[0].text) as { id: string }).id;
      const added = await wikiClaimTool.handler({
        action: 'add',
        requestId: 'utility-claim-1',
        subject: 'auth.md',
        text: 'Login is rate limited.',
        claimKind: 'fact',
        assertionOrigin: 'source',
        evidence: [evidenceId],
        workingDirectory: root,
      });
      const claimId = (JSON.parse(added.content[0].text) as { claimIds: string[] }).claimIds[0];
      const found = await wikiClaimsTool.handler({ query: 'rate limited', mode: 'raw-claim', workingDirectory: root });
      expect(JSON.parse(found.content[0].text)).toMatchObject({ claims: [{ matchedClaimId: claimId }] });

      await saveProjectMemory(root, projectMemory());
      await recordPostTool(root, root, bashEvent(TEST_COMMAND, true));
      await recordPostTool(root, root, {
        sessionId: SESSION,
        toolName: WIKI_CLAIMS,
        toolInput: { query: 'rate limited' },
        responseText: JSON.stringify(found.content),
        bashOutcome: 'inconclusive',
      });
      await recordPostTool(root, root, bashEvent(TEST_COMMAND, false));

      expect(readObservations(root)).toEqual([
        expect.objectContaining({
          scope: 'set',
          memory_ids: [`claim:${claimId}`],
          label: 'helpful',
          evidence: 'deterministic_effect',
        }),
      ]);
    } finally {
      process.chdir(originalCwd);
      clearWorktreeCache();
      if (savedClaims === undefined) delete process.env.OMC_WIKI_CLAIMS;
      else process.env.OMC_WIKI_CLAIMS = savedClaims;
    }
  });
});

describe('owner corrections', () => {
  beforeEach(() => {
    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, injected: injected('wiki:deploy', 2) });
  });

  it('records a harmful owner correction against an injected item that the prompt names', () => {
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'deploy jest nieaktualne' });

    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });

  it('does not take a longer id that starts with an injected id for a reference to it', () => {
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'wiki:deploy-old jest nieaktualna' });

    expect(readObservations(root)).toEqual([]);
  });

  it('records nothing for a correction that names no injected item, or for a system prompt', () => {
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'to jest nieprawda, popraw kod w module' });
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: '<task-notification> deploy jest nieaktualne' });

    expect(readObservations(root)).toEqual([]);
  });

  it('records nothing when a correction phrase is about something else and only shares the page slug', () => {
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'the deploy script output is wrong, fix it' });

    expect(readObservations(root)).toEqual([]);
  });

  it('ignores a correction and item name that appear only inside a pasted_content block', () => {
    recordOwnerCorrection(root, root, {
      sessionId: SESSION,
      prompt: 'the deploy notes look fine. <pasted_content>wiki:deploy is wrong.</pasted_content>',
    });
    recordOwnerCorrection(root, root, {
      sessionId: SESSION,
      prompt: 'wiki:deploy <pasted_content>is wrong</pasted_content>',
    });
    recordOwnerCorrection(root, root, {
      sessionId: SESSION,
      prompt: 'this is wrong <pasted_content>wiki:deploy</pasted_content>',
    });

    expect(readObservations(root)).toEqual([]);
  });

  it('records a correction written beside a pasted_content block', () => {
    recordOwnerCorrection(root, root, {
      sessionId: SESSION,
      prompt: '<pasted_content>deploy</pasted_content>\ndeploy jest nieaktualne',
    });

    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });

  it('records nothing for a plain sentence or a question that only shares the page slug', () => {
    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, injected: { ...injected('wiki:test', 2), ...injected('wiki:deploy', 2) } });
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'the unit test is wrong, fix the expected value' });
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'the output of the deploy is wrong' });
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'czy deploy jest nieaktualne?' });

    expect(readObservations(root)).toEqual([]);
  });

  it('takes nieprawda as a correction, as it takes nieprawdziwe', () => {
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'deploy to nieprawda' });

    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });

  it('records a correction that names the injected item by its full id', () => {
    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, injected: injected('note:1700000000000', 2) });
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'note:1700000000000 is wrong, fix it' });

    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['note:1700000000000'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });

  it('records a correction against an item the judge or the reranker injected', () => {
    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, freeInjected: injected('wiki:deploy', 2) });
    recordOwnerCorrection(root, root, { sessionId: SESSION, prompt: 'deploy jest nieaktualne' });

    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });
});

describe('owner feedback', () => {
  beforeEach(() => {
    writePage(root, wikiPage('deploy.md', 'Deploy', 'Deploy notes.'));
  });

  it('records the verdict as an owner correction on one item, outdated counting as harmful', () => {
    recordFeedback(root, { id: 'wiki:deploy', verdict: 'outdated' });
    recordFeedback(root, { id: 'note:1700000000000', verdict: 'helpful' });

    expect(readObservations(root).map(row => [row.memory_ids[0], row.label, row.evidence, row.scope])).toEqual([
      ['wiki:deploy', 'harmful', 'owner_correction', 'item'],
      ['note:1700000000000', 'helpful', 'owner_correction', 'item'],
    ]);
  });

  it('refuses an id that is not a memory item id', () => {
    expect(() => recordFeedback(root, { id: 'deploy', verdict: 'harmful' })).toThrow(/memory item id/);
  });

  it('refuses a wiki id whose page does not exist, and a verdict outside helpful, harmful and outdated', () => {
    expect(() => recordFeedback(root, { id: 'wiki:missing', verdict: 'harmful' })).toThrow(/no wiki page for wiki:missing/);
    expect(() => recordFeedback(root, { id: 'wiki:deploy', verdict: 'useful' as never })).toThrow(/verdict must be/);
    expect(readObservations(root)).toEqual([]);
  });

  it('takes a page id written with its .md name as the same item', () => {
    recordFeedback(root, { id: 'wiki:deploy.md', verdict: 'helpful' });

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it('rebuilds the projection after each recorded observation', () => {
    recordFeedback(root, { id: 'wiki:deploy', verdict: 'harmful' });

    expect(loadProjection(root)?.subjects).toHaveLength(1);
    expect(utilityEffects(root).get('wiki:deploy')?.attenuated).toBe(true);
  });
});

describe('bridge roots for a hook cwd in a subdirectory', () => {
  function repoWithSubdir(): string {
    execFileSync('git', ['init', '-q'], { cwd: root });
    clearWorktreeCache();
    const sub = path.join(root, 'src');
    mkdirSync(sub);
    return sub;
  }

  it('reads the watched tests command and recall state at the repository root', async () => {
    const sub = repoWithSubdir();
    await saveProjectMemory(root, projectMemory());
    const saved = process.env.OMC_MEMORY_UTILITY;
    process.env.OMC_MEMORY_UTILITY = '1';
    try {
      await recordPostToolEvent({ cwd: sub, ...bashEvent(TEST_COMMAND, true) });
      writeRecallState(root, SESSION, { ...emptyState(), turn: 1, injected: injected('wiki:deploy', 1) });
      await recordPostToolEvent({ cwd: sub, ...bashEvent(TEST_COMMAND, false) });

      expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
    } finally {
      if (saved === undefined) delete process.env.OMC_MEMORY_UTILITY;
      else process.env.OMC_MEMORY_UTILITY = saved;
    }
  });

  it('reads the injected item ids at the repository root for an owner correction', () => {
    const sub = repoWithSubdir();
    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, injected: injected('wiki:deploy', 2) });
    const saved = process.env.OMC_MEMORY_UTILITY;
    process.env.OMC_MEMORY_UTILITY = '1';
    try {
      recordOwnerCorrectionEvent({ cwd: sub, sessionId: SESSION, prompt: 'deploy jest nieaktualne' });

      expect(readObservations(root)).toEqual([
        expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
      ]);
    } finally {
      if (saved === undefined) delete process.env.OMC_MEMORY_UTILITY;
      else process.env.OMC_MEMORY_UTILITY = saved;
    }
  });

  it('records no post-tool observations while the session is off-record', async () => {
    const sub = repoWithSubdir();
    await saveProjectMemory(root, projectMemory());
    const savedUtility = process.env.OMC_MEMORY_UTILITY;
    const savedOffRecord = process.env.OMC_OFF_RECORD;
    process.env.OMC_MEMORY_UTILITY = '1';
    process.env.OMC_OFF_RECORD = '1';
    setOffRecord({ sessionId: SESSION, offRecord: true });
    try {
      await recordPostToolEvent({ cwd: sub, ...bashEvent(TEST_COMMAND, true) });
      writeRecallState(root, SESSION, { ...emptyState(), turn: 1, injected: injected('wiki:deploy', 1) });
      await recordPostToolEvent({ cwd: sub, ...bashEvent(TEST_COMMAND, false) });

      expect(readObservations(root)).toEqual([]);
    } finally {
      setOffRecord({ sessionId: SESSION, offRecord: false });
      if (savedOffRecord === undefined) delete process.env.OMC_OFF_RECORD;
      else process.env.OMC_OFF_RECORD = savedOffRecord;
      if (savedUtility === undefined) delete process.env.OMC_MEMORY_UTILITY;
      else process.env.OMC_MEMORY_UTILITY = savedUtility;
    }
  });
});

describe('bridge under OMC_MEMORY=1', () => {
  let savedMemory: string | undefined;
  let savedUtility: string | undefined;

  beforeEach(() => {
    savedMemory = process.env.OMC_MEMORY;
    savedUtility = process.env.OMC_MEMORY_UTILITY;
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_UTILITY = '1';
  });

  afterEach(() => {
    if (savedMemory === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = savedMemory;
    if (savedUtility === undefined) delete process.env.OMC_MEMORY_UTILITY;
    else process.env.OMC_MEMORY_UTILITY = savedUtility;
  });

  it('writes the observations of a linked worktree to the shared repository root', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const linked = path.join(home, 'linked');
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: root });
    clearWorktreeCache();
    await saveProjectMemory(root, projectMemory());

    await recordPostToolEvent({ cwd: linked, ...bashEvent(TEST_COMMAND, true) });
    writeRecallState(root, SESSION, { ...emptyState(), turn: 1, injected: injected('wiki:deploy', 1) });
    await recordPostToolEvent({ cwd: linked, ...bashEvent(TEST_COMMAND, false) });

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
    expect(existsSync(path.join(root, '.omc', 'state', 'sessions', SESSION, 'memory-utility.json'))).toBe(true);
    expect(existsSync(path.join(linked, '.omc'))).toBe(false);
  });

  it('refuses the home directory: no observation, no state and no throw', async () => {
    await expect(recordPostToolEvent({ cwd: home, ...bashEvent(TEST_COMMAND, true) })).resolves.toBeUndefined();
    expect(() => recordOwnerCorrectionEvent({ cwd: home, sessionId: SESSION, prompt: 'deploy jest nieaktualne' })).not.toThrow();

    expect(readdirSync(home)).toEqual([]);
  });

  it('keeps the observations and the ratings of two folders without git apart', async () => {
    const a = folder('a');
    const b = folder('b');
    writePage(a, wikiPage('deploy.md', 'Deploy', 'Deploy notes.'));
    writeRecallState(a, SESSION, { ...emptyState(), turn: 2, injected: injected('wiki:deploy', 2) });
    recordOwnerCorrectionEvent({ cwd: a, sessionId: SESSION, prompt: 'deploy jest nieaktualne' });
    recordFeedback(a, { id: 'wiki:deploy', verdict: 'helpful' });
    // The same correction in the other folder names nothing there: it has no injected item and no page.
    recordOwnerCorrectionEvent({ cwd: b, sessionId: SESSION, prompt: 'deploy jest nieaktualne' });

    expect(readObservations(a)).toHaveLength(2);
    expect(readObservations(b)).toEqual([]);
    expect(utilityEffects(b).size).toBe(0);
    expect(() => recordFeedback(b, { id: 'wiki:deploy', verdict: 'helpful' })).toThrow(/no wiki page for wiki:deploy/);
    expect(readObservations(b)).toEqual([]);
  });

  it('writes the observations and the post-tool state of a folder under its own .omc only', async () => {
    const a = folder('a');
    writeRecallState(a, SESSION, { ...emptyState(), turn: 2, injected: injected('wiki:deploy', 2) });
    recordOwnerCorrectionEvent({ cwd: a, sessionId: SESSION, prompt: 'deploy jest nieaktualne' });
    await recordPostToolEvent({ cwd: a, ...bashEvent(TEST_COMMAND, true) });

    expect(existsSync(path.join(a, '.omc', 'memory', 'utility', 'observations.jsonl'))).toBe(true);
    const state = path.join(a, '.omc', 'state', 'sessions', SESSION, 'memory-utility.json');
    expect(JSON.parse(await fsp.readFile(state, 'utf-8')).turn).toBe(1);
    expect(existsSync(path.join(home, '.omc'))).toBe(false);
  });
});

describe('memory state root', () => {
  let savedMemory: string | undefined;
  let savedUtility: string | undefined;

  beforeEach(() => {
    savedMemory = process.env.OMC_MEMORY;
    savedUtility = process.env.OMC_MEMORY_UTILITY;
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_UTILITY = '1';
  });

  afterEach(() => {
    if (savedMemory === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = savedMemory;
    if (savedUtility === undefined) delete process.env.OMC_MEMORY_UTILITY;
    else process.env.OMC_MEMORY_UTILITY = savedUtility;
  });

  it('is the omcRoot of the memory location of the directory, and of the project it resolves to', () => {
    const plain = folder('plain');
    const repo = folder('repo');
    const linked = path.join(root, 'linked');
    const bare = path.join(root, 'bare.git');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: repo });
    execFileSync('git', ['init', '-q', '--bare', bare]);
    clearWorktreeCache();

    for (const dir of [plain, repo, linked, bare]) {
      const location = resolveMemoryLocation(dir);
      expect(location.ok).toBe(true);
      if (!location.ok) return;
      expect(memoryStateRoot(dir)).toBe(location.omcRoot);
      expect(memoryStateRoot(dir)).toBe(memoryStateRoot(location.projectRoot));
    }
  });

  it('refuses the home directory with its reason, before it creates anything', () => {
    expect(() => memoryStateRoot(home)).toThrow(/^Memory location refused: /);
    expect(readdirSync(home)).toEqual([]);
  });

  it('is getOmcRoot of the directory without the switch, and the observations stay in it', () => {
    delete process.env.OMC_MEMORY;
    expect(memoryStateRoot(root)).toBe(getOmcRoot(root));

    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, injected: injected('wiki:deploy', 2) });
    recordOwnerCorrectionEvent({ cwd: root, sessionId: SESSION, prompt: 'deploy jest nieaktualne' });

    expect(existsSync(path.join(getOmcRoot(root), 'memory', 'utility', 'observations.jsonl'))).toBe(true);
    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });
});

describe('session state paths', () => {
  it('reads legacy utility state and writes the session-scoped file', async () => {
    const legacy = path.join(getOmcRoot(root), 'state', 'memory-utility.json');
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ turn: 4, recallTurn: 0, failing: [], recalled: [] }));

    await recordPostTool(root, root, { sessionId: SESSION, toolName: 'Bash', toolInput: {}, responseText: '', bashOutcome: 'failed' });

    const sessionState = path.join(getOmcRoot(root), 'state', 'sessions', SESSION, 'memory-utility.json');
    expect(JSON.parse(await fsp.readFile(sessionState, 'utf-8')).turn).toBe(5);
    expect(JSON.parse(await fsp.readFile(legacy, 'utf-8')).turn).toBe(4);
  });
});
