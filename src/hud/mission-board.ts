import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { withFileLockSync } from '../lib/file-lock.js';
import { parseJsonLines } from '../lib/jsonl.js';
import {
  findWorkspaceRoot,
  getGitTopLevel,
  getOmcRoot,
  getProcessSessionId,
  getWorktreeRoot,
  isLegacyStateMigrationEnabled,
  isSensitiveStateLocation,
  resolveSessionStatePaths,
  validateSessionId,
} from '../lib/worktree-paths.js';
import { truncateToWidth } from '../utils/string-width.js';
import { canonicalizeWorkers } from '../team/worker-canonicalization.js';

export type MissionBoardSource = 'session' | 'team';
export type MissionBoardStatus = 'blocked' | 'waiting' | 'running' | 'done';
export type MissionTimelineEventType = 'handoff' | 'completion' | 'failure' | 'update';

export interface MissionBoardConfig {
  enabled: boolean;
  maxMissions?: number;
  maxAgentsPerMission?: number;
  maxTimelineEvents?: number;
  persistCompletedForMinutes?: number;
}

export interface MissionBoardTimelineEvent {
  id: string;
  at: string;
  kind: MissionTimelineEventType;
  agent: string;
  detail: string;
  sourceKey: string;
}

export interface MissionBoardAgent {
  name: string;
  role?: string;
  ownership?: string;
  status: MissionBoardStatus;
  currentStep?: string | null;
  latestUpdate?: string | null;
  completedSummary?: string | null;
  updatedAt?: string;
}

export interface MissionBoardMission {
  id: string;
  source: MissionBoardSource;
  teamName?: string;
  name: string;
  objective: string;
  createdAt: string;
  updatedAt: string;
  status: MissionBoardStatus;
  workerCount: number;
  taskCounts: {
    total: number;
    pending: number;
    blocked: number;
    inProgress: number;
    completed: number;
    failed: number;
  };
  agents: MissionBoardAgent[];
  timeline: MissionBoardTimelineEvent[];
}

export interface MissionBoardState {
  updatedAt: string;
  missions: MissionBoardMission[];
}

export interface MissionAgentStartInput {
  sessionId: string;
  agentId: string;
  agentType: string;
  parentMode: string;
  taskDescription?: string;
  at?: string;
}

export interface MissionAgentStopInput {
  sessionId: string;
  agentId: string;
  success: boolean;
  outputSummary?: string;
  at?: string;
}

interface TeamConfigLike {
  name?: string;
  task?: string;
  created_at?: string;
  worker_count?: number;
  workers?: Array<{
    name?: string;
    role?: string;
    assigned_tasks?: string[];
  }>;
}

interface TeamTaskLike {
  id?: string;
  subject?: string;
  description?: string;
  status?: string;
  owner?: string;
  completed_at?: string;
  result?: string;
  summary?: string;
  error?: string;
}

interface WorkerStatusLike {
  state?: string;
  current_task_id?: string;
  reason?: string;
  updated_at?: string;
}

interface WorkerHeartbeatLike {
  last_turn_at?: string;
}

interface TeamEventLike {
  event_id?: string;
  type?: string;
  worker?: string;
  task_id?: string;
  reason?: string;
  created_at?: string;
}

interface TeamMailboxLike {
  messages?: Array<{
    message_id?: string;
    from_worker?: string;
    to_worker?: string;
    body?: string;
    created_at?: string;
  }>;
}

const DEFAULT_CONFIG: Required<MissionBoardConfig> = {
  enabled: false,
  maxMissions: 2,
  maxAgentsPerMission: 3,
  maxTimelineEvents: 3,
  persistCompletedForMinutes: 20,
};

const STATUS_ORDER: Record<MissionBoardStatus, number> = {
  running: 0,
  blocked: 1,
  waiting: 2,
  done: 3,
};

export const DEFAULT_MISSION_BOARD_CONFIG: MissionBoardConfig = DEFAULT_CONFIG;

function resolveConfig(config?: MissionBoardConfig): Required<MissionBoardConfig> {
  return {
    ...DEFAULT_CONFIG,
    ...config,
    enabled: config?.enabled ?? DEFAULT_CONFIG.enabled,
  };
}

function readJsonSafe<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function readJsonLinesSafe<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  try {
    return parseJsonLines<T>(readFileSync(path, 'utf-8'));
  } catch {
    return [];
  }
}

/**
 * Perform a one-shot legacy → session-scoped migration when:
 *   - OMC_MIGRATE_LEGACY_STATE=1 is set, AND
 *   - the session-scoped file does not yet exist, AND
 *   - a legacy file exists.
 * Uses a `.migrating` sentinel + atomic rename for crash safety.
 * No caller opt-in is exposed — gated solely on the env var because
 * mission-board callers don't thread a migration flag through the call stack.
 */
function maybeMigrateLegacy(paths: ReturnType<typeof resolveSessionStatePaths>, extraLegacyPath?: string | null): void {
  if (!isLegacyStateMigrationEnabled()) return;
  if (!paths.sessionScoped) return;
  if (existsSync(paths.sessionScoped)) return;
  const source = extraLegacyPath && existsSync(extraLegacyPath)
    ? extraLegacyPath
    : (existsSync(paths.legacy) ? paths.legacy : null);
  if (!source) return;

  const sentinel = paths.sessionScoped + '.migrating';
  try {
    const sessionDir = join(paths.sessionScoped, '..');
    if (!existsSync(sessionDir)) {
      mkdirSync(sessionDir, { recursive: true });
    }
    copyFileSync(source, sentinel);
    renameSync(sentinel, paths.sessionScoped);
  } catch {
    // migration is best-effort; ignore failures so normal write proceeds
    try { renameSync(sentinel, sentinel + '.failed'); } catch { /* ignore */ }
  }
}

function resolveMissionDirectory(directory: string): string {
  const workspaceRoot = findWorkspaceRoot(directory);
  if (workspaceRoot && (process.env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))) return workspaceRoot;
  const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  return resolveRoot(directory) ?? directory;
}

function legacyMissionSessionFile(directory: string, sessionId: string, normalizedPath: string): string | null {
  if (process.env.OMC_STATE_DIR) return null;
  try {
    const rawDirectory = resolve(directory);
    const normalizedDirectory = resolve(resolveMissionDirectory(directory));
    if (rawDirectory === normalizedDirectory) return null;
    const legacyPath = resolveSessionStatePaths('mission-state', sessionId, rawDirectory).sessionScoped;
    if (!legacyPath || resolve(legacyPath) === resolve(normalizedPath)) return null;
    return legacyPath;
  } catch {
    return null;
  }
}

function legacyMissionSessionsRoot(directory: string): string | null {
  if (process.env.OMC_STATE_DIR) return null;
  try {
    const rawDirectory = resolve(directory);
    const normalizedDirectory = resolve(resolveMissionDirectory(directory));
    if (rawDirectory === normalizedDirectory) return null;
    const probe = resolveSessionStatePaths('mission-state', 'probe-session', rawDirectory).sessionScoped;
    if (!probe) return null;
    const legacyRoot = dirname(dirname(probe));
    const normalizedRoot = join(getOmcRoot(normalizedDirectory), 'state', 'sessions');
    return resolve(legacyRoot) === resolve(normalizedRoot) ? null : legacyRoot;
  } catch {
    return null;
  }
}

function writeState(directory: string, state: MissionBoardState, sessionId?: string): MissionBoardState {
  const paths = resolveSessionStatePaths('mission-state', sessionId, resolveMissionDirectory(directory));
  const writePath = paths.effectiveWrite;
  const stateDir = join(writePath, '..');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  withFileLockSync(writePath + '.lock', () => {
    atomicWriteJsonSync(writePath, state);
  });
  return state;
}

function parseTime(value: string | undefined | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compactText(value: string | null | undefined, width = 64): string | null {
  const trimmed = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!trimmed) return null;
  return truncateToWidth(trimmed, width);
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--:--';
  return date.toISOString().slice(11, 16);
}

function latest(...values: Array<string | undefined | null>): string | undefined {
  return values
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => parseTime(right) - parseTime(left))[0];
}

function shortAgentType(agentType: string): string {
  return agentType.replace(/^oh-my-claudecode:/, '').trim() || 'agent';
}

function sessionAgentName(agentType: string, agentId: string): string {
  return `${shortAgentType(agentType)}:${agentId.slice(0, 7)}`;
}

function summarizeTask(task?: TeamTaskLike | null): string | null {
  if (!task) return null;
  return compactText(task.result || task.summary || task.error || task.subject || task.description, 56);
}

function deriveSessionStatus(mission: MissionBoardMission): MissionBoardStatus {
  if (mission.taskCounts.inProgress > 0) return 'running';
  if (mission.taskCounts.blocked > 0 || mission.taskCounts.failed > 0) return 'blocked';
  if (mission.taskCounts.completed === mission.taskCounts.total && mission.taskCounts.total > 0) return 'done';
  return 'waiting';
}

function ensureSessionMission(state: MissionBoardState, input: MissionAgentStartInput): MissionBoardMission {
  const missionId = `session:${input.sessionId}:${input.parentMode || 'session'}`;
  let mission = state.missions.find((entry) => entry.id === missionId && entry.source === 'session');
  if (!mission) {
    mission = {
      id: missionId,
      source: 'session',
      name: input.parentMode || 'session',
      objective: compactText(input.taskDescription, 72) || 'Session mission',
      createdAt: input.at || new Date().toISOString(),
      updatedAt: input.at || new Date().toISOString(),
      status: 'running',
      workerCount: 0,
      taskCounts: { total: 0, pending: 0, blocked: 0, inProgress: 0, completed: 0, failed: 0 },
      agents: [],
      timeline: [],
    };
    state.missions.push(mission);
  }
  return mission;
}

function recalcSessionMission(mission: MissionBoardMission): void {
  mission.workerCount = mission.agents.length;
  mission.taskCounts = {
    total: mission.agents.length,
    pending: mission.agents.filter((agent) => agent.status === 'waiting').length,
    blocked: mission.agents.filter((agent) => agent.status === 'blocked').length,
    inProgress: mission.agents.filter((agent) => agent.status === 'running').length,
    completed: mission.agents.filter((agent) => agent.status === 'done').length,
    failed: 0,
  };
  mission.status = deriveSessionStatus(mission);
}

export function readMissionBoardState(directory: string, sessionId?: string): MissionBoardState | null {
  const effectiveSessionId = sessionId ?? getProcessSessionId();
  const paths = resolveSessionStatePaths('mission-state', effectiveSessionId, resolveMissionDirectory(directory));
  const legacyCwdFile = effectiveSessionId
    ? legacyMissionSessionFile(directory, effectiveSessionId, paths.sessionScoped)
    : null;
  maybeMigrateLegacy(paths, legacyCwdFile);

  if (effectiveSessionId) {
    // Session-scoped read: keep the normalized session path first and only
    // fall back to the same session's former original-cwd file, never to the
    // unscoped legacy state file (which would leak across sessions).
    const normalized = readJsonSafe<MissionBoardState>(paths.sessionScoped);
    if (normalized) return normalized;
    return legacyCwdFile ? readJsonSafe<MissionBoardState>(legacyCwdFile) : null;
  }

  return readJsonSafe<MissionBoardState>(paths.effectiveRead);
}

export function recordMissionAgentStart(directory: string, input: MissionAgentStartInput, sessionId?: string): MissionBoardState {
  const effectiveSessionId = sessionId ?? getProcessSessionId();
  const now = input.at || new Date().toISOString();
  const state = readMissionBoardState(directory, effectiveSessionId) || { updatedAt: now, missions: [] };
  const mission = ensureSessionMission(state, input);
  const agentName = sessionAgentName(input.agentType, input.agentId);
  const agent = mission.agents.find((entry) => entry.ownership === input.agentId) || {
    name: agentName,
    role: shortAgentType(input.agentType),
    ownership: input.agentId,
    status: 'running' as MissionBoardStatus,
    currentStep: null,
    latestUpdate: null,
    completedSummary: null,
    updatedAt: now,
  };

  agent.status = 'running';
  agent.currentStep = compactText(input.taskDescription, 56);
  agent.latestUpdate = compactText(input.taskDescription, 64);
  agent.completedSummary = null;
  agent.updatedAt = now;
  if (!mission.agents.includes(agent)) {
    mission.agents.push(agent);
  }

  mission.updatedAt = now;
  mission.timeline.push({
    id: `session-start:${input.agentId}:${now}`,
    at: now,
    kind: 'update',
    agent: agent.name,
    detail: compactText(input.taskDescription || `started ${agent.name}`, 72) || `started ${agent.name}`,
    sourceKey: `session-start:${input.agentId}`,
  });
  mission.timeline = mission.timeline.slice(-DEFAULT_CONFIG.maxTimelineEvents);
  recalcSessionMission(mission);
  state.updatedAt = now;
  return writeState(directory, state, effectiveSessionId);
}

export function recordMissionAgentStop(directory: string, input: MissionAgentStopInput, sessionId?: string): MissionBoardState {
  const effectiveSessionId = sessionId ?? getProcessSessionId();
  const now = input.at || new Date().toISOString();
  const state = readMissionBoardState(directory, effectiveSessionId) || { updatedAt: now, missions: [] };
  const mission = state.missions
    .filter((entry) => entry.source === 'session' && entry.id.startsWith(`session:${input.sessionId}:`))
    .sort((left, right) => parseTime(right.updatedAt) - parseTime(left.updatedAt))[0];
  if (!mission) {
    return state;
  }

  const agent = mission.agents.find((entry) => entry.ownership === input.agentId) || mission.agents[0];
  if (!agent) {
    return state;
  }

  agent.status = input.success ? 'done' : 'blocked';
  agent.currentStep = null;
  agent.latestUpdate = compactText(input.outputSummary, 64) || (input.success ? 'completed' : 'blocked');
  agent.completedSummary = input.success ? compactText(input.outputSummary, 64) : null;
  agent.updatedAt = now;
  mission.updatedAt = now;
  mission.timeline.push({
    id: `session-stop:${input.agentId}:${now}`,
    at: now,
    kind: input.success ? 'completion' : 'failure',
    agent: agent.name,
    detail: compactText(input.outputSummary || (input.success ? 'completed' : 'blocked'), 72) || (input.success ? 'completed' : 'blocked'),
    sourceKey: `session-stop:${input.agentId}`,
  });
  recalcSessionMission(mission);
  state.updatedAt = now;
  return writeState(directory, state, effectiveSessionId);
}

function deriveTeamStatus(taskCounts: MissionBoardMission['taskCounts'], agents: MissionBoardAgent[]): MissionBoardStatus {
  if (taskCounts.inProgress > 0 || agents.some((agent) => agent.status === 'running')) {
    return 'running';
  }
  if (taskCounts.blocked > 0 || taskCounts.failed > 0 || agents.some((agent) => agent.status === 'blocked')) {
    return 'blocked';
  }
  if (taskCounts.total > 0 && taskCounts.completed === taskCounts.total) {
    return 'done';
  }
  return 'waiting';
}

function deriveWorkerStatus(workerStatus: WorkerStatusLike | null, task?: TeamTaskLike): MissionBoardStatus {
  if (workerStatus?.state === 'blocked' || workerStatus?.state === 'failed' || task?.status === 'blocked' || task?.status === 'failed') return 'blocked';
  if (workerStatus?.state === 'working' || task?.status === 'in_progress') return 'running';
  if (workerStatus?.state === 'done' || task?.status === 'completed') return 'done';
  return 'waiting';
}

function collectTeamMission(teamRoot: string, teamName: string, config: Required<MissionBoardConfig>): MissionBoardMission | null {
  const teamConfig = readJsonSafe<TeamConfigLike>(join(teamRoot, 'config.json'));
  if (!teamConfig) return null;

  const workers = canonicalizeWorkers((Array.isArray(teamConfig.workers) ? teamConfig.workers : []).map((worker, index) => ({
    name: worker.name ?? '',
    index: index + 1,
    role: worker.role ?? 'worker',
    assigned_tasks: Array.isArray(worker.assigned_tasks) ? worker.assigned_tasks : [],
  }))).workers;
  const tasksDir = join(teamRoot, 'tasks');
  const tasks = existsSync(tasksDir)
    ? readdirSync(tasksDir)
      .filter((entry) => /^(?:task-)?\d+\.json$/i.test(entry))
      .map((entry) => readJsonSafe<TeamTaskLike>(join(tasksDir, entry)))
      .filter((task): task is TeamTaskLike => Boolean(task?.id))
    : [];
  const taskById = new Map(tasks.map((task) => [task.id!, task] as const));
  const taskCounts = {
    total: tasks.length,
    pending: tasks.filter((task) => task.status === 'pending').length,
    blocked: tasks.filter((task) => task.status === 'blocked').length,
    inProgress: tasks.filter((task) => task.status === 'in_progress').length,
    completed: tasks.filter((task) => task.status === 'completed').length,
    failed: tasks.filter((task) => task.status === 'failed').length,
  };

  const timeline: MissionBoardTimelineEvent[] = [];
  for (const event of readJsonLinesSafe<TeamEventLike>(join(teamRoot, 'events.jsonl'))) {
    if (!event.created_at || !event.type) continue;
    if (event.type === 'task_completed' || event.type === 'task_failed') {
      timeline.push({
        id: `event:${event.event_id || `${event.type}:${event.created_at}`}`,
        at: event.created_at,
        kind: event.type === 'task_completed' ? 'completion' : 'failure',
        agent: event.worker || 'leader-fixed',
        detail: compactText(`${event.type === 'task_completed' ? 'completed' : 'failed'} task ${event.task_id ?? '?'}`, 72) || event.type,
        sourceKey: `event:${event.event_id || event.type}`,
      });
    } else if (event.type === 'team_leader_nudge' || event.type === 'worker_idle' || event.type === 'worker_stopped') {
      timeline.push({
        id: `event:${event.event_id || `${event.type}:${event.created_at}`}`,
        at: event.created_at,
        kind: 'update',
        agent: event.worker || 'leader-fixed',
        detail: compactText(event.reason || event.type.replace(/_/g, ' '), 72) || event.type,
        sourceKey: `event:${event.event_id || event.type}`,
      });
    }
  }

  for (const worker of workers) {
    const workerName = worker.name?.trim();
    if (!workerName) continue;
    const mailbox = readJsonSafe<TeamMailboxLike>(join(teamRoot, 'mailbox', `${workerName}.json`));
    for (const message of mailbox?.messages ?? []) {
      if (!message.created_at || !message.body) continue;
      timeline.push({
        id: `handoff:${message.message_id || `${workerName}:${message.created_at}`}`,
        at: message.created_at,
        kind: 'handoff',
        agent: workerName,
        detail: compactText(message.body, 72) || 'handoff',
        sourceKey: `handoff:${message.message_id || workerName}`,
      });
    }
  }

  timeline.sort((left, right) => parseTime(left.at) - parseTime(right.at));

  const agents = workers.slice(0, config.maxAgentsPerMission).map((worker) => {
    const workerName = worker.name?.trim() || 'worker';
    const workerStatus = readJsonSafe<WorkerStatusLike>(join(teamRoot, 'workers', workerName, 'status.json'));
    const heartbeat = readJsonSafe<WorkerHeartbeatLike>(join(teamRoot, 'workers', workerName, 'heartbeat.json'));
    const ownedTasks = tasks.filter((task) => task.owner === workerName);
    const currentTask = (workerStatus?.current_task_id ? taskById.get(workerStatus.current_task_id) : undefined)
      || ownedTasks.find((task) => task.status === 'in_progress')
      || ownedTasks.find((task) => task.status === 'blocked')
      || (worker.assigned_tasks || []).map((taskId) => taskById.get(taskId)).find(Boolean)
      || undefined;
    const completedTask = [...ownedTasks]
      .filter((task) => task.status === 'completed' || task.status === 'failed')
      .sort((left, right) => parseTime(right.completed_at) - parseTime(left.completed_at))[0];
    const latestTimeline = [...timeline].reverse().find((entry) => entry.agent === workerName);
    const ownership = Array.from(new Set([
      ...(worker.assigned_tasks || []),
      ...ownedTasks.map((task) => task.id || ''),
    ].filter(Boolean)))
      .map((taskId) => `#${taskId}`)
      .join(',');

    return {
      name: workerName,
      role: worker.role,
      ownership: ownership || undefined,
      status: deriveWorkerStatus(workerStatus ?? null, currentTask),
      currentStep: compactText(
        workerStatus?.reason
        || (currentTask?.id && currentTask.subject ? `#${currentTask.id} ${currentTask.subject}` : currentTask?.subject)
        || currentTask?.description,
        56,
      ),
      latestUpdate: compactText(workerStatus?.reason || latestTimeline?.detail || summarizeTask(currentTask), 64),
      completedSummary: summarizeTask(completedTask),
      updatedAt: latest(workerStatus?.updated_at, heartbeat?.last_turn_at, latestTimeline?.at, completedTask?.completed_at),
    } satisfies MissionBoardAgent;
  });

  const createdAt = teamConfig.created_at || latest(...timeline.map((entry) => entry.at)) || new Date().toISOString();
  const updatedAt = latest(createdAt, ...timeline.map((entry) => entry.at), ...agents.map((agent) => agent.updatedAt)) || createdAt;

  return {
    id: `team:${teamName}`,
    source: 'team',
    teamName,
    name: teamName,
    objective: compactText(teamConfig.task, 72) || teamName,
    createdAt,
    updatedAt,
    status: deriveTeamStatus(taskCounts, agents),
    workerCount: workers.length,
    taskCounts,
    agents,
    timeline: timeline.slice(-config.maxTimelineEvents),
  };
}

function mergeMissions(previous: MissionBoardState | null, teamMissions: MissionBoardMission[], config: Required<MissionBoardConfig>): MissionBoardMission[] {
  const previousMissions = previous?.missions || [];
  const sessionMissions = previousMissions.filter((mission) => mission.source === 'session');
  const currentIds = new Set(teamMissions.map((mission) => mission.id));
  const cutoff = Date.now() - (config.persistCompletedForMinutes * 60_000);
  const preservedTeams = previousMissions.filter((mission) => (
    mission.source === 'team'
    && !currentIds.has(mission.id)
    && mission.status === 'done'
    && parseTime(mission.updatedAt) >= cutoff
  ));

  return [...teamMissions, ...sessionMissions, ...preservedTeams]
    .sort((left, right) => {
      const statusDelta = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
      if (statusDelta !== 0) return statusDelta;
      return parseTime(right.updatedAt) - parseTime(left.updatedAt);
    })
    .slice(0, config.maxMissions);
}

function collectTeamMissions(directory: string, config: Required<MissionBoardConfig>): MissionBoardMission[] {
  const teamsRoot = join(getOmcRoot(directory), 'state', 'team');
  return existsSync(teamsRoot)
    ? readdirSync(teamsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => collectTeamMission(join(teamsRoot, entry.name), entry.name, config))
      .filter((mission): mission is MissionBoardMission => Boolean(mission))
    : [];
}

/**
 * Build a team-only board view without reading or persisting session snapshots.
 * Used by readers that have no session ids to aggregate.
 */
export function discoverTeamMissionBoardState(directory: string, rawConfig: MissionBoardConfig = DEFAULT_CONFIG): MissionBoardState {
  const config = resolveConfig(rawConfig);
  return mergeMissionBoardStates(
    [{ updatedAt: new Date().toISOString(), missions: collectTeamMissions(directory, config) }],
    config,
  );
}

export function refreshMissionBoardState(directory: string, rawConfig: MissionBoardConfig = DEFAULT_CONFIG, sessionId?: string): MissionBoardState {
  const effectiveSessionId = sessionId ?? getProcessSessionId();
  const config = resolveConfig(rawConfig);
  const previous = readMissionBoardState(directory, effectiveSessionId);
  const teamMissions = collectTeamMissions(directory, config);

  const state: MissionBoardState = {
    updatedAt: new Date().toISOString(),
    missions: mergeMissions(previous, teamMissions, config),
  };
  return writeState(directory, state, effectiveSessionId);
}

/**
 * List session ids that have a persisted mission board state, newest first.
 *
 * Process-scoped ids (`pid-<pid>-<timestamp>`) are excluded. Those come from
 * `getProcessSessionId()`, which mints a fresh id per process, so their
 * directories are per-process scratch files that never name a [CC] session.
 */
export function listMissionBoardSessionIds(directory: string): string[] {
  const sessionsRoot = join(getOmcRoot(resolveMissionDirectory(directory)), 'state', 'sessions');
  const roots = [sessionsRoot];
  const legacyRoot = legacyMissionSessionsRoot(directory);
  if (legacyRoot && resolve(legacyRoot) !== resolve(sessionsRoot)) roots.push(legacyRoot);

  const sessions = new Map<string, number>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('pid-')) continue;
      try {
        validateSessionId(entry.name);
      } catch {
        // Ignore malformed directories rather than letting one break aggregation.
        continue;
      }
      const file = join(root, entry.name, 'mission-state.json');
      try {
        const updatedAt = statSync(file).mtimeMs;
        const previous = sessions.get(entry.name);
        if (previous === undefined || updatedAt > previous) sessions.set(entry.name, updatedAt);
      } catch {
        // No persisted mission state for this session (or it was removed mid-scan).
      }
    }
  }

  return [...sessions.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([sessionId]) => sessionId);
}

/**
 * Merge per-session mission board snapshots into a single view.
 *
 * Mission ids are already session-scoped (`session:<sessionId>:<parentMode>`), so
 * concatenating them is lossless and no cross-session dedupe is needed. Completed
 * missions older than `persistCompletedForMinutes` are dropped so snapshots from
 * long-finished sessions do not linger on the board.
 */
export function mergeMissionBoardStates(
  states: MissionBoardState[],
  rawConfig: MissionBoardConfig = DEFAULT_CONFIG,
): MissionBoardState {
  const config = resolveConfig(rawConfig);
  const cutoff = Date.now() - (config.persistCompletedForMinutes * 60_000);
  const byId = new Map<string, MissionBoardMission>();

  for (const state of states) {
    for (const mission of state.missions) {
      if (mission.status === 'done' && parseTime(mission.updatedAt) < cutoff) continue;
      const existing = byId.get(mission.id);
      if (!existing || parseTime(mission.updatedAt) >= parseTime(existing.updatedAt)) {
        byId.set(mission.id, mission);
      }
    }
  }

  const missions = [...byId.values()]
    .sort((left, right) => {
      const statusDelta = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
      if (statusDelta !== 0) return statusDelta;
      return parseTime(right.updatedAt) - parseTime(left.updatedAt);
    })
    .slice(0, config.maxMissions);

  return { updatedAt: new Date().toISOString(), missions };
}

export function renderMissionBoard(
  state: MissionBoardState | null,
  rawConfig: MissionBoardConfig = DEFAULT_CONFIG,
): string[] {
  if (!state || !Array.isArray(state.missions) || state.missions.length === 0) return [];
  const config = resolveConfig(rawConfig);
  const lines: string[] = [];

  for (const mission of state.missions.slice(0, config.maxMissions)) {
    const summary = [
      `${mission.taskCounts.completed}/${mission.taskCounts.total} done`,
      ...(mission.taskCounts.inProgress > 0 ? [`${mission.taskCounts.inProgress} active`] : []),
      ...(mission.taskCounts.blocked > 0 ? [`${mission.taskCounts.blocked} blocked`] : []),
      ...(mission.taskCounts.pending > 0 ? [`${mission.taskCounts.pending} waiting`] : []),
      ...(mission.taskCounts.failed > 0 ? [`${mission.taskCounts.failed} failed`] : []),
    ].join(' · ');
    lines.push(`MISSION ${mission.name} [${mission.status}] · ${summary} · ${mission.objective}`);
    for (const agent of mission.agents.slice(0, config.maxAgentsPerMission)) {
      const badge = agent.status === 'running'
        ? 'run'
        : agent.status === 'blocked'
          ? 'blk'
          : agent.status === 'done'
            ? 'done'
            : 'wait';
      const detail = agent.status === 'done'
        ? agent.completedSummary || agent.latestUpdate || agent.currentStep || 'done'
        : agent.latestUpdate || agent.currentStep || 'no update';
      lines.push(`  [${badge}] ${agent.name}${agent.role ? ` (${agent.role})` : ''}${agent.ownership ? ` · own:${agent.ownership}` : ''} · ${detail}`);
    }
    if (mission.timeline.length > 0) {
      const timeline = mission.timeline.slice(-config.maxTimelineEvents).map((entry) => {
        const label = entry.kind === 'completion'
          ? 'done'
          : entry.kind === 'failure'
            ? 'fail'
            : entry.kind;
        return `${formatTime(entry.at)} ${label} ${entry.agent}: ${entry.detail}`;
      }).join(' | ');
      lines.push(`  timeline: ${timeline}`);
    }
  }

  return lines;
}
