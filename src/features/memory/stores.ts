/**
 * Register of the places OMC keeps memory in: one entry per store, with where it lives, what writes it, and how each
 * action (recall, purge, backup, sync) treats it. The values describe the present state of the code. A gap is written
 * as `no` or `none` with its reason, never as a planned behaviour.
 *
 * `locate(project)` returns the paths the store owns. An empty list means OMC does not write the store (Claude Code
 * keeps it), so the store is listed for the register only. The lint test tests/lint/memory-stores.test.ts checks the
 * names in src/ and scripts/ against tests/fixtures/omc-store-inventory.json, and the integration test
 * tests/integration/memory-stores.test.ts runs the writers named here in an empty directory.
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { autoMemoryDir, autoMemoryProjectOf } from '../../../scripts/lib/auto-memory-store.mjs';
import { getGlobalOmcStatePath } from '../../../scripts/lib/global-state-root.mjs';
import { eventsDbPath } from '../../../scripts/lib/observation-store.mjs';
import { skillCuratorPaths } from '../../hooks/learner/curator.js';
import { inboxPathOf } from '../../hooks/memory-capture/inbox.js';
import { getNotepadPath } from '../../hooks/notepad/index.js';
import { getOmcProgressPath, getProgressPath } from '../../hooks/ralph/progress.js';
import { getMemoryPath } from '../../hooks/project-memory/storage.js';
import { globalIndexPath, globalWikiDir, memoryIndexPath } from '../../hooks/wiki/memory-index.js';
import { getWikiDir } from '../../hooks/wiki/storage.js';
import { blacklistPath, libraryBlacklistPath } from '../../lib/memory-guard/blacklist.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { getOmcRoot, getProjectIdentifier } from '../../lib/worktree-paths.js';
import { replanHintsStorePath } from '../../../scripts/lib/replan-hints.mjs';
import { wishesPath } from '../../../scripts/lib/wishlist.mjs';
import { replanStateAnchor } from '../replan-hints/config.js';
import { ULTRAGOAL_DECISIONS, ULTRAGOAL_PLANS_SUBDIR, ultragoalDecisionsPath, ultragoalDir } from '../../ultragoal/artifacts.js';
import { snapshotDir } from '../memory-bundle/backup.js';
import { memoryOmcRootOf, projectMemoryRootOf, skillsDirOf } from '../memory-bundle/collect.js';
import { publishQueueDir } from '../memory-publish/queue.js';
import { archiveRoot } from '../session-archive/store.js';
import { getClaudeConfigDir, getOmcConfigDir } from '../../utils/config-dir.js';
import { approvalStorePath } from './approvals.js';
import { projectRegistryPath } from './projects.js';
import { teamSharedFolderOf } from './team.js';
import { transitionStorePath } from './transition.js';

/** What an action does with the store. `yes` and `derived` act on it; `ask` needs a choice; `no` names the reason. */
export type Answer =
  | { readonly kind: 'yes' | 'derived' | 'ask' }
  | { readonly kind: 'yes'; readonly condition: string }
  | { readonly kind: 'no'; readonly reason: string };

/** A rule that governs the store, or `none` with the reason there is none. */
export type Rule = { readonly rule: string } | { readonly none: string };

export type StoreScope = 'checkout' | 'project' | 'computer';

/** The switch that turns a store on: its variable, and the reading of its value that the writers of the store accept. */
export interface StoreSwitch {
  readonly variable: string;
  readonly on: (value: string | undefined) => boolean;
}

export interface MemoryStore {
  readonly id: string;
  readonly role: string;
  readonly scope: StoreScope;
  /** False for a store that keeps no memory text: consents, markers, the register of projects, the shown-list. */
  readonly content: boolean;
  readonly locate: (project: string) => readonly string[];
  /** The switch of a store that has one: a store with no switch is never reported as off. */
  readonly switch?: StoreSwitch;
  /** Tools, commands, hooks and modules that write the store, named as tests/integration/memory-stores.test.ts names them. */
  readonly writers: readonly string[];
  readonly consent: Rule;
  readonly offRecord: Rule;
  readonly expiry: Rule;
  readonly recall: Answer;
  readonly purge: Answer;
  readonly backup: Answer;
  readonly sync: Answer;
}

const YES: Answer = { kind: 'yes' };
const DERIVED: Answer = { kind: 'derived' };
const no = (reason: string): Answer => ({ kind: 'no', reason });
const rule = (text: string): Rule => ({ rule: text });
const none = (reason: string): Rule => ({ none: reason });
/** A switch that is on when its variable is exactly `1`, as the writers of its store read it. */
const exactSwitch = (variable: string): StoreSwitch => ({ variable, on: (value) => value === '1' });
/** A switch that is on when its variable, without surrounding spaces, is `1`. */
const trimmedSwitch = (variable: string): StoreSwitch => ({ variable, on: (value) => (value ?? '').trim() === '1' });

/** The OMC state root of a project: `.omc` or the state directory that OMC_STATE_DIR names. */
const stateOf = (project: string): string => join(getOmcRoot(project), 'state');

/** The files of a folder whose names pass the test, as paths under it; none when the folder does not exist. */
function filesIn(dir: string, test: (name: string) => boolean): string[] {
  return existsSync(dir) ? readdirSync(dir).filter(test).sort().map((name) => join(dir, name)) : [];
}

const isDecisionTrail = (name: string): boolean => /^decision-trail-.+\.tsv$/.test(name);

/** The decision rows of the ultragoal: the legacy file, then the file of each plan under plans/. */
function ultragoalDecisionsOf(project: string): string[] {
  const plans = join(ultragoalDir(project), ULTRAGOAL_PLANS_SUBDIR);
  const planFiles = existsSync(plans) ? readdirSync(plans).sort().map((name) => join(plans, name, ULTRAGOAL_DECISIONS)) : [];
  return [ultragoalDecisionsPath(project), ...planFiles];
}

/** The session files named `fileName` under `state`: sessions/<id>/<fileName>, for the folders that hold one. */
function sessionFilesOf(state: string, fileName: string): string[] {
  const sessions = join(state, 'sessions');
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions).sort().map((name) => join(sessions, name, fileName)).filter((file) => existsSync(file));
}

const OFF_RECORD_WRITE = 'memoryWriteRefusal refuses the write in an off-record session (write-gate.ts)';

export const MEMORY_STORES: readonly MemoryStore[] = [
  {
    id: 'wiki',
    role: 'Wiki of the project: decisions, conclusions and pages, with their history; its claims folder is listed here too, as wiki-claims lists it',
    scope: 'project',
    content: true,
    locate: (project) => [getWikiDir(project)],
    writers: ['tool:memory_save', 'tool:memory_entry', 'tool:wiki_add', 'tool:wiki_ingest', 'tool:wiki_lifecycle', 'tool:memory_blacklist', 'module:memory-inbox'],
    consent: rule('under OMC_MEMORY=1 a page is recalled only while the approval of this computer names the sha256 of its file (approvals.json); without it the recall flag and recall_summary count as approval'),
    offRecord: rule(`${OFF_RECORD_WRITE}; checked by memory_save and memory_entry`),
    expiry: rule('valid_until and withdrawal; earlier versions are kept in the .history folder'),
    recall: YES,
    purge: YES,
    backup: YES,
    sync: YES,
  },
  {
    id: 'wiki-claims',
    role: 'Claims of the wiki: dated facts with evidence, in the claims folder of the wiki (the wiki store lists the same folder too); omc memory sync shares them only with the claims consent (omc memory sync --claims on)',
    scope: 'project',
    content: true,
    locate: (project) => [join(getWikiDir(project), 'claims')],
    writers: ['tool:wiki_claim'],
    consent: rule('under OMC_MEMORY=1 a claim is recalled only while the approval of this computer names the sha256 of its text (approvals.json); without it a claim with a recall_summary counts as approved'),
    offRecord: rule(`${OFF_RECORD_WRITE}; checked by the wiki_claim writes`),
    expiry: rule('valid_until and expires_at of each claim'),
    recall: { kind: 'yes', condition: 'under OMC_MEMORY=1 only the claims the approval of this computer names by sha256 (approvable.ts); without it the claims with a recall_summary' },
    purge: YES,
    backup: { kind: 'yes', condition: 'the top-level .md files of the claims folder, under OMC_MEMORY=1 (backup.ts, area wiki-claims)' },
    sync: { kind: 'ask' },
  },
  {
    id: 'global-library',
    role: 'Global library: decisions shared by every project of this computer',
    scope: 'computer',
    content: true,
    locate: () => [globalWikiDir()],
    writers: ['tool:memory_save', 'tool:memory_entry', 'tool:memory_blacklist'],
    consent: rule('each library entry needs its own approval (approvals.json, global-library key, sha256)'),
    offRecord: rule(OFF_RECORD_WRITE),
    expiry: rule('valid_until and withdrawal, as for the wiki'),
    recall: YES,
    purge: YES,
    backup: { kind: 'yes', condition: 'its own snapshot in global-memory/backups/library, under OMC_MEMORY=1, written by omc memory backup run (library-backup.ts)' },
    sync: { kind: 'ask' },
  },
  {
    id: 'global-library-index',
    role: 'Index of the global library, derived from its pages',
    scope: 'computer',
    content: true,
    locate: () => [globalIndexPath()],
    writers: ['module:wiki/memory-index'],
    consent: none('derived from the library pages; nothing is approved here'),
    offRecord: none('derived index; the writes it follows are checked'),
    expiry: none('rebuilt from the pages; no expiry of its own'),
    recall: YES,
    purge: DERIVED,
    backup: DERIVED,
    sync: no('derived from the library pages, which are synced on their own consent'),
  },
  {
    id: 'team-shared',
    role: 'Team copies: entries the repository commits in .omc/wiki-shared',
    scope: 'checkout',
    content: true,
    locate: (project) => [teamSharedFolderOf(project)],
    writers: ['cli:omc memory share'],
    consent: rule('the user runs `omc memory share`; nothing is copied without it'),
    offRecord: rule(`${OFF_RECORD_WRITE}; checked by omc memory share`),
    expiry: none('copies keep the state of their source entry; nothing expires them'),
    recall: YES,
    purge: YES,
    backup: no('the files are in the git repository of the project, not in the daily backup'),
    sync: no('the files travel with git; the memory sync does not read them'),
  },
  {
    id: 'project-memory',
    role: 'Project memory: environment, notes, directives and user rules',
    scope: 'project',
    content: true,
    locate: (project) => [getMemoryPath(projectMemoryRootOf(project))],
    writers: [
      'tool:project_memory_write',
      'tool:project_memory_add_directive',
      'tool:memory_blacklist',
      'module:learner',
      'module:project-memory',
      'module:memory-inbox',
      'module:import',
      'module:preferences',
    ],
    consent: rule('under OMC_MEMORY=1 a note, a directive or a claim is recalled only while the approval of this computer names the sha256 of its text (approvals.json); without it they are taken as stored. A note saved automatically (source learned, category runtime, dependency or env) is shown without approval, with the label automatic (candidates.ts)'),
    offRecord: rule(`${OFF_RECORD_WRITE}; the learner skips an off-record session`),
    expiry: rule('directives have a TTL; notes are capped at 20'),
    recall: YES,
    purge: no('directives are removed by id; a single note has no delete command'),
    backup: YES,
    sync: YES,
  },
  {
    id: 'consolidate-runs',
    role: 'Consolidation runs: the note ids and text hashes of each omc memory consolidate preview, one JSON file per run in state/consolidate under the folder that holds project-memory.json; no memory text',
    scope: 'project',
    content: false,
    locate: (project) => [join(dirname(getMemoryPath(projectMemoryRootOf(project))), 'state', 'consolidate')],
    writers: ['cli:omc memory consolidate'],
    consent: rule('the user runs omc memory consolidate under OMC_MEMORY=1; a run file is written by that preview, and nothing moves until --apply'),
    offRecord: rule(`${OFF_RECORD_WRITE}; omc memory consolidate checks it before the preview writes the run file`),
    expiry: none('no expiry in the code: a run file stays after its apply or undo, and each preview writes a new one'),
    recall: no('recall_search does not read the run files'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'notepad',
    role: 'Notepad of the session: priority context and working entries',
    scope: 'project',
    content: true,
    locate: (project) => [getNotepadPath(project)],
    writers: ['tool:notepad_write_priority', 'tool:notepad_write_working', 'tool:notepad_write_manual', 'tool:notepad_prune', 'hook:subagent-stop', 'hook:post-tool-use', 'hook:omc-orchestrator'],
    consent: none('the notepad is working state, not a reviewed memory'),
    offRecord: rule(`${OFF_RECORD_WRITE} for the notepad tools; the subagent-stop hook checks the off-record marker before it saves; hook:post-tool-use and hook:omc-orchestrator save <remember> tags without any off-record check`),
    expiry: none('the description promises 7 days; only notepad_prune removes entries'),
    recall: YES,
    purge: no('entries are removed by notepad_prune or by editing the file, not by omc memory delete'),
    backup: YES,
    sync: YES,
  },
  {
    id: 'plan-notepads',
    role: 'Plan notepads: problems and issues of a ralph or team run',
    scope: 'project',
    content: true,
    locate: (project) => [join(getOmcRoot(project), 'notepads')],
    writers: ['skill:ralph', 'skill:team'],
    consent: none('run state, not a reviewed memory'),
    offRecord: none('not checked in the code'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the plan notepads'),
    purge: no('removed by hand'),
    backup: no('the daily backup does not take the notepads folder'),
    sync: no('the sync bundle does not take the notepads folder'),
  },
  {
    id: 'decision-trail',
    role: 'Decision trail of a mode run: one TSV file per task',
    scope: 'checkout',
    content: true,
    locate: (project) => [
      ...filesIn(stateOf(project), isDecisionTrail),
      ...filesIn(join(getOmcRoot(project), getProjectIdentifier(project, { ...process.env, OMC_DISABLE_MULTIREPO: '1' }), 'state'), isDecisionTrail),
    ],
    writers: ['module:decision-trail'],
    consent: none('run state, not a reviewed memory'),
    offRecord: none('not checked in the code'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the trail'),
    purge: no('removed by hand'),
    backup: no('the daily backup does not take the trail'),
    sync: no('the sync bundle does not take the trail'),
  },
  {
    id: 'shared-memory',
    role: 'Shared memory: key-value handoffs between agents',
    scope: 'checkout',
    content: true,
    locate: (project) => [join(stateOf(project), 'shared-memory')],
    writers: ['tool:shared_memory_write'],
    consent: none('no approval; the values are handoffs between agents'),
    offRecord: rule(OFF_RECORD_WRITE),
    expiry: rule('an optional TTL; without it an entry stays'),
    recall: YES,
    purge: no('removed by shared_memory_delete and shared_memory_cleanup, not by omc memory delete'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'observations',
    role: 'Observations of tool calls (events database): the raw tool events and the observations the observer makes of them',
    scope: 'project',
    content: true,
    // The observer writes the observations to the memory root (memoryOmcRootOf): the checkout's own .omc without OMC_MEMORY=1.
    locate: (project) => {
      const root = memoryOmcRootOf(project);
      return [eventsDbPath(root), join(root, 'state', 'observations')];
    },
    writers: ['hook:observer', 'cli:omc memory import'],
    switch: trimmedSwitch('OMC_OBSERVATIONS'),
    consent: rule('the observations switch (OMC_OBSERVATIONS=1)'),
    offRecord: rule('the observer checks the off-record state before it writes: the current marker, or under OMC_MEMORY=1 any session that was ever off-record (observer.mjs offRecordCheckOf)'),
    expiry: rule('processed events are removed after 7 days (pruneProcessedEvents)'),
    recall: no('recall_search does not read the events database'),
    purge: no('a single observation has no delete command'),
    backup: YES,
    sync: YES,
  },
  {
    id: 'events-session-summaries',
    role: 'Session summaries in the events database: the observer batches (summaries) and one record per session (session_summaries) that names its producer, observer or extract, with the extract of the autonomous memory',
    scope: 'project',
    content: true,
    locate: (project) => [eventsDbPath(memoryOmcRootOf(project))],
    writers: ['hook:observer', 'script:auto-memory.mjs', 'cli:omc memory import'],
    consent: rule('the observer writes only with OMC_OBSERVATIONS=1 (observer.mjs); the extract needs the autonomous memory consent, auto-memory-consent.json or OMC_AUTO_MEMORY=1 (autoMemoryEnabled), and is imported here only under OMC_MEMORY=1 (auto-memory.mjs importExtractsInto)'),
    offRecord: rule('the observer drops the queued events of an off-record session before it writes a batch (lib/observer.mjs); the extract import and the extract model call skip a session that was ever off-record (offRecordEverSync); the export leaves such a session out (collect.ts); omc memory import writes the batches of the bundle without an off-record check (import.ts)'),
    expiry: none('no expiry found for the summaries; pruneProcessedEvents removes processed events only'),
    recall: { kind: 'yes', condition: 'mem-search indexes the observer batches under OMC_OBSERVATIONS=1 or OMC_MEMORY=1, and the extracts under OMC_MEMORY=1; session-history-search reads the batches and, while autonomous memory is on, the extracts, under OMC_MEMORY=1' },
    purge: no('omc memory delete does not read the events database (purge.ts); the clear of the autonomous memory under OMC_MEMORY=1 deletes the extract records of its sessions (auto-memory.mjs clearExtractsIn, deleteSessionExtract) and keeps the observer batches'),
    backup: { kind: 'yes', condition: 'the daily backup copies the whole events database (backup.ts, vacuumEventsInto)' },
    sync: { kind: 'yes', condition: 'the device bundle sends the observer batches, newest first and at most the row limit, as summary elements (collect.ts, sessionSummaryRows); a session that was ever off-record leaves out before the limit (offRecordEverSync); the extracts never leave the computer' },
  },
  {
    id: 'auto-memory',
    role: 'Auto memory: extracts of transcripts, a summary and skill drafts, per project',
    scope: 'project',
    content: true,
    locate: (project) => [autoMemoryDir(getOmcRoot(project), autoMemoryProjectOf(project))],
    writers: ['script:auto-memory.mjs'],
    consent: rule('auto-memory-consent.json, or OMC_AUTO_MEMORY=1'),
    offRecord: rule('a session that was ever off-record is skipped (offRecordEverSync)'),
    expiry: none('no expiry found for the extracts'),
    recall: no('recall_search does not read auto memory'),
    purge: no('omc memory delete reads wiki entries only (purge.ts); the autonomous memory files stay'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'auto-memory-consent',
    role: 'Consent to auto memory, one file per computer',
    scope: 'computer',
    content: false,
    locate: () => [join(getOmcConfigDir(), 'auto-memory-consent.json')],
    writers: [],
    consent: none('this file is the consent'),
    offRecord: none('a consent file, not memory text'),
    expiry: none('no expiry'),
    recall: no('holds no memory text'),
    purge: no('holds no memory text'),
    backup: no('holds no memory text'),
    sync: no('holds no memory text'),
  },
  {
    id: 'media-memory',
    role: 'Media memory: OCR and transcript text of files read in a session, and the media cache folder that keeps them',
    scope: 'checkout',
    content: true,
    locate: (project) => [join(stateOf(project), 'media-memory'), join(stateOf(project), 'media-cache')],
    writers: ['module:media-memory', 'module:media-understanding'],
    consent: rule('the OMC_MEDIA_MEMORY=1 switch for the media-memory folder; the media-cache file <sha>.txt is written by OMC_MEDIA_UNDERSTANDING=1 alone'),
    offRecord: none('media-memory is checked by storedTextMask in scripts/lib/media-memory.mjs; the media-cache write (writeCache in scripts/lib/media-understanding.mjs) checks no off-record marker and masks no secrets'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read media memory; media_memory_recall does'),
    purge: no('omc memory delete does not read the media folder (purge.ts)'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'memory-index',
    role: 'Index of the project memory (memory.db), derived from the wiki and its sources',
    scope: 'checkout',
    content: true,
    locate: (project) => [memoryIndexPath(project)],
    writers: ['module:wiki/memory-index'],
    consent: none('derived index'),
    offRecord: none('derived index; the writes it follows are checked'),
    expiry: none('rebuilt with its sources'),
    recall: YES,
    purge: DERIVED,
    backup: DERIVED,
    sync: no('derived from the wiki, which is synced'),
  },
  {
    id: 'mem-index',
    role: 'Index of the transcripts (mem-v2), read by mem_search, mem_timeline and mem_get',
    scope: 'checkout',
    content: true,
    locate: (project) => [
      join(stateOf(project), 'fts', 'mem-v2.db'),
      join(stateOf(project), 'fts', 'mem-v2.db-wal'),
      join(stateOf(project), 'fts', 'mem-v2.db-shm'),
    ],
    writers: ['tool:mem_search'],
    consent: rule('the mem group of the tool switches'),
    offRecord: none('mem_search does not check the off-record marker; session_search does'),
    expiry: none('no expiry; the index has no retention'),
    recall: no('recall_search does not read this index'),
    purge: no('no delete command for this index'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'output-index',
    role: 'Index of the outputs kept from compressed tool results, in fts/output.db (OMC_OUTPUT_INDEX=1)',
    scope: 'checkout',
    content: true,
    locate: (project) => [
      join(stateOf(project), 'fts', 'output.db'),
      join(stateOf(project), 'fts', 'output.db-wal'),
      join(stateOf(project), 'fts', 'output.db-shm'),
    ],
    writers: ['script:post-tool-verifier.mjs'],
    switch: exactSwitch('OMC_OUTPUT_INDEX'),
    consent: rule('the OMC_OUTPUT_INDEX=1 switch'),
    offRecord: none('indexOriginal takes no off-record check'),
    expiry: rule('kept for 7 days'),
    recall: YES,
    purge: no('removed by its expiry, not by omc memory delete'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'skills',
    role: 'Project skill folders: .omc/skills and .agents/skills',
    scope: 'project',
    content: true,
    locate: (project) => [skillsDirOf(project), join(project, '.agents', 'skills')],
    writers: ['skill:skillify'],
    consent: none('project skills are trusted by their presence; no approval record'),
    offRecord: rule('omc: no-recall leaves the skill out of the prompt'),
    expiry: none('no expiry'),
    recall: no('recall_search does not read skills'),
    purge: no('removed by deleting the file'),
    backup: { kind: 'yes', condition: 'the top-level .md files of .omc/skills; under OMC_MEMORY=1 the skill folders of .omc/skills and .agents/skills, recursively (backup.ts, areas skills and agents-skills)' },
    sync: YES,
  },
  {
    id: 'learned-skills',
    role: 'Learned skills of the user: the omc-learned folder in the Claude Code configuration',
    scope: 'computer',
    content: true,
    locate: () => [join(getClaudeConfigDir(), 'skills', 'omc-learned')],
    writers: ['skill:skillify'],
    consent: none('learned skills have no approval record'),
    offRecord: none('not checked in the code'),
    expiry: none('no expiry'),
    recall: no('recall_search does not read skills'),
    purge: no('removed by deleting the file'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync takes .omc/skills and .agents/skills only (collect.ts)'),
  },
  {
    id: 'claude-notes',
    role: 'Notes of Claude Code: kept by Claude Code, read by OMC',
    scope: 'checkout',
    content: true,
    locate: () => [],
    writers: [],
    consent: rule('the user allows each notes folder by its name; the allowance is kept in the project registry (notes, projects.ts) and applies only to the memory folder it had when allowed'),
    offRecord: none('OMC does not write the notes, so it does not check them'),
    expiry: none('managed by Claude Code'),
    recall: YES,
    purge: no('outside OMC'),
    backup: no('outside OMC'),
    sync: no('outside OMC'),
  },
  {
    id: 'transcripts',
    role: 'OMC session archive: gzip copies of Claude Code transcripts, made by omc session archive; Claude Code keeps its own transcripts, which this store does not list',
    scope: 'computer',
    content: true,
    locate: () => [archiveRoot()],
    writers: ['hook:session-archive', 'cli:omc session archive', 'cli:omc session open'],
    consent: none('no approval of history'),
    offRecord: rule('the model-facing session_search leaves out a session that was ever off-record; the CLI search keeps it'),
    expiry: rule('omc session prune deletes archives outside the keep window; the newest maxEntries stay'),
    recall: YES,
    purge: no('removed by omc session prune, not by omc memory delete'),
    backup: no('the daily backup does not take transcripts'),
    sync: no('the sync bundle does not take transcripts'),
  },
  {
    id: 'memory-snapshots',
    role: 'Daily snapshots of the memory set, copies taken before a restore, and the snapshots of the global library (backups/library beside its folder)',
    scope: 'project',
    content: true,
    locate: (project) => [snapshotDir(memoryOmcRootOf(project)), join(dirname(globalWikiDir()), 'backups', 'library')],
    writers: ['cli:omc memory backup run', 'cli:omc memory restore'],
    consent: none('a snapshot is taken by the user or by the daily job; no approval'),
    offRecord: none('not checked in the code'),
    expiry: rule('the retention limit of the snapshots'),
    recall: no('recall_search does not read snapshots'),
    purge: { kind: 'ask' },
    backup: no('a snapshot is not copied into another snapshot'),
    sync: no('the sync bundle does not take snapshots'),
  },
  {
    id: 'memory-sync',
    role: 'Memory sync state: the base of the last sync and the copies of conflicting incoming texts',
    scope: 'project',
    content: true,
    locate: (project) => [join(memoryOmcRootOf(project), 'state', 'memory-sync')],
    writers: ['module:memory-bundle/sync'],
    consent: none('the sync keeps the base it last synced; no approval'),
    offRecord: none('not checked in the code'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read it'),
    purge: no('omc memory delete clears only the conflict copies (state/memory-sync/conflicts); the sync git repository and the bundles sent keep the text'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync does not send its own state'),
  },
  {
    id: 'memory-import',
    role: 'Import journal: which provider versions and bundles were imported',
    scope: 'project',
    content: false,
    locate: (project) => [join(memoryOmcRootOf(project), 'state', 'memory-import')],
    writers: ['cli:omc memory import'],
    consent: none('the journal records imports; it is not an approval'),
    offRecord: none('not checked in the code'),
    expiry: none('no expiry found in the code'),
    recall: no('holds no memory text'),
    purge: no('holds no memory text'),
    backup: no('holds no memory text'),
    sync: no('holds no memory text'),
  },
  {
    id: 'agent-replay',
    role: 'Replay logs of the agents: one agent-replay-<session>.jsonl per session, read by session_search',
    scope: 'checkout',
    content: true,
    locate: (project) => filesIn(stateOf(project), (name) => /^agent-replay-.+\.jsonl$/.test(name)),
    writers: ['module:subagent-tracker/session-replay'],
    consent: none('a log of the agent runs, not an approval'),
    offRecord: none('the replay writer does not check the off-record marker (session-replay.ts)'),
    expiry: rule('the session-end hook removes the replay log of the session that ends, and every replay log when no session id is known (session-end/index.ts)'),
    recall: YES,
    purge: no('removed by the session end, not by omc memory delete'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'memory-remote',
    role: 'Remote queue: envelopes of tool calls waiting for, or refused by, the memory service that OMC_MEMORY_REMOTE_URL names',
    scope: 'project',
    content: true,
    locate: (project) => [
      join(memoryStateRoot(project), 'state', 'memory-remote'),
      join(getOmcRoot(project), 'state', 'memory-remote'),
    ],
    writers: ['module:memory-provider/remote-ingest'],
    consent: none('the envelopes go to the service the user configured; no approval record'),
    offRecord: rule('nothing is queued or sent for an off-record session (remote-ingest.ts)'),
    expiry: rule('the spool keeps at most 500 envelopes; dropped.jsonl keeps the newest 500 refusals with a body and 100 without one'),
    recall: no('recall_search does not read the queue'),
    purge: no('omc memory delete does not read the queue; the spool empties by sending or by its caps, and dropped.jsonl keeps its newest rows, trimmed by count'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'memory-utility',
    role: 'Memory utility: the owner verdicts and the recall observations, with a copy of the reduced projection (OMC_MEMORY_UTILITY=1)',
    scope: 'project',
    content: false,
    locate: (project) => [join(memoryStateRoot(project), 'memory', 'utility')],
    writers: ['tool:memory_feedback', 'script:memory-utility-posttool.mjs', 'script:memory-recall.mjs'],
    switch: exactSwitch('OMC_MEMORY_UTILITY'),
    consent: rule('the owner verdict comes from memory_feedback, which the host asks the user about before each call; the hooks record observations (post-tool results and owner corrections) with OMC_MEMORY_UTILITY=1 alone, without asking'),
    offRecord: rule(`${OFF_RECORD_WRITE} for memory_feedback; the observation hooks record nothing for an off-record session (bridge.ts)`),
    expiry: none('no expiry found in the code; the rows are kept'),
    recall: no('recall_search does not read them; wiki_query ranks by the reduced rows'),
    purge: no('no delete command; the rows are only appended'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'approvals',
    role: 'Approvals of this computer: which entries and notes the user approved, by hash',
    scope: 'computer',
    content: false,
    locate: () => [approvalStorePath()],
    writers: ['cli:omc memory approve', 'cli:omc memory revoke', 'cli:omc memory review', 'tool:memory_save'],
    consent: none('this file is the approval record itself'),
    offRecord: rule('the approve command refuses a write while memoryWriteRefusal does (memory-review.ts); memory_save refuses too'),
    expiry: none('no expiry'),
    recall: no('holds no memory text'),
    purge: YES,
    backup: no('holds no memory text'),
    sync: no('holds no memory text'),
  },
  {
    id: 'not-reviewed',
    role: 'Not-reviewed list: per project, the rules and manual notes that no approval covers, as entry ids and hashes (transition.ts)',
    scope: 'computer',
    content: false,
    locate: () => [transitionStorePath()],
    writers: ['module:transition'],
    consent: none('a record of the items waiting for review, not an approval'),
    offRecord: rule('an off-record session reads the list and writes nothing: the session start reads it with notReviewedItemsReadOnlyOf (memory-context/index.ts), and omc memory review refuses the rejection (writeRefusal)'),
    expiry: none('no expiry; an entry leaves the list when its item is approved, dismissed or changed'),
    recall: no('recall_search does not read the list'),
    purge: no('omc memory delete does not read the list (purge.ts); an entry leaves it when its item is approved, dismissed or changed'),
    backup: no('holds no memory text'),
    sync: no('holds no memory text'),
  },
  {
    id: 'blacklist',
    role: 'Blacklist: patterns that memory writes may not contain; the list of the project and the list of the global library',
    scope: 'project',
    content: true,
    locate: (project) => [blacklistPath(project), libraryBlacklistPath(globalWikiDir())],
    writers: ['tool:memory_blacklist'],
    consent: none('the list holds the guard rules, not an approval'),
    offRecord: rule(`${OFF_RECORD_WRITE}; checked by memory_blacklist add and remove`),
    expiry: none('no expiry; an entry stays until memory_blacklist remove'),
    recall: no('recall_search does not read the list'),
    purge: no('omc memory delete does not remove entries; memory_blacklist remove does'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync does not send the list; incoming copies are checked against it (sync.ts)'),
  },
  {
    id: 'project-registry',
    role: 'Register of projects on this computer: paths, identities and consent flags, and the allowances of Claude Code notes folders',
    scope: 'computer',
    content: false,
    locate: () => [projectRegistryPath()],
    writers: ['module:projects'],
    consent: rule('the consent flag of each project, and the allowance of each Claude Code notes folder, which names the identity of its memory folder when allowed (projects.ts)'),
    offRecord: none('not checked in the code'),
    expiry: none('no expiry'),
    recall: no('holds no memory text'),
    purge: no('entries are removed by removeProject'),
    backup: no('holds no memory text'),
    sync: no('holds no memory text'),
  },
  {
    id: 'recall-state',
    role: 'Automatic recall state: which entries a session already showed, the handles of async recall runs with their items, and the recalled ids of the memory utility hook; under OMC_MEMORY=1 a linked worktree shares it with its repository',
    scope: 'checkout',
    content: true,
    // Under OMC_MEMORY=1 the hooks keep this state under the memory location of the project (memoryStateRoot), which a linked
    // worktree shares with its repository, not under the .omc of the checkout itself.
    locate: (project) => {
      const state = join(memoryStateRoot(project), 'state');
      return [
        join(state, 'memory-recall.json'),
        join(state, 'memory-recall'),
        join(state, 'recall'),
        join(state, 'memory-utility.json'),
        ...sessionFilesOf(state, 'memory-recall.json'),
        ...sessionFilesOf(state, 'memory-utility.json'),
      ];
    },
    writers: ['script:memory-recall.mjs', 'module:memory-recall/async', 'script:memory-utility-posttool.mjs'],
    consent: none('a record of what was shown, not an approval'),
    offRecord: rule('scripts/memory-recall.mjs answers nothing for an off-record session before the recall and its state writes (memory-recall.mjs:110)'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read it'),
    purge: YES,
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'global-recall-state',
    role: 'Automatic recall state of a session in the home directory, which is in no project (a folder without git keeps a memory of its own): which entries the session already showed and the recalled ids, and the pending handles of async recall runs with their delivery claim files, kept in the state folder of the global library',
    scope: 'computer',
    content: true,
    // The handles of async recall runs of a directory in no project are written under the library state folder too (recallHandlePath, null root).
    locate: () => {
      const state = join(dirname(globalWikiDir()), 'state');
      return [join(state, 'memory-recall.json'), join(state, 'recall'), ...sessionFilesOf(state, 'memory-recall.json')];
    },
    writers: ['script:memory-recall.mjs', 'module:memory-recall/state', 'module:memory-recall/async'],
    consent: none('a record of what was shown, not an approval'),
    offRecord: rule('scripts/memory-recall.mjs answers nothing for an off-record session before the recall and its state writes (memory-recall.mjs:110)'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read it'),
    purge: YES,
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'memory-inbox',
    role: 'Memory inbox: what the user said that may be a memory, waiting for the owner review',
    scope: 'project',
    content: true,
    // The capture writes the inbox under the project memory root (capture.ts), not under the .omc of the checkout.
    locate: (project) => {
      const inbox = inboxPathOf(projectMemoryRootOf(project));
      return [inbox, `${inbox}.lock`];
    },
    writers: ['hook:memory-capture'],
    switch: exactSwitch('OMC_MEMORY_CAPTURE'),
    consent: none('captured candidates wait for the owner review; nothing here is approved'),
    offRecord: rule('capture.ts keeps nothing of an off-record session and passes over its lines (capture.ts:141-177)'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the inbox'),
    purge: no('omc memory delete does not read the inbox (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'publish-queue',
    role: 'Publish queue: queued copies of entry bodies while publishing is on',
    scope: 'project',
    content: true,
    locate: (project) => [publishQueueDir(project)],
    writers: ['module:memory-publish/queue'],
    switch: exactSwitch('OMC_MEMORY_PUBLISH'),
    consent: none('the queue holds copies of entries; it is not an approval'),
    offRecord: rule('the publish guard refuses an entry while this session, or a source of the entry, is off-record (memory-publish/guard.ts)'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the queue'),
    purge: YES,
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'session-journal',
    role: 'Session journal (OMC_COMPACT_STATE=1): the prompts the user typed and the work events of each session',
    scope: 'checkout',
    content: true,
    locate: (project) => [join(getOmcRoot(project), 'state', 'session-journal')],
    writers: ['module:session-journal'],
    switch: trimmedSwitch('OMC_COMPACT_STATE'),
    consent: none('a journal of the session, not an approval'),
    offRecord: rule('recordPrompt and recordToolEvent write no row of an off-record session (session-journal.mjs)'),
    expiry: rule('pruneSessionJournals removes the journals of old sessions (session-journal.mjs)'),
    recall: no('recall_search does not read the journal'),
    purge: no('removed by age, not by omc memory delete'),
    backup: no('the daily backup does not take it'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'session-summaries',
    role: 'Session summaries: one record per ended session in .omc/sessions, and the cached summary of each session in .omc/state (session-summary-<id>.json)',
    scope: 'project',
    content: true,
    locate: (project) => [
      join(getOmcRoot(project), 'sessions'),
      // The HUD's spawn stamp, session-summary-spawn-<id>.json, is not a summary.
      ...filesIn(stateOf(project), (name) => /^session-summary-(?!spawn-).+\.json$/.test(name)),
    ],
    writers: ['hook:session-end', 'script:session-summary.mjs', 'script:session-start.mjs'],
    consent: none('a record of the session, not an approval'),
    offRecord: rule('the HUD starts no cached summary for an off-record session (sessionSummarySpawnDue, hud/index.ts); the record in .omc/sessions is written without a check (exportSessionSummary, session-end/index.ts)'),
    expiry: none('no expiry found in the code'),
    recall: { kind: 'yes', condition: 'only the records in .omc/sessions (session-history-search); the cached summaries in .omc/state are not searched' },
    purge: no('omc memory delete does not read the summaries (purge.ts)'),
    backup: { kind: 'yes', condition: 'the .json records in .omc/sessions and the cached summaries in .omc/state, under OMC_MEMORY=1 (backup.ts, areas session-summaries and session-summary-cache)' },
    sync: no('the sync bundle does not take them'),
  },
  {
    id: 'claude-memory-history',
    role: 'History of the changes Claude Code makes to the memory files of a project: the changed lines, the created or deleted texts and the last known text of each file, per memory folder',
    scope: 'computer',
    content: true,
    locate: () => [getGlobalOmcStatePath('claude-memory-history')],
    writers: ['module:memory-history', 'script:keyword-detector.mjs', 'script:session-start.mjs', 'script:post-tool-verifier.mjs', 'cli:omc memory changes', 'cli:omc memory relocate'],
    switch: exactSwitch('OMC_MEMORY_HISTORY'),
    consent: rule('the OMC_MEMORY_HISTORY=1 switch; nothing is recorded without it'),
    offRecord: none('the prompt hook records the changes without an off-record check (keyword-detector.mjs, recordMemoryHistoryAtPrompt)'),
    expiry: rule('change rows older than 90 days are pruned at most once a day; at most 1000 rows and 5 MiB are kept; the last known texts (texts.json) have no expiry'),
    recall: no('recall_search does not read the change history'),
    purge: no('omc memory delete does not read it (purge.ts); omc memory changes --clear removes the history of a project'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'branch-notes',
    role: 'Branch notes: the last assistant message of the last turn on each git branch, masked for secrets and cut to its last 800 characters',
    scope: 'checkout',
    content: true,
    locate: (project) => [join(stateOf(project), 'branch-notes')],
    writers: ['module:branch-note', 'script:workflow-drift-guard.mjs'],
    consent: rule('the OMC_HANDOFF=1 switch; only a top-level session writes the note (workflow-drift-guard.mjs, saveBranchNote)'),
    offRecord: none('saveBranchNote checks no off-record marker (workflow-drift-guard.mjs); the text is masked for secrets only'),
    expiry: none('one file per repository and branch, replaced by the next Stop; a note older than 24 hours is not offered, but the file stays'),
    recall: no('recall_search does not read branch notes; the next session start on the branch offers the note once (branch-note.mjs)'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'session-imports',
    role: 'Imported sessions: the document, provenance and quarantine files of each session that omc session import reads from another tool, in .omc/imports',
    scope: 'project',
    content: true,
    locate: (project) => [join(getOmcRoot(project), 'imports')],
    writers: ['cli:omc session import'],
    consent: none('the user runs omc session import on a file; the import is not an approval'),
    offRecord: none('not checked in service.ts or session-import.ts'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the imports; a pending import is offered at the next session start (session-import-pointer.mjs)'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'observation-corpora',
    role: 'Observation corpora: the observation rows selected by a filter, saved as one JSON file per corpus with its metadata folder, for the knowledge agent (OMC_OBSERVATIONS=1)',
    scope: 'project',
    content: true,
    locate: (project) => [join(memoryOmcRootOf(project), 'corpora')],
    writers: ['cli:omc memory corpus'],
    switch: trimmedSwitch('OMC_OBSERVATIONS'),
    consent: rule('the OMC_OBSERVATIONS=1 switch, which the observation store needs'),
    offRecord: rule('observationRowsOnRecord leaves out the rows of a session that was ever off-record (observation-corpus.mjs)'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the corpora'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'skill-curator',
    role: 'Skill curator: the usage records, ledger, archives and backups of the learned skills, kept outside every skill folder (OMC_SKILL_CURATOR=1)',
    scope: 'computer',
    content: true,
    locate: () => [skillCuratorPaths().root],
    writers: ['module:learner/curator'],
    switch: exactSwitch('OMC_SKILL_CURATOR'),
    consent: rule('the OMC_SKILL_CURATOR=1 switch, off by default (curator.ts)'),
    offRecord: none('not checked in curator.ts'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the curator folders'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'tuner-skills',
    role: 'Skill tuner backups: the text of a project skill before each tuning, in .omc/tuner/skills/<name>',
    scope: 'project',
    content: true,
    locate: (project) => [join(getOmcRoot(project), 'tuner', 'skills')],
    writers: ['module:tuner/skills'],
    consent: rule('the tuner must be on (isTunerOn reads the tuner state mode); each tuning is one model call'),
    offRecord: none('not checked in skills.ts'),
    expiry: rule('the newest 10 backups of each skill are kept (BACKUPS_KEPT)'),
    recall: no('recall_search does not read the tuner backups'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'ralph-progress',
    role: 'Ralph progress log: progress.txt with the codebase patterns and one entry per ralph iteration, in the project folder or in .omc',
    scope: 'project',
    content: true,
    locate: (project) => [getProgressPath(project), getOmcProgressPath(project)],
    writers: ['module:ralph/progress', 'skill:ralph'],
    consent: none('the log of a ralph run, not an approval'),
    offRecord: none('not checked in progress.ts'),
    expiry: none('no expiry; entries are appended'),
    recall: no('recall_search does not read progress.txt; a ralph run reads its patterns through getPatterns (progress.ts)'),
    purge: no('removed by hand'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'memory-palace',
    role: 'Memory palace: the HTML page of the memory (pages, claims, project memory, notepad, inbox candidates, conflicts, utility conclusions and git history) written by omc memory palace to memory/palace of the memory location; a page written to an --out path lies outside this store (OMC_MEMORY_PALACE=1)',
    scope: 'project',
    content: true,
    locate: (project) => [join(memoryStateRoot(project), 'memory', 'palace')],
    writers: ['cli:omc memory palace'],
    switch: exactSwitch('OMC_MEMORY_PALACE'),
    consent: rule('the OMC_MEMORY_PALACE=1 switch; a page is written only when the user runs omc memory palace'),
    offRecord: none('not checked in memory-palace.ts'),
    expiry: none('no expiry found in the code'),
    recall: no('recall_search does not read the palace page'),
    purge: no('omc memory delete does not read it (purge.ts)'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it'),
  },
  {
    id: 'replan-hints',
    role: 'Replan hints: the manual hints that omc hint add writes, and the ids of the derived hints that omc hint retire drops; the [REPLAN HINTS] block reads them at a ralplan start and at an ultragoal handoff (OMC_REPLAN_HINTS=1)',
    scope: 'checkout',
    content: true,
    locate: (project) => [replanHintsStorePath(getOmcRoot(replanStateAnchor(project)))],
    writers: ['cli:omc hint add', 'cli:omc hint edit', 'cli:omc hint retire'],
    consent: none('omc hint add stores the hint as given; a hint is advisory and grants nothing, so no approval is asked'),
    offRecord: none('not checked in scripts/lib/replan-hints.mjs or src/cli/hint.ts'),
    expiry: rule('a hint stops being listed expires_after_days after its created_at (30 by default, at most 365); the row stays in the file'),
    recall: no('recall_search does not read the hints; the block is read by the keyword-detector hook when OMC_REPLAN_HINTS=1 (scripts/keyword-detector.mjs) and by the ultragoal handoff (replanHintsBlock)'),
    purge: no('omc memory delete does not read it (purge.ts); omc hint retire removes a manual hint from the file, and a retired derived hint keeps only its id in the retired list'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it (collect.ts)'),
  },
  {
    id: 'ultragoal-decisions',
    role: 'Decision rows of an ultragoal plan: the human_reward rows that omc ultragoal reward apply appends, with the reward, the decision, the reason and the follow-up the user typed; the replan hints and omc ultragoal status read them',
    scope: 'checkout',
    content: true,
    locate: (project) => ultragoalDecisionsOf(project),
    writers: ['cli:omc ultragoal reward apply'],
    consent: rule('omc ultragoal reward apply, in a terminal only: it exits 2 under an agent child session or when stdin is not a TTY (applyRefusal)'),
    offRecord: none('not checked in src/features/decision-write/reward.ts'),
    expiry: none('no expiry; rows are appended and no command removes one'),
    recall: no('recall_search does not read the rows; omc ultragoal status prints them (readHumanRewards) and the replan hints are derived from them'),
    purge: no('omc memory delete does not read it (purge.ts); no command removes a row'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it (collect.ts)'),
  },
  {
    id: 'wishes',
    role: 'Wishes for a person: the notes that wish_capture records and omc dream submit keeps, with their evidence; a wish stays open until omc wish done or omc wish drop, or omc dream promote or reject, closes it; the session start and omc attention show the open ones (OMC_WISHLIST=1)',
    scope: 'checkout',
    content: true,
    locate: (project) => [wishesPath(getOmcRoot(project))],
    writers: ['tool:wish_capture', 'cli:omc wish done', 'cli:omc wish drop', 'cli:omc dream submit', 'cli:omc dream promote', 'cli:omc dream reject'],
    switch: exactSwitch('OMC_WISHLIST'),
    consent: none('a note for a person: it never blocks work, never notifies and grants no permission'),
    offRecord: none('captureWish checks no off-record marker (scripts/lib/wishlist.mjs)'),
    expiry: none('no expiry; a wish stays open until it is closed, and 20 may be open at a time (OPEN_WISH_LIMIT)'),
    recall: no('recall_search does not read the wishes; the session start shows up to three open ones (wishSummary, scripts/session-start.mjs)'),
    purge: no('omc memory delete does not read it (purge.ts); no command removes a record: a close appends a new record with its status'),
    backup: no('the daily backup does not take it (backup.ts)'),
    sync: no('the sync bundle does not take it (collect.ts)'),
  },
];
