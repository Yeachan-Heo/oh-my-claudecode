/**
 * The drain as the worker runs it: the sinks switched on in the environment, the random source id of this computer, and the entry points
 * of the detached drain process.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { drainPublishQueue, type DrainReport, type PublishSink } from './drain.js';
import { claimDrain, releaseDrain } from './drainer.js';
import { gbrainSinkFromEnv } from './gbrain.js';
import { notionSinkFromEnv } from './notion.js';
import { createObsidianSink } from './obsidian.js';
import { enabledSinks } from './queue.js';

/** The random id of this computer: it keeps the pages of two computers apart in one vault or database. It is not a secret. */
export function publishSourceIdPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? homedir(), '.omc', 'memory-publish-source-id');
}

export function loadOrCreatePublishSourceId(path: string): string {
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (!existing) throw new Error(`publish source id file is empty: ${path}`);
    return existing;
  }
  mkdirSync(dirname(path), { recursive: true });
  const created = randomUUID();
  try {
    writeFileSync(path, `${created}\n`, { flag: 'wx', mode: 0o600 });
    return created;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Another process created it first: use that id.
    return readFileSync(path, 'utf8').trim();
  }
}

/** The sinks whose switch is on, built from the environment. */
export function buildPublishSinks(env: NodeJS.ProcessEnv, sourceId: string): PublishSink[] {
  const sinks: PublishSink[] = [];
  if (enabledSinks(env).includes('obsidian')) {
    sinks.push(createObsidianSink({ vault: (env.OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT ?? '').trim(), source: sourceId }));
  }
  if (enabledSinks(env).includes('gbrain')) sinks.push(gbrainSinkFromEnv(env, sourceId));
  if (enabledSinks(env).includes('notion')) sinks.push(notionSinkFromEnv(env, sourceId));
  return sinks;
}

/** One pass over the queue of a project with the sinks that are switched on. */
export async function runMemoryPublishDrain(project: string, env: NodeJS.ProcessEnv = process.env): Promise<DrainReport> {
  if (enabledSinks(env).length === 0) return { published: 0, skipped: 0, stopped: {} };
  const sourceId = loadOrCreatePublishSourceId(publishSourceIdPath(env));
  return drainPublishQueue(project, buildPublishSinks(env, sourceId));
}

/** The body of the detached drain process: one drain per project at a time. */
export async function runMemoryPublishDrainProcess(project: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!claimDrain(project)) return;
  try {
    await runMemoryPublishDrain(project, env);
  } finally {
    releaseDrain(project);
  }
}
