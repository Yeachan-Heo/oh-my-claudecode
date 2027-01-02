import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fsp from 'fs/promises';
import { realpathSync } from 'fs';
import os from 'os';
import path from 'path';
import { approveEntry } from '../../../features/memory/approvals.js';
import { readEntry } from '../../../features/memory/entries.js';
import { saveProjectMemory } from '../../project-memory/storage.js';
import { writePage } from '../../wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../wiki/types.js';
import { startReadingOf } from '../../memory-recall/candidates.js';
import { flushPendingWrites, handleSubagentStart, type SubagentStartInput } from '../index.js';
// The memory module loads on the first start; importing it here keeps that load out of the start's time budget.
import { taskDecisionsText, taskMemoryText, TASK_MEMORY_BUDGET_MS } from '../../memory-context/index.js';

// Every task start reads the memory of its project through startReadingOf first. A test holds that reading to reach the time limit.
vi.mock('../../memory-recall/candidates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../memory-recall/candidates.js')>();
  return { ...actual, startReadingOf: vi.fn(actual.startReadingOf) };
});

const EXECUTOR = 'oh-my-claudecode:executor';
const HINT = 'Approved decisions are not always in your task prompt; search them with recall_search.';
const OLD = '2000-01-01T00:00:00.000Z';
const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'OMC_MEMORY', 'OMC_RECALL_SEARCH', 'OMC_DISABLE_TOOLS', 'OMC_UNTRUSTED_ENVELOPE', 'EVAL_OMC_UNTRUSTED_ENVELOPE',
] as const;

let root: string;
let home: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  root = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'subagent-memory-root-')));
  home = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'subagent-memory-home-')));
  savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]));
  for (const name of ENV_KEYS) delete process.env[name];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore', windowsHide: true });
});

afterEach(async () => {
  flushPendingWrites();
  for (const name of ENV_KEYS) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

function pageOf(filename: string, title: string, content: string, extra: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return {
    filename,
    content,
    frontmatter: {
      title,
      tags: [],
      created: OLD,
      updated: OLD,
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: 1,
      ...extra,
    },
  };
}

/** Approves a page as memory_save does: with the sha256 of the whole file. */
function approve(filename: string): void {
  const entry = readEntry(root, filename);
  if (entry === null) throw new Error(`no entry ${filename}`);
  approveEntry(root, filename, entry.sha256);
}

/** Writes a page about deploys and approves it. */
function approvedDeploy(): void {
  writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
  approve('deploy.md');
}

/** Saves a project memory whose one directive is the rule a start shows. */
async function saveRule(dir: string, directive: string): Promise<void> {
  await saveProjectMemory(dir, {
    version: '1.0.0', lastScanned: Date.now(), projectRoot: dir,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [], directoryMap: {}, hotPaths: [],
    userDirectives: [{ id: 'd1', timestamp: 1, directive, source: 'explicit', priority: 'high' }],
  } as never);
}

/** Writes a page about deploys with the given summary in `dir`, and approves it as memory_save does. */
function approvedDeployIn(dir: string, summary: string): void {
  writePage(dir, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: summary }));
  const entry = readEntry(dir, 'deploy.md');
  if (entry === null) throw new Error('no entry deploy.md');
  approveEntry(dir, 'deploy.md', entry.sha256);
}

function startOf(agentId: string, prompt?: string): SubagentStartInput {
  return {
    session_id: 'session-subagent-memory',
    transcript_path: '',
    cwd: root,
    permission_mode: 'default',
    hook_event_name: 'SubagentStart',
    agent_id: agentId,
    agent_type: EXECUTOR,
    prompt,
  };
}

describe('a subagent start with the memory of its task', () => {
  beforeEach(() => {
    process.env.OMC_MEMORY = '1';
  });

  it('adds the rules to the start context, and no decision: the decisions go into the task prompt', async () => {
    approvedDeploy();
    await saveProjectMemory(root, {
      version: '1.0.0', lastScanned: Date.now(), projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [], directoryMap: {}, hotPaths: [],
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    } as never);
    const output = await handleSubagentStart(startOf('agent-deploy', 'Plan the deploy for Friday'));
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain(`Agent ${EXECUTOR} started (agent-deploy)`);
    expect(context).toContain('[MEMORY RULES]');
    expect(context).not.toContain('MEMORY DECISIONS');
    expect(context).not.toContain('wiki:deploy');
    expect(context.endsWith(`\n\n${HINT}`)).toBe(true);
  });

  it('adds only the decisions hint when there are no rules, even with an approved decision', async () => {
    approvedDeploy();
    const output = await handleSubagentStart(startOf('agent-no-rules', 'Plan the deploy for Friday'));
    expect(output.hookSpecificOutput?.additionalContext).toBe(`Agent ${EXECUTOR} started (agent-no-rules)\n\n${HINT}`);
  });

  it('names recall_search in every permission mode, with an approved decision in memory that the start does not repeat', async () => {
    approvedDeploy();
    for (const mode of ['default', 'auto']) {
      const output = await handleSubagentStart({ ...startOf(`agent-${mode}`, 'ship the build tomorrow'), permission_mode: mode });
      const context = output.hookSpecificOutput?.additionalContext ?? '';
      expect(context).toContain('recall_search');
      expect(context).not.toContain('MEMORY DECISIONS');
    }
  });

  it('does not name recall_search when OMC_RECALL_SEARCH=0', async () => {
    process.env.OMC_RECALL_SEARCH = '0';
    approvedDeploy();
    const output = await handleSubagentStart(startOf('agent-no-search', 'ship the build tomorrow'));
    expect(output.hookSpecificOutput?.additionalContext).toBe(`Agent ${EXECUTOR} started (agent-no-search)`);
  });

  it('does not name recall_search when OMC_DISABLE_TOOLS names the recall group', async () => {
    process.env.OMC_DISABLE_TOOLS = 'recall';
    approvedDeploy();
    const output = await handleSubagentStart(startOf('agent-disabled-recall', 'ship the build tomorrow'));
    expect(output.hookSpecificOutput?.additionalContext).toBe(`Agent ${EXECUTOR} started (agent-disabled-recall)`);
  });
});

describe('a subagent start without OMC_MEMORY=1', () => {
  it('gives the tracker start unchanged, with no memory added', async () => {
    approvedDeploy();
    const output = await handleSubagentStart(startOf('agent-off', 'deploy on Thursday'));
    expect(output.hookSpecificOutput?.additionalContext).toBe(`Agent ${EXECUTOR} started (agent-off)`);
  });
});

describe('the time a start waits for its memory', () => {
  /** The limit of subagentMemoryText in subagent-tracker/index.ts. */
  const SUBAGENT_MEMORY_LIMIT_MS = 1000;

  beforeEach(() => {
    process.env.OMC_MEMORY = '1';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts a subagent without its memory once the limit passes, and not before', async () => {
    await saveRule(root, 'Use tabs');
    vi.mocked(startReadingOf).mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const started = handleSubagentStart(startOf('agent-slow', 'Plan the deploy for Friday')).then((output) => {
      settled = true;
      return output;
    });

    await vi.advanceTimersByTimeAsync(SUBAGENT_MEMORY_LIMIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await started).hookSpecificOutput?.additionalContext).toBe(`Agent ${EXECUTOR} started (agent-slow)\n\n${HINT}`);

    // With a reading that answers, the same start has the rules: the missing rules above come from the limit.
    const answered = await handleSubagentStart(startOf('agent-answered', 'Plan the deploy for Friday'));
    expect(answered.hookSpecificOutput?.additionalContext).toContain('[MEMORY RULES]');
  });

  it('gives a worker start no memory once TASK_MEMORY_BUDGET_MS passes, and the memory when it answers in time', async () => {
    await saveRule(root, 'Use tabs');
    approvedDeployIn(root, 'Deploy only on Thursday');
    const task = 'Plan the deploy for Friday';
    vi.mocked(startReadingOf).mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const started = taskMemoryText({ cwd: root, task }).then((text) => {
      settled = true;
      return text;
    });

    await vi.advanceTimersByTimeAsync(TASK_MEMORY_BUDGET_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await started).toBeNull();

    const answered = await taskMemoryText({ cwd: root, task });
    expect(answered).toContain('[MEMORY RULES]');
    expect(answered).toContain('Deploy only on Thursday');
  });
});

describe('two subagents that start at the same time', () => {
  beforeEach(() => {
    process.env.OMC_MEMORY = '1';
  });

  it('get the rules and the decisions of their own project, and none of the other project', async () => {
    const other = realpathSync.native(await fsp.mkdtemp(path.join(path.dirname(root), 'subagent-memory-other-')));
    try {
      execFileSync('git', ['init', '-q'], { cwd: other, stdio: 'ignore', windowsHide: true });
      await saveRule(root, 'Use tabs');
      await saveRule(other, 'Use spaces');
      approvedDeployIn(root, 'Deploy only on Thursday');
      approvedDeployIn(other, 'Deploy only on Monday');
      const task = 'Plan the deploy for Friday';

      const [alpha, beta] = await Promise.all([
        handleSubagentStart(startOf('agent-alpha', task)),
        handleSubagentStart({ ...startOf('agent-beta', task), cwd: other }),
      ]);
      const alphaContext = alpha.hookSpecificOutput?.additionalContext ?? '';
      const betaContext = beta.hookSpecificOutput?.additionalContext ?? '';
      expect(alphaContext).toContain('Use tabs');
      expect(alphaContext).not.toContain('Use spaces');
      expect(alphaContext).toContain('agent-alpha');
      expect(alphaContext).not.toContain('agent-beta');
      expect(betaContext).toContain('Use spaces');
      expect(betaContext).not.toContain('Use tabs');
      expect(betaContext).not.toContain('agent-alpha');

      const [thursday, monday] = await Promise.all([
        taskDecisionsText({ cwd: root, task }),
        taskDecisionsText({ cwd: other, task }),
      ]);
      expect(thursday).toContain('Deploy only on Thursday');
      expect(thursday).not.toContain('Monday');
      expect(monday).toContain('Deploy only on Monday');
      expect(monday).not.toContain('Thursday');
    } finally {
      await fsp.rm(other, { recursive: true, force: true });
    }
  });
});
