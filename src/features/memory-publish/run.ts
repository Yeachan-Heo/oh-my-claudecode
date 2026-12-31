/**
 * The drain as the worker runs it: the sinks switched on in the environment, the random source id of this computer, and the entry points
 * of the detached drain process.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { drainPublishQueue, type DrainReport, type PublishResult, type PublishSink } from './drain.js';
import { claimDrain, releaseDrain } from './drainer.js';
import { gbrainSinkFromEnv } from './gbrain.js';
import { allowedSinks, publishOffRecord } from './guard.js';
import { notionSinkFromEnv } from './notion.js';
import { createObsidianSink } from './obsidian.js';
import { enabledSinks, listPublishQueue, publishEnabled } from './queue.js';

/**
 * The random id of this computer, kept in the global OMC state root: it keeps the pages of two computers apart in one vault or database.
 * It is not a secret.
 */
export function publishSourceIdPath(): string {
  return getGlobalOmcStatePath('memory-publish-source-id');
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

/** Publishing runs for the project, at least one sink is switched on, and this session is not off-record. */
function publishingOn(project: string, env: NodeJS.ProcessEnv): boolean {
  return publishEnabled(project, env) && enabledSinks(env).length > 0 && !publishOffRecord([], env);
}

/**
 * A sink under the security switch. The switch of the directory the drain runs from holds every entry. The switch of the directory an entry
 * was queued from holds that entry. A held entry stays queued and the sink goes on with the others (see drainPublishQueue). An entry
 * queued before its directory was kept counts from the project root.
 */
function switchedSink(sink: PublishSink, project: string, cwd: string): PublishSink {
  return {
    name: sink.name,
    async publish(entry, progress): Promise<PublishResult> {
      if (allowedSinks(project, [sink.name], cwd).length === 0) {
        return { kind: 'hold', reason: `security.disableExternalLLM is set for ${cwd}` };
      }
      const from = entry.cwd ?? project;
      if (allowedSinks(project, [sink.name], from).length === 0) {
        return { kind: 'hold', reason: `security.disableExternalLLM is set for ${from}` };
      }
      return sink.publish(entry, progress);
    },
  };
}

/** The built sinks, each under the security switch of `cwd` and of the directories its entries were queued from. */
function projectSinks(project: string, env: NodeJS.ProcessEnv, sourceId: string, cwd: string): PublishSink[] {
  return buildPublishSinks(env, sourceId).map(sink => switchedSink(sink, project, cwd));
}

/**
 * One pass over the queue of a project with the sinks that are switched on. `cwd` is the directory the drain is run for: the project
 * directory it names, or the process directory.
 */
export async function runMemoryPublishDrain(project: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<DrainReport> {
  if (!publishingOn(project, env)) return { published: 0, skipped: 0, stopped: {}, held: [] };
  const sourceId = loadOrCreatePublishSourceId(publishSourceIdPath());
  return drainPublishQueue(project, projectSinks(project, env, sourceId, cwd), { env });
}

/**
 * The body of the detached drain process: one drain per project at a time. Passes repeat while the queue holds files no pass has been
 * given; a sink that stops is left out of the passes that follow, and its entries stay queued. The role is released before the queue is
 * looked at again, so an entry written while the role was held is drained by this process, and an entry written after the release
 * starts a drain of its own.
 */
export async function runMemoryPublishDrainProcess(project: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<void> {
  if (!publishingOn(project, env)) return;
  const sourceId = loadOrCreatePublishSourceId(publishSourceIdPath());
  let sinks = projectSinks(project, env, sourceId, cwd);
  const given = new Set<string>();
  const unseen = (): boolean => listPublishQueue(project, env).some(name => !given.has(name));
  while (sinks.length > 0 && unseen()) {
    // A live drain holds the role. It looks at the queue again after it releases the role, so this entry is not lost.
    if (!claimDrain(project, env)) return;
    try {
      while (sinks.length > 0 && unseen()) {
        for (const name of listPublishQueue(project, env)) given.add(name);
        const report = await drainPublishQueue(project, sinks, { env });
        sinks = sinks.filter(sink => report.stopped[sink.name] === undefined);
      }
    } finally {
      releaseDrain(project, env);
    }
  }
}
