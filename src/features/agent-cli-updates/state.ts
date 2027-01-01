/**
 * State of the agent CLI version check: which agents the team used, when the check last ran, and the installed and latest
 * versions it found. One file per user, <OMC config dir>/agent-cli-updates.json.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { getOmcConfigDir } from '../../utils/config-dir.js';

export interface AgentCliVersions {
  installed: string;
  latest: string;
}

export interface AgentCliUpdateState {
  /** ISO time of the last team start that used each agent. */
  used: Record<string, string>;
  /** Epoch ms of the last scheduled check. */
  checkedAt?: number;
  /** The built-in agents the last scheduled check covered. */
  checkedAgents: string[];
  agents: Record<string, AgentCliVersions>;
  /** The latest version the user already tried to update to, by agent. */
  tried: Record<string, string>;
}

function emptyState(): AgentCliUpdateState {
  return { used: {}, checkedAgents: [], agents: {}, tried: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function versionsRecord(value: unknown): Record<string, AgentCliVersions> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, AgentCliVersions] => {
    const versions = entry[1];
    return isRecord(versions) && typeof versions.installed === 'string' && typeof versions.latest === 'string';
  }));
}

export function agentCliUpdateStatePath(): string {
  return join(getOmcConfigDir(), 'agent-cli-updates.json');
}

/** The stored state. A missing or unreadable file gives the empty state. */
export function readAgentCliUpdateState(): AgentCliUpdateState {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(agentCliUpdateStatePath(), 'utf8'));
  } catch {
    return emptyState();
  }
  if (!isRecord(value)) return emptyState();
  return {
    used: stringRecord(value.used),
    checkedAt: typeof value.checkedAt === 'number' ? value.checkedAt : undefined,
    checkedAgents: stringArray(value.checkedAgents),
    agents: versionsRecord(value.agents),
    tried: stringRecord(value.tried),
  };
}

/** Read-modify-write under a file lock, so concurrent writers do not drop each other's changes. */
export function updateAgentCliUpdateState(mutate: (state: AgentCliUpdateState) => AgentCliUpdateState): void {
  const file = agentCliUpdateStatePath();
  mkdirSync(dirname(file), { recursive: true });
  withFileLockSync(`${file}.lock`, () => {
    atomicWriteJsonSync(file, mutate(readAgentCliUpdateState()));
  });
}
