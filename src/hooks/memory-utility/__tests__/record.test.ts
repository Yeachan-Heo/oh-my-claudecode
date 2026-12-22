import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { saveProjectMemory } from '../../project-memory/storage.js';
import { emptyState, writeState as writeRecallState } from '../../memory-recall/state.js';
import { recordFeedback, recordOwnerCorrection, recordPostTool, type PostToolEvent } from '../record.js';
import { readObservations } from '../../../lib/memory-utility/observations.js';
import { loadProjection, utilityEffects } from '../../../lib/memory-utility/projection.js';

const SESSION = 'session-utility-1';
const TEST_COMMAND = 'npm test';
const WIKI_QUERY = 'mcp__plugin_oh-my-claudecode_t__wiki_query';

let root: string;
let home: string;
let savedHome: string | undefined;
let savedConfig: string | undefined;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'utility-root-'));
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'utility-home-'));
  savedHome = process.env.HOME;
  savedConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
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

function projectMemory() {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: root,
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
    await recordPostTool(root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, queryEvent('deploy.md'));
    await recordPostTool(root, bashEvent(TEST_COMMAND, false));

    const rows = readObservations(root);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      scope: 'set',
      memory_ids: ['wiki:deploy'],
      label: 'helpful',
      evidence: 'deterministic_effect',
    });
  });

  it('records nothing when the command passes without an earlier failure, or no recall came in between', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, bashEvent(TEST_COMMAND, false));
    await recordPostTool(root, bashEvent(TEST_COMMAND, true));
    await recordPostTool(root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root)).toEqual([]);
  });

  it('ignores commands that are neither the project test nor the lint command', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, bashEvent('ls', true));
    await recordPostTool(root, queryEvent('deploy.md'));
    await recordPostTool(root, bashEvent('ls', false));

    expect(readObservations(root)).toEqual([]);
  });

  it('counts the items the recall hook injected since the failure as recalled', async () => {
    await saveProjectMemory(root, projectMemory());
    await recordPostTool(root, bashEvent(TEST_COMMAND, true));
    writeRecallState(root, SESSION, { ...emptyState(), turn: 1, injected: injected('wiki:deploy', 1) });
    await recordPostTool(root, bashEvent(TEST_COMMAND, false));

    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });
});

describe('owner corrections', () => {
  beforeEach(() => {
    writeRecallState(root, SESSION, { ...emptyState(), turn: 2, injected: injected('wiki:deploy', 2) });
  });

  it('records a harmful owner correction against an injected item that the prompt names', () => {
    recordOwnerCorrection(root, { sessionId: SESSION, prompt: 'deploy jest nieaktualne' });

    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });

  it('does not take a longer id that starts with an injected id for a reference to it', () => {
    recordOwnerCorrection(root, { sessionId: SESSION, prompt: 'wiki:deploy-old jest nieaktualna' });

    expect(readObservations(root)).toEqual([]);
  });

  it('records nothing for a correction that names no injected item, or for a system prompt', () => {
    recordOwnerCorrection(root, { sessionId: SESSION, prompt: 'to jest nieprawda, popraw kod w module' });
    recordOwnerCorrection(root, { sessionId: SESSION, prompt: '<task-notification> deploy jest nieaktualne' });

    expect(readObservations(root)).toEqual([]);
  });
});

describe('owner feedback', () => {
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

  it('rebuilds the projection after each recorded observation', () => {
    recordFeedback(root, { id: 'wiki:deploy', verdict: 'harmful' });

    expect(loadProjection(root)?.subjects).toHaveLength(1);
    expect(utilityEffects(root).get('wiki:deploy')?.attenuated).toBe(true);
  });
});
