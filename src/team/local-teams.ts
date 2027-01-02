/**
 * Index of the teams started on this computer, kept in the global OMC state so that
 * team listings find teams in every project. Reading the index never writes. A failed
 * write never stops a team start or a team shutdown; callers log and continue.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { safeRealpath } from '../lib/safe-realpath.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { atomicWriteJson } from './fs-utils.js';
import { readTeamConfig } from './monitor.js';
import { teamOmcRoot, teamStateRoot } from './state-paths.js';
import { isValidTeamInstanceId, type TeamConfig, type TeamInstanceId } from './types.js';

export interface LocalTeamRecord {
  schema_version: 1;
  instance_id: TeamInstanceId;
  team_name: string;
  cwd: string;
  team_state_root: string;
  created_at: string;
}

export interface LocalTeam {
  /** Null for a team found only by scanning its project, without an index record. */
  instance_id: TeamInstanceId | null;
  team_name: string;
  cwd: string;
  team_state_root: string;
  created_at: string;
  config: TeamConfig;
}

export interface UnreadableTeam {
  team_name: string;
  cwd: string;
  reason: string;
}

export interface LocalTeamsRead {
  teams: LocalTeam[];
  unreadable: UnreadableTeam[];
}

interface IndexedRecord {
  path: string;
  record: LocalTeamRecord;
}

const STATE_DIR_DIFFERS = 'team state is not readable from here (OMC_STATE_DIR differs)';
const STATE_IDENTITY_CHANGED = 'team state is kept under another project identity (the project folder moved or its identity changed)';
const STATE_DAMAGED = 'the team state is damaged';

function registryDir(): string {
  return getGlobalOmcStatePath('teams');
}

function registryPath(instanceId: TeamInstanceId): string {
  if (!isValidTeamInstanceId(instanceId)) throw new Error(`invalid team instance id: ${String(instanceId)}`);
  return join(registryDir(), `${instanceId}.json`);
}

function isLocalTeamRecord(value: unknown): value is LocalTeamRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return r.schema_version === 1
    && typeof r.instance_id === 'string'
    && typeof r.team_name === 'string'
    && typeof r.cwd === 'string'
    && typeof r.team_state_root === 'string'
    && typeof r.created_at === 'string';
}

/** Index records that parse and have a known schema. Unparseable or unknown files are skipped. */
function readRecords(): IndexedRecord[] {
  const dir = registryDir();
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const records: IndexedRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const value: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      if (isLocalTeamRecord(value)) records.push({ path, record: value });
    } catch {
      // Not a record this version can read: skipped.
    }
  }
  return records;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * A record is stale only when its team folder is gone while the folder that holds it still exists.
 * A team kept in its project is held by the project folder; a team kept under OMC_STATE_DIR is held
 * by its state/team folder. A relative state root is read against the process folder, so it says
 * nothing about the team and the record stays. An unmounted disk takes the holder with it, so it stays too.
 */
function isStaleRecord(record: LocalTeamRecord): boolean {
  const stateRoot = record.team_state_root;
  if (!isAbsolute(stateRoot) || existsSync(stateRoot)) return false;
  const holder = isInside(record.cwd, stateRoot) ? record.cwd : dirname(stateRoot);
  return existsSync(holder);
}

/** The reason a record's team state is not where this computer computes it. */
function mismatchReason(record: LocalTeamRecord): string {
  const customDir = process.env.OMC_STATE_DIR;
  const expectedBase = customDir ? resolve(customDir) : resolve(record.cwd);
  return isInside(expectedBase, record.team_state_root) ? STATE_IDENTITY_CHANGED : STATE_DIR_DIFFERS;
}

/** Writes the index record. Stale records (see isStaleRecord) are removed first. */
export function registerLocalTeam(record: LocalTeamRecord): void {
  const path = registryPath(record.instance_id);
  for (const entry of readRecords()) {
    if (isStaleRecord(entry.record)) rmSync(entry.path, { force: true });
  }
  atomicWriteJson(path, record);
}

/** Removes the index record of a closed team. A missing record is not an error. */
export function unregisterLocalTeam(instanceId: TeamInstanceId): void {
  rmSync(registryPath(instanceId), { force: true });
}

function teamKey(cwd: string, teamName: string): string {
  return `${safeRealpath(cwd)}\0${teamName}`;
}

function teamDirNames(root: string): string[] {
  if (!existsSync(root) || !statSync(root).isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * Lists the teams on this computer. Index records come from every project. `cwd` also
 * adds the teams of that project that have no index record. Never writes.
 */
export async function readLocalTeams(options: { cwd?: string } = {}): Promise<LocalTeamsRead> {
  const teams: LocalTeam[] = [];
  const unreadable: UnreadableTeam[] = [];
  const seenTeams = new Set<string>();
  const seenUnreadable = new Set<string>();
  const addTeam = (team: LocalTeam): void => {
    const key = team.instance_id ?? teamKey(team.cwd, team.team_name);
    if (seenTeams.has(key)) return;
    seenTeams.add(key);
    teams.push(team);
  };
  const addUnreadable = (entry: UnreadableTeam): void => {
    const key = teamKey(entry.cwd, entry.team_name);
    if (seenUnreadable.has(key)) return;
    seenUnreadable.add(key);
    unreadable.push(entry);
  };

  for (const { record } of readRecords()) {
    const { team_name: teamName, cwd, team_state_root: stateRoot } = record;
    if (!existsSync(stateRoot)) continue;
    if (safeRealpath(teamStateRoot(cwd, teamName)) !== safeRealpath(stateRoot)) {
      addUnreadable({ team_name: teamName, cwd, reason: mismatchReason(record) });
      continue;
    }
    let config: TeamConfig | null;
    try {
      config = await readTeamConfig(teamName, cwd);
    } catch {
      addUnreadable({ team_name: teamName, cwd, reason: STATE_DAMAGED });
      continue;
    }
    // No config, or another instance under the same name: an unfinished start or a newer team.
    if (!config || config.instance_id !== record.instance_id) continue;
    addTeam({
      instance_id: record.instance_id,
      team_name: teamName,
      cwd,
      team_state_root: stateRoot,
      created_at: record.created_at,
      config,
    });
  }

  if (options.cwd !== undefined) {
    const cwd = resolve(options.cwd);
    for (const teamName of teamDirNames(join(teamOmcRoot(cwd), 'state', 'team'))) {
      let config: TeamConfig | null;
      try {
        config = await readTeamConfig(teamName, cwd);
      } catch {
        addUnreadable({ team_name: teamName, cwd, reason: STATE_DAMAGED });
        continue;
      }
      if (!config) continue;
      addTeam({
        instance_id: config.instance_id ?? null,
        team_name: teamName,
        cwd,
        team_state_root: teamStateRoot(cwd, teamName),
        created_at: config.created_at,
        config,
      });
    }
  }
  return { teams, unreadable };
}

export async function listLocalTeams(options: { cwd?: string } = {}): Promise<LocalTeam[]> {
  return (await readLocalTeams(options)).teams;
}
