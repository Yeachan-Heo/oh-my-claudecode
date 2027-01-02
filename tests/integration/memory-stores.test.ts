/**
 * The memory register against what the writers create. Each writer named in src/features/memory/stores.ts is either run in
 * an empty sandbox (HOME, OMC_HOME and the Claude configuration directory all inside it) or listed in UNRUN with the reason
 * it is not run here. Every file a run creates or changes must lie under the locate() path of a store, and the store the run
 * names must receive at least one file. A file under no store, or a writer neither run nor listed, fails the test.
 *
 * The tools of the memory groups come from the standalone tool registry with every switch it reads turned on. A tool may write
 * unless it is annotated readOnlyHint or listed in READ_ONLY_TOOLS; such a tool must be named as a writer of a store or listed
 * in UNRUN, so a new write tool without a store fails the test.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error branch-note.mjs has no declaration file
import { recordBranchNote } from '../../scripts/lib/branch-note.mjs';
import { recordMemoryChanges } from '../../scripts/lib/memory-history.mjs';
import { replanHintsStorePath } from '../../scripts/lib/replan-hints.mjs';
import { OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';
import { wishStatusCommand } from '../../src/cli/commands/wish.js';
import { memoryPalaceCommand } from '../../src/cli/commands/memory-palace.js';
import { hintCommand } from '../../src/cli/hint.js';
import { TOOL_CATEGORIES } from '../../src/constants/index.js';
import { MEMORY_STORES } from '../../src/features/memory/stores.js';
import { notReviewedItemsOf } from '../../src/features/memory/transition.js';
import { getNotepadPath } from '../../src/hooks/notepad/index.js';
import { initProgress } from '../../src/hooks/ralph/progress.js';
import { clearWorktreeCache, getOmcRoot } from '../../src/lib/worktree-paths.js';
import { buildAllTools, type ToolDef } from '../../src/mcp/tool-registry.js';
import { recallForPrompt } from '../../src/hooks/memory-recall/bridge.js';
import { emptyState, writeState } from '../../src/hooks/memory-recall/state.js';
import { appendInboxRows, withInboxLock } from '../../src/hooks/memory-capture/inbox.js';
import { resolveSessionMemoryRoot } from '../../src/hooks/project-memory/root.js';
import { memoryEntryTool } from '../../src/tools/memory-entry.js';
import { memoryFeedbackTool } from '../../src/tools/memory-utility-tools.js';
import { memoryBlacklistTool } from '../../src/tools/memory-guard-tools.js';
import { memorySaveTool } from '../../src/tools/memory-save.js';
import { projectMemoryAddDirectiveTool, projectMemoryWriteTool } from '../../src/tools/memory-tools.js';
import { notepadPruneTool, notepadWriteManualTool, notepadWritePriorityTool, notepadWriteWorkingTool } from '../../src/tools/notepad-tools.js';
import { sharedMemoryWriteTool } from '../../src/tools/shared-memory-tools.js';
import { wikiAddTool, wikiIngestTool, wikiLifecycleTool } from '../../src/tools/wiki-tools.js';
import { wishCaptureTool } from '../../src/tools/wish-tools.js';

const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'OMC_HOME', 'CLAUDE_CONFIG_DIR', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_STATE_DIR',
  'OMC_ONLY_TOOLS', 'OMC_WIKI_HISTORY', 'CLAUDE_CODE_SESSION_ID', 'OMC_MEMORY_PALACE',
] as const;

interface Reply {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly text?: string }>;
}

interface Run {
  readonly writer: string;
  readonly store: string;
  /** Makes the input the writer reads, before the snapshot, so it does not count as a file the writer made. */
  readonly prepare?: () => void;
  readonly run: (project: string) => Reply | Promise<Reply>;
}

/** Writers run in-process here, each with the store it writes. */
const RUNS: readonly Run[] = [
  {
    writer: 'tool:memory_save',
    store: 'wiki',
    run: (project) => memorySaveTool.handler({
      title: 'Orders cache lifetime',
      content: 'Orders cache lifetime is 300 seconds.',
      workingDirectory: project,
    }),
  },
  {
    writer: 'tool:memory_save',
    store: 'global-library',
    run: (project) => memorySaveTool.handler({
      title: 'Payment terms',
      content: 'Invoices are paid in 14 days.',
      scope: 'global',
      workingDirectory: project,
    }),
  },
  {
    writer: 'tool:wiki_add',
    store: 'wiki',
    run: (project) => wikiAddTool.handler({ title: 'Deploy window', content: 'Deploys run on Tuesdays.', workingDirectory: project }),
  },
  {
    writer: 'tool:wiki_ingest',
    store: 'wiki',
    run: (project) => wikiIngestTool.handler({
      title: 'Release checklist',
      content: 'Tag, build, publish.',
      tags: ['release'],
      category: 'reference',
      workingDirectory: project,
    }),
  },
  {
    writer: 'tool:memory_entry',
    store: 'wiki',
    run: async (project) => {
      const entry = await firstEntryOf(project);
      return memoryEntryTool.handler({
        action: 'edit',
        id: entry.id,
        content: 'Edited once by the register run.',
        expected_revision: entry.revision,
        reason: 'register run',
        workingDirectory: project,
      });
    },
  },
  {
    writer: 'tool:wiki_lifecycle',
    store: 'wiki',
    run: async (project) => {
      const entry = await firstEntryOf(project);
      return wikiLifecycleTool.handler({
        action: 'withdraw',
        page: entry.id,
        expectedRevision: entry.revision,
        requestId: 'register-withdraw',
        reason: 'register run',
        workingDirectory: project,
      });
    },
  },
  {
    writer: 'tool:memory_feedback',
    store: 'memory-utility',
    run: async (project) => {
      // A wiki page named Deploy, so the verdict has a page id to name.
      await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy notes.', workingDirectory: project });
      return memoryFeedbackTool.handler({ id: 'wiki:deploy', verdict: 'harmful', workingDirectory: project });
    },
  },
  {
    writer: 'tool:project_memory_write',
    store: 'project-memory',
    run: (project) => projectMemoryWriteTool.handler({ memory: { techStack: { language: 'TypeScript' } }, workingDirectory: project }),
  },
  {
    writer: 'tool:project_memory_add_directive',
    store: 'project-memory',
    run: (project) => projectMemoryAddDirectiveTool.handler({ directive: 'Keep the lockfile in sync.', priority: 'high', workingDirectory: project }),
  },
  {
    writer: 'tool:notepad_write_priority',
    store: 'notepad',
    run: (project) => notepadWritePriorityTool.handler({ content: 'Finish the register.', workingDirectory: project }),
  },
  {
    writer: 'tool:notepad_write_working',
    store: 'notepad',
    run: (project) => notepadWriteWorkingTool.handler({ content: 'Checked the fixture.', workingDirectory: project }),
  },
  {
    writer: 'tool:notepad_write_manual',
    store: 'notepad',
    run: (project) => notepadWriteManualTool.handler({ content: 'Manual note.', workingDirectory: project }),
  },
  {
    writer: 'tool:notepad_prune',
    store: 'notepad',
    run: (project) => {
      // One entry dated in 2000 under Working Memory, so the prune has an old entry to remove.
      const path = getNotepadPath(project);
      const text = readFileSync(path, 'utf-8');
      const heading = /## Working Memory(\r?\n)/.exec(text);
      if (heading === null) throw new Error('the notepad has no Working Memory section');
      const eol = heading[1];
      writeFileSync(path, text.replace(heading[0], `${heading[0]}### 2000-01-01 00:00${eol}Old entry for the prune run.${eol}`));
      return notepadPruneTool.handler({ daysOld: 7, workingDirectory: project });
    },
  },
  {
    writer: 'tool:shared_memory_write',
    store: 'shared-memory',
    run: (project) => sharedMemoryWriteTool.handler({ key: 'handoff', value: 'ready', namespace: 'review', workingDirectory: project }),
  },
  {
    writer: 'tool:memory_blacklist',
    store: 'blacklist',
    run: (project) => memoryBlacklistTool.handler({ action: 'add', pattern: 'register-project-pattern', reason: 'register run', workingDirectory: project }),
  },
  {
    writer: 'tool:memory_blacklist',
    store: 'blacklist',
    run: (project) => memoryBlacklistTool.handler({ action: 'add', pattern: 'register-library-pattern', scope: 'global', reason: 'register run', workingDirectory: project }),
  },
  {
    writer: 'module:transition',
    store: 'not-reviewed',
    run: async (project) => {
      // An unapproved directive, so the list takes an item on its first read.
      await projectMemoryAddDirectiveTool.handler({ directive: 'Check the register before release.', priority: 'high', workingDirectory: project });
      const waiting = await notReviewedItemsOf(project, Date.now());
      return { content: [{ text: waiting.map((item) => item.text).join('\n') }] };
    },
  },
  {
    writer: 'module:memory-history',
    store: 'claude-memory-history',
    // One note in a Claude Code memory folder: the input of the record, not a file OMC writes.
    prepare: () => {
      mkdirSync(join(base, 'claude-memory'), { recursive: true });
      writeFileSync(join(base, 'claude-memory', 'notes.md'), 'The build output lives in dist.\n');
    },
    run: () => {
      // Recorded the way the prompt hook records it; base is already a real path.
      recordMemoryChanges({ memoryDir: join(base, 'claude-memory'), sessionId: 'register-history-session', event: 'prompt' });
      return { content: [] };
    },
  },
  {
    writer: 'module:branch-note',
    store: 'branch-notes',
    run: (project) => {
      recordBranchNote(getOmcRoot(project), {
        directory: project,
        sessionId: 'register-branch-session',
        lastMessage: 'The register run ends here.',
        env: { OMC_HANDOFF: '1' },
      });
      return { content: [] };
    },
  },
  {
    writer: 'module:ralph/progress',
    store: 'ralph-progress',
    run: (project) => {
      initProgress(project);
      return { content: [] };
    },
  },
  {
    writer: 'cli:omc memory palace',
    store: 'memory-palace',
    run: async (project) => {
      process.env.OMC_MEMORY_PALACE = '1';
      try {
        const code = await memoryPalaceCommand(project, {}, { log: () => {}, error: () => {} });
        return code === 0 ? { content: [] } : { isError: true, content: [{ text: `omc memory palace exited ${code}` }] };
      } finally {
        delete process.env.OMC_MEMORY_PALACE;
      }
    },
  },
  {
    writer: 'module:memory-recall/state',
    store: 'global-recall-state',
    // A prompt turn in the home directory, which is in no project: the recall takes the approved library entries only and
    // writes its state under the global state folder, as the recall hook does.
    run: async () => {
      await recallForPrompt({
        cwd: homedir(),
        sessionId: 'register-global-session',
        prompt: 'What did the team decide about the orders cache?',
      });
      return { content: [] };
    },
  },
  {
    writer: 'cli:omc hint add',
    store: 'replan-hints',
    run: async (project) => {
      await silently(() => hintCommand(['add', '--kind', 'prefer', '--summary', 'Split the plan into small steps.', '--source-ref', 'run:register'], project));
      return { content: [] };
    },
  },
  {
    writer: 'cli:omc hint edit',
    store: 'replan-hints',
    run: async (project) => {
      await silently(() => hintCommand(['add', '--kind', 'avoid', '--summary', 'Avoid unbounded refactors.', '--source-ref', 'run:register'], project));
      await silently(() => hintCommand(['edit', lastHintIdOf(project), '--summary', 'Avoid refactors without a test.'], project));
      return { content: [] };
    },
  },
  {
    writer: 'cli:omc hint retire',
    store: 'replan-hints',
    run: async (project) => {
      await silently(() => hintCommand(['add', '--kind', 'avoid', '--summary', 'Avoid churn.', '--source-ref', 'run:register'], project));
      await silently(() => hintCommand(['retire', lastHintIdOf(project)], project));
      return { content: [] };
    },
  },
  {
    writer: 'tool:wish_capture',
    store: 'wishes',
    run: (project) => wishCaptureTool.handler({
      wish_key: 'ux:register',
      kind: 'question',
      text: 'Keep the menu?',
      evidence: 'src/menu.ts:3',
      workingDirectory: project,
    }),
  },
  {
    // The run above captured this wish; the close appends a record with the new status, as the command does.
    writer: 'cli:omc wish done',
    store: 'wishes',
    run: (project) => {
      const result = wishStatusCommand('ux:register', 'done', { cwd: project, env: { OMC_WISHLIST: '1' } });
      return result.code === 0 ? { content: [] } : { isError: true, content: [{ text: result.stdout }] };
    },
  },
  {
    writer: 'cli:omc wish drop',
    store: 'wishes',
    run: (project) => {
      const result = wishStatusCommand('ux:register', 'dropped', { cwd: project, env: { OMC_WISHLIST: '1' } });
      return result.code === 0 ? { content: [] } : { isError: true, content: [{ text: result.stdout }] };
    },
  },
];

/**
 * Writers not run in this harness, with the reason. A writer that appears in no RUNS entry and in no UNRUN entry fails the
 * test, so a new writer cannot pass unseen.
 */
const UNRUN: Readonly<Record<string, string>> = {
  'tool:memory_conflicts': 'resolves a conflict that the write guard flagged; the memory conflict tests cover it',
  'tool:media_frame': 'writes one PNG frame of a video under .omc/artifacts/media, which no memory store holds; needs OMC_MEDIA_UNDERSTANDING=1; not run here',
  'tool:media_read': 'writes a contact sheet under .omc/artifacts/media, which no memory store holds; needs OMC_MEDIA_UNDERSTANDING=1 and OMC_MEDIA_VIDEO_SPEECH=1; not run here',
  'tool:video_generate': 'starts a video generation job that writes a media file, which no memory store holds; needs a configured provider; not run here',
  'tool:music_generate': 'starts a music generation job that writes a media file, which no memory store holds; needs a configured provider; not run here',
  'tool:external_memory_forget': 'deletes a record of an external memory service; needs a configured service',
  'tool:project_memory_remove_directive': 'removes a directive by the id that project_memory_read lists; not run here',
  'tool:wiki_claim': 'needs a page and its evidence first, and OMC_WIKI_CLAIMS=1; not run in this harness',
  'tool:wiki_evidence': 'attaches and reconciles evidence files of claims; needs OMC_WIKI_CLAIMS=1; not run here',
  'tool:wiki_delete': 'deletes a wiki page; the run check counts written files, not removed ones; not run here',
  'tool:wiki_lint': 'reads the wiki; with writeReports it writes the report into the wiki folder; not run here',
  'tool:wiki_graph': 'export writes the graph file into the wiki folder; needs OMC_WIKI_GRAPH=1; not run here',
  'tool:wiki_merge': 'apply merges duplicate pages; needs OMC_WIKI_GRAPH=1 and OMC_WIKI_HISTORY=1; not run here',
  'tool:wiki_relation_audit': 'records relation verdicts in log.md; needs OMC_WIKI_GRAPH=1; not run here',
  'tool:shared_memory_delete': 'deletes a shared memory key; the run check counts written files, not removed ones; not run here',
  'tool:shared_memory_cleanup': 'removes expired keys; the run check counts written files, not removed ones; not run here',
  'tool:mem_search': 'builds the transcript index through the FTS engine, which the harness does not load',
  'module:decision-trail': 'written by the mode runs, not by a tool call',
  'module:media-memory': 'written by the read hook, not by a tool call',
  'module:memory-bundle/sync': 'written by the memory sync command',
  'module:projects': 'written as a side effect of registering a project, not by a tool call',
  'module:wiki/memory-index': 'built by the index command from the pages, not by a tool call',
  'module:learner': 'written by the learner from transcripts, with a model call; not run here',
  'module:project-memory': 'written by the project memory rescan; not run here',
  'module:memory-inbox': 'written when the owner accepts an inbox candidate; not run here',
  'module:import': 'written by the import command from a bundle; not run here',
  'module:preferences': 'written by the preference tuner; not run here',
  'module:memory-publish/queue': 'written while publishing is on; not run here',
  'module:session-journal': 'written by the prompt and tool hooks with OMC_COMPACT_STATE=1; not run here',
  'hook:subagent-stop': 'the SubagentStop hook (scripts/subagent-tracker.mjs, through scripts/lib/remember-tags.mjs) saves the <remember> tags of a stopped agent; not run here',
  'hook:post-tool-use': 'the template hook templates/hooks/post-tool-use.mjs saves the <remember> tags when the plugin is not installed; not run here',
  'hook:omc-orchestrator': 'the orchestrator hook saves the <remember> tags of an agent output into the notepad; not run here',
  'module:memory-recall/async': 'writes the handle of an async recall run from its background process; not run here',
  'hook:memory-capture': 'the capture hook that reads the user prompt with OMC_MEMORY_CAPTURE=1; not run here',
  'hook:session-end': 'written at the end of a session; not run here',
  'script:post-tool-verifier.mjs': 'a hook script that indexes output only with OMC_OUTPUT_INDEX=1 and records a memory change only with OMC_MEMORY_HISTORY=1; not run here',
  'script:session-start.mjs': 'the SessionStart hook that records a memory change with OMC_MEMORY_HISTORY=1 and writes the record of an abandoned session into .omc/sessions; the run above calls the same function for the history, the hook itself is not run here',
  'script:memory-utility-posttool.mjs': 'a hook script that records the recall utility only with OMC_MEMORY_UTILITY=1, through the bridge bundle; not run here',
  'cli:omc session archive': 'a CLI command that copies transcripts into the archive; not run in-process',
  'cli:omc session open': 'a CLI command that unpacks an archived transcript under the archive; not run in-process',
  'cli:omc memory share': 'a CLI command; not run in-process',
  'cli:omc memory approve': 'a CLI command; not run in-process',
  'cli:omc memory revoke': 'a CLI command; not run in-process',
  'cli:omc memory import': 'a CLI command; not run in-process',
  'cli:omc memory backup run': 'a CLI command; not run in-process',
  'cli:omc memory restore': 'a CLI command; not run in-process',
  'cli:omc memory review': 'a CLI command; not run in-process',
  'cli:omc memory changes': 'a CLI command that records the history before it lists, undoes or clears it; not run in-process',
  'cli:omc memory relocate': 'a CLI command that records the history of the memory it moves; not run in-process',
  'cli:omc memory consolidate': 'a CLI command that writes the run file of a preview and, with --apply, the wiki pages and the marks on the notes; not run in-process',
  'hook:session-archive': 'the SessionStart hook that copies old transcripts into the archive with OMC_SESSION_ARCHIVE=1; not run here',
  'module:subagent-tracker/session-replay': 'appends the replay log of an agent run as the agents run, from the subagent tracker hook; not run here',
  'module:memory-provider/remote-ingest': 'queues a tool call envelope when a memory service is configured with OMC_MEMORY_REMOTE_URL; needs a service; not run here',
  'module:media-understanding': 'caches the understanding text of a media file under state/media-cache; not run here',
  'hook:observer': 'a hook with a model call; not run here',
  'script:auto-memory.mjs': 'a script with a model call; not run here',
  'script:memory-recall.mjs': 'a hook script that loads the bridge bundle dist/hooks/memory-recall-bridge.cjs, which this harness does not build; the run above calls recallForPrompt, the function the script calls through that bundle',
  'skill:ralph': 'a skill run by the agent; not run here',
  'skill:team': 'a skill run by the agent; not run here',
  'skill:skillify': 'a skill run by the agent; not run here',
  'script:keyword-detector.mjs': 'the UserPromptSubmit hook that records a memory change with OMC_MEMORY_HISTORY=1; the run above calls the same function, the hook itself is not run here',
  'script:workflow-drift-guard.mjs': 'the Stop hook that saves the branch note with OMC_HANDOFF=1; the run above calls the same function, the hook itself is not run here',
  'script:session-summary.mjs': 'a background script that writes the cached summary of a session through claude -p, a model call; not run here',
  'cli:omc session import': 'needs a transcript in a supported format (a Claude Code or Codex rollout); the parsers are covered by src/features/session-import/__tests__',
  'cli:omc memory corpus': 'needs OMC_OBSERVATIONS=1 and an events database with observation rows; not run here',
  'module:learner/curator': 'needs OMC_SKILL_CURATOR=1 and a learned skill old enough to be archived; the curator tests cover it; not run here',
  'module:tuner/skills': 'makes one model call per tuned skill; the tuner tests use a fake model; not run here',
  'cli:omc ultragoal reward apply': 'needs a goal started in the ultragoal ledger and a terminal (applyRefusal refuses any other stdin); the reward tests cover it; not run here',
  'cli:omc dream submit': 'needs a dry-run proposal read from the git history and the .omc state; the dream tests cover it; not run here',
  'cli:omc dream promote': 'needs a dry-run proposal submitted in an earlier turn; the dream tests cover it; not run here',
  'cli:omc dream reject': 'needs a dry-run proposal submitted in an earlier turn; the dream tests cover it; not run here',
};

/** Categories of the memory groups: the tools of these categories are checked against the register. */
const MEMORY_GROUPS: ReadonlySet<string> = new Set([
  TOOL_CATEGORIES.MEMORY,
  TOOL_CATEGORIES.MEMORY_DIRECTIVES,
  TOOL_CATEGORIES.NOTEPAD,
  TOOL_CATEGORIES.RECALL,
  TOOL_CATEGORIES.SHARED_MEMORY,
  TOOL_CATEGORIES.WIKI,
  TOOL_CATEGORIES.MEDIA,
]);

/** Memory-group tools that never write; a tool not here and not annotated readOnlyHint is taken for a writer. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'project_memory_read',
  'notepad_read',
  'notepad_stats',
  'recall_search',
  'shared_memory_list',
  'shared_memory_read',
  'wiki_claims',
  'wiki_history',
  'wiki_list',
  'wiki_lookup',
  'wiki_query',
  'wiki_read',
  'wiki_status',
  'wiki_timeline',
]);

let base = '';
let project = '';
const savedEnv = new Map<string, string | undefined>();
let originalCwd = '';

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-stores-')));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
  process.env.OMC_MEMORY = '1';
  process.env.OMC_MEMORY_INDEX = '0';
  process.env.OMC_WIKI_HISTORY = '1';
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_ONLY_TOOLS;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  project = realpathSync.native(project);
  process.chdir(project);
  clearWorktreeCache();
});

afterEach(() => {
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** The first entry that memory_entry list shows, with its revision: the entry the edit and lifecycle runs act on. */
async function firstEntryOf(dir: string): Promise<{ id: string; revision: number }> {
  const listed = textOf(await memoryEntryTool.handler({ action: 'list', workingDirectory: dir }));
  const match = /^- (\S+) \| .* \| revision (\d+)$/m.exec(listed);
  if (match === null) throw new Error(`memory_entry list shows no entry: ${listed}`);
  return { id: match[1], revision: Number(match[2]) };
}

/** Runs an in-process CLI command with its console output set aside, so the register run prints nothing. */
async function silently(command: () => Promise<void>): Promise<void> {
  const log = console.log;
  console.log = () => {};
  try {
    await command();
  } finally {
    console.log = log;
  }
}

/** The id of the last hint the replan store of the project holds: the one the run above added. */
function lastHintIdOf(project: string): string {
  const store = JSON.parse(readFileSync(replanHintsStorePath(getOmcRoot(project)), 'utf-8')) as { hints: Array<{ id: string }> };
  const hint = store.hints.at(-1);
  if (hint === undefined) throw new Error('the replan hint store holds no hint');
  return hint.id;
}

/** The text of a tool reply, its parts joined by new lines. */
function textOf(reply: Reply): string {
  return (reply.content ?? []).map((part) => part.text ?? '').join('\n');
}

/**
 * The tools of the memory groups in the standalone registry, with every switch the registry reads set to 1. The switches are
 * found the way builtinToolNames finds them: a pass that reads a key not set yet sets it and builds again, until none is new.
 */
function memoryGroupTools(): ToolDef[] {
  const env: Record<string, string> = { OMC_ENABLE_TOOLS: OPT_IN_GROUPS.join(',') };
  for (;;) {
    const read = new Set<string>();
    buildAllTools(new Proxy(env, {
      get: (target, key) => {
        if (typeof key === 'string' && key.startsWith('OMC_')) read.add(key);
        return Reflect.get(target, key);
      },
    }));
    const unset = [...read].filter((key) => !(key in env) && key !== 'OMC_ENABLE_TOOLS' && key !== 'OMC_DISABLE_TOOLS');
    if (unset.length === 0) break;
    for (const key of unset) env[key] = '1';
  }
  return buildAllTools(env).filter((tool) => tool.category !== undefined && MEMORY_GROUPS.has(tool.category));
}

/** Every file under the sandbox with its bytes, so a run that changes a file that already existed shows up as well as a new file. */
function snapshotOf(): Map<string, string> {
  return new Map(listFiles(base).map((file) => [file, readFileSync(file).toString('base64')]));
}

/** Every file under `dir`, skipping the git metadata of the project. */
function listFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === '.git' && dir === project) return [];
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

function isInside(file: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(file));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The ids of the stores whose locate() paths under `dir` hold the file. */
function storesHolding(file: string, dir: string = project): string[] {
  return MEMORY_STORES
    .filter((store) => store.locate(dir).some((root) => isInside(file, root)))
    .map((store) => store.id);
}

/**
 * Files OMC writes beside a store that hold no memory text, so no store's locate() lists them: the .gitignore of the OMC folder
 * of the project and of the global library, and the lock table state-lock.mjs keeps in the global state folder. The memory
 * history is written under that lock; the table file stays after the lock is released. The turn counter of the wishes holds two
 * numbers and no text, so it is listed here too.
 */
const NO_MEMORY_TEXT_FILES: ReadonlySet<string> = new Set([
  'project/.omc/.gitignore',
  'omc-home/global-memory/.gitignore',
  'omc-home/state/.state-mutation-locks.db',
  'project/.omc/state/wishes-turn.json',
]);

function holdsNoMemoryText(file: string): boolean {
  return NO_MEMORY_TEXT_FILES.has(relative(base, file).split(sep).join('/'));
}

/** The files that no store owns; an empty list means every file the writers made has a registered home. */
function uncoveredOf(files: readonly string[], dir: string = project): string[] {
  return files
    .filter((file) => !holdsNoMemoryText(file) && storesHolding(file, dir).length === 0)
    .map((file) => relative(base, file).split(sep).join('/'));
}

describe('memory register against the writers', () => {
  it('names every writer in the register as run here or as unrun with a reason', () => {
    const named = new Set(MEMORY_STORES.flatMap((store) => store.writers));
    const runWriters = new Set(RUNS.map((run) => run.writer));
    const missing = [...named].filter((writer) => !runWriters.has(writer) && UNRUN[writer] === undefined);
    expect(missing, 'writers named in stores.ts with neither a run here nor a reason in UNRUN').toEqual([]);
  });

  it('runs each writer in an empty sandbox and finds every file it creates under a registered store', async () => {
    const uncovered: string[] = [];
    const missingStoreWrite: string[] = [];
    for (const run of RUNS) {
      run.prepare?.();
      const before = snapshotOf();
      const reply: Reply = await run.run(project);
      expect(reply.isError, `${run.writer} reported an error`).not.toBe(true);
      const after = snapshotOf();
      const written = [...after].filter(([file, bytes]) => before.get(file) !== bytes).map(([file]) => file);
      uncovered.push(...uncoveredOf(written).map((file) => `${run.writer} -> ${file}`));
      if (!written.some((file) => storesHolding(file).includes(run.store))) {
        missingStoreWrite.push(`${run.writer} did not write or change store ${run.store}`);
      }
    }
    expect(uncovered, 'files made by writers that no store in stores.ts covers').toEqual([]);
    expect(missingStoreWrite, 'runs that did not write the store they name').toEqual([]);
  }, 120_000);

  it('leaves an unrelated state file to no store, so a store cannot take it by its folder', () => {
    const state = join(project, '.omc', 'state');
    mkdirSync(join(state, 'sessions', 'sess-1'), { recursive: true });
    const unrelated = [join(state, 'autopilot-state.json'), join(state, 'sessions', 'sess-1', 'ralplan-state.json')];
    for (const file of unrelated) writeFileSync(file, '{}');
    expect(unrelated.map((file) => storesHolding(file))).toEqual([[], []]);
  });

  it('reports a file that no store covers, such as a new store written without an entry', () => {
    const fake = join(base, 'omc-home', 'fake-unlisted-store', 'entry.md');
    mkdirSync(join(base, 'omc-home', 'fake-unlisted-store'), { recursive: true });
    writeFileSync(fake, 'text');
    expect(uncoveredOf([fake])).toEqual([relative(base, fake).split(sep).join('/')]);
  });
});

describe('memory register in a linked worktree under OMC_MEMORY=1', () => {
  it('names a store for every file the tools and hooks write in the linked worktree', async () => {
    const identity = {
      GIT_AUTHOR_NAME: 'register',
      GIT_AUTHOR_EMAIL: 'register@example.invalid',
      GIT_COMMITTER_NAME: 'register',
      GIT_COMMITTER_EMAIL: 'register@example.invalid',
    };
    execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'register base'], { cwd: project, env: { ...process.env, ...identity } });
    const linked = join(base, 'linked');
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: project });
    const checkout = realpathSync.native(linked);
    const before = snapshotOf();

    const saved = await memorySaveTool.handler({
      title: 'Linked checkout entry',
      content: 'Saved from a linked worktree.',
      workingDirectory: checkout,
    });
    expect(saved.isError).not.toBe(true);

    // The same calls the recall hook and the capture hook make for their directory.
    const session = resolveSessionMemoryRoot(checkout);
    if (!session.ok) throw new Error('the memory location of the linked worktree is refused');
    const sessionId = 'register-linked-session';
    writeState(session.root, sessionId, { ...emptyState(), turn: 1 });
    await withInboxLock(session.root, () => appendInboxRows(session.root, [{
      id: 'cand-linked',
      time: '2027-01-01T00:00:00.000Z',
      session: sessionId,
      text: 'Linked checkout candidate',
      trigger: 'remember',
      status: 'candidate',
    }]));

    const written = [...snapshotOf()].filter(([file, bytes]) => before.get(file) !== bytes).map(([file]) => file);
    expect(uncoveredOf(written, checkout), 'files the linked worktree runs wrote that no store covers').toEqual([]);
    for (const store of ['wiki', 'recall-state', 'memory-inbox']) {
      expect(
        written.some((file) => storesHolding(file, checkout).includes(store)),
        `no file written from the linked worktree lies in store ${store}`,
      ).toBe(true);
    }
  });
});

describe('memory tools of the registry against the writers', () => {
  it('finds the tools of the memory groups', () => {
    expect(memoryGroupTools().length).toBeGreaterThan(0);
  });

  it('names every tool of the memory groups that may write as a writer of a store or in UNRUN', () => {
    const named = new Set(MEMORY_STORES.flatMap((store) => store.writers));
    const missing = memoryGroupTools()
      .filter((tool) => tool.annotations?.readOnlyHint !== true && !READ_ONLY_TOOLS.has(tool.name))
      .map((tool) => `tool:${tool.name}`)
      .filter((writer) => !named.has(writer) && UNRUN[writer] === undefined);
    expect(missing, 'memory-group tools that may write, with neither a store writer entry nor a reason in UNRUN').toEqual([]);
  });
});
