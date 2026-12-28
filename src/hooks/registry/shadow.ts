/**
 * Shadow-mode comparison observation — #3698 / #3707.
 *
 * Runs the registry dispatcher observably beside the current hook pipeline
 * and produces shadow-vs-legacy comparison records without changing any
 * decision (plan §8 step 5). Records stay in a bounded in-process ring buffer
 * for tests and doctor summaries. With OMC_HOOK_SHADOW on, each record is also
 * appended to state/hook-shadow.jsonl under the OMC state root.
 *
 * Privacy-preserving (plan §9): records contain only hook ids, events,
 * durations, decision-shape digests, error classes, and verdicts — never
 * prompts, secrets, repository contents, or user text.
 *
 * Rollback: `OMC_HOOK_SHADOW` defaults to off; removing the shadow
 * registration (the wrapper in bridge.ts) fully restores prior behavior.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { createHookDispatcher } from './dispatcher.js';
import { buildHookRegistry } from './registry.js';
import type {
  HookEvent,
  ShadowDecisionInput,
  HookRegistryEntry,
  HooksJson,
  ShadowComparisonRecord,
  ShadowVerdict,
} from './types.js';

/** Bounded in-process ring buffer: keep the most recent records only. */
export const SHADOW_LOG_MAX_RECORDS = 500;
/** Hard cap on time spent observing; the legacy path is never delayed beyond this. */
const SHADOW_OBSERVATION_BUDGET_MS = 200;
/** Bounds of the shadow log file, the same as the dispatch telemetry file. */
const SHADOW_FILE_MAX_RECORDS = 500;
/** Records kept on a trim; the file is trimmed again only after it exceeds SHADOW_FILE_MAX_RECORDS. */
const SHADOW_FILE_KEEP_RECORDS = 400;
const SHADOW_FILE_MAX_BYTES = 256 * 1024;

/**
 * Bridge hook types whose installed entrypoint is not named `<hookType>.mjs`.
 * `arg` picks one event out of a script registered for several (subagent-tracker).
 */
const ENTRYPOINT_BY_HOOK_TYPE: ReadonlyMap<string, { entrypoint: string; arg?: string }> = new Map([
  ['pre-tool-use', { entrypoint: 'pre-tool-enforcer.mjs' }],
  ['permission-request', { entrypoint: 'permission-handler.mjs' }],
  ['post-tool-use', { entrypoint: 'post-tool-verifier.mjs' }],
  ['subagent-start', { entrypoint: 'subagent-tracker.mjs', arg: 'start' }],
  ['subagent-stop', { entrypoint: 'subagent-tracker.mjs', arg: 'stop' }],
]);

let cachedRegistry: readonly HookRegistryEntry[] | null = null;
const shadowBuffer: ShadowComparisonRecord[] = [];

/** Feature flag: shadow comparison is opt-in and defaults off. */
export function isHookShadowEnabled(): boolean {
  const env = process.env.OMC_HOOK_SHADOW;
  if (env === undefined) return false;
  const v = env.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'observe';
}

/**
 * Normalized decision-shape digest: hashes only the decision structure
 * (continue flag, message presence, decision kind), never content.
 */
export function decisionDigest(output: ShadowDecisionInput | undefined): string {
  const shape = {
    continue: output?.continue === false ? false : output?.continue === true ? true : undefined,
    hasMessage: typeof output?.message === 'string' && output.message.length > 0,
    decisionKind:
      output?.decision === undefined ? undefined : typeof output.decision,
  };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

/**
 * Nearest `hooks/hooks.json` at or above `moduleDir`. The depth to the plugin
 * root differs per bundle (src/ and dist/ sit three levels below it, bridge/
 * one level), so the search goes up instead of counting levels.
 */
export function findPluginHooksJson(moduleDir: string): string | null {
  let dir = path.resolve(moduleDir);
  for (;;) {
    const candidate = path.join(dir, 'hooks', 'hooks.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadHooksJson(): HooksJson | null {
  try {
    const file = findPluginHooksJson(path.dirname(fileURLToPath(import.meta.url)));
    if (file === null) return null;
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw) as { hooks?: HooksJson };
    return parsed.hooks ?? null;
  } catch {
    return null;
  }
}

/** Registry derived once per process from the installed hooks.json. */
export function getShadowRegistry(): readonly HookRegistryEntry[] {
  if (cachedRegistry) return cachedRegistry;
  const hooksJson = loadHooksJson();
  cachedRegistry = hooksJson ? buildHookRegistry(hooksJson) : [];
  return cachedRegistry;
}

/** Reset cached registry (tests only). */
export function resetShadowRegistryCache(): void {
  cachedRegistry = null;
}

/** Registry entries whose entrypoint maps to the given bridge hook type. */
function entriesForHookType(
  registry: readonly HookRegistryEntry[],
  hookType: string,
): HookRegistryEntry[] {
  const mapped = ENTRYPOINT_BY_HOOK_TYPE.get(hookType);
  if (mapped) {
    return registry.filter(
      (e) =>
        e.entrypoint === mapped.entrypoint &&
        (mapped.arg === undefined || e.args.includes(mapped.arg)),
    );
  }
  return registry.filter(
    (e) => e.entrypoint === `${hookType}.mjs` || e.args.includes(hookType),
  );
}

/**
 * Dispatch input that selects the given entry: the dispatcher reads only the
 * field its event uses, so the matcher token is carried in each field.
 */
function shadowInputFor(entry: HookRegistryEntry): Record<string, string> {
  if (entry.matcher === '*') return {};
  const token = entry.matcher.split('|')[0];
  return { source: token, matcher: token, tool_name: token };
}

/**
 * Compare one legacy bridge execution against the registry dispatch for the
 * same event. Pure: performs no I/O and never throws.
 */
export function compareShadowExecution(
  hookType: string,
  registry: readonly HookRegistryEntry[],
  legacyOutput: ShadowDecisionInput | undefined,
  legacyDurationMs: number,
  shadowDurationMs: number,
): ShadowComparisonRecord {
  const entries = entriesForHookType(registry, hookType);
  const base = {
    schemaVersion: 1 as const,
    hookType,
    registryEntryIds: entries.map((e) => e.id),
    legacyDurationMs,
    shadowDurationMs,
    legacyDecisionDigest: decisionDigest(legacyOutput),
    recordedAt: new Date().toISOString(),
  };

  if (entries.length === 0) {
    return { ...base, event: null, verdict: 'unmapped' };
  }
  const event: HookEvent = entries[0].event;

  // Selection/ordering equivalence: the observed bridge hook type must map to
  // exactly one registry entry and its event must be dispatchable in declared
  // order (order is structurally guaranteed by selectApplicableEntries).
  if (entries.length !== 1 || entries[0].order < 0) {
    return { ...base, event, verdict: 'divergent' };
  }

  // Decision equivalence is deferred for side-effecting handlers: shadow mode
  // does not re-execute them, so only the decision shape is compared against
  // the dispatcher's aggregate (which is always 'continue' with no handlers).
  return { ...base, event, verdict: 'deferred' };
}

/** Append one record to the bounded in-process ring buffer. */
export function appendShadowRecord(record: ShadowComparisonRecord): void {
  shadowBuffer.push(record);
  if (shadowBuffer.length > SHADOW_LOG_MAX_RECORDS) {
    shadowBuffer.splice(0, shadowBuffer.length - SHADOW_LOG_MAX_RECORDS);
  }
}

/** Path of the shadow observation log under the OMC state root of the project (the working directory when omitted). */
export function shadowLogPath(directory?: string): string {
  return path.join(getOmcRoot(resolveToWorktreeRoot(directory)), 'state', 'hook-shadow.jsonl');
}

/** Once the file exceeds a bound, keep the newest lines within both bounds (at most SHADOW_FILE_KEEP_RECORDS). */
function boundShadowFile(file: string): void {
  const raw = fs.readFileSync(file, 'utf-8');
  const lines = raw.split('\n').filter((line) => line.trim().length > 0);
  if (Buffer.byteLength(raw) <= SHADOW_FILE_MAX_BYTES && lines.length <= SHADOW_FILE_MAX_RECORDS) return;
  let start = lines.length;
  let bytes = 0;
  while (start > 0 && lines.length - start < SHADOW_FILE_KEEP_RECORDS) {
    const next = Buffer.byteLength(lines[start - 1]) + 1;
    if (bytes + next > SHADOW_FILE_MAX_BYTES) break;
    bytes += next;
    start -= 1;
  }
  // Atomic replace keeps the prior log intact if the write fails; the temp file is private, so the
  // existing mode is re-applied before the rename.
  const mode = fs.statSync(file).mode & 0o7777;
  atomicWriteFileSync(file, lines.slice(start).map((line) => `${line}\n`).join(''), {
    beforeRename: ({ fd }) => fs.fchmodSync(fd, mode),
  });
}

/** Append one record to the shadow log. A failed write is ignored: observation never changes the hook result. */
function persistShadowRecord(record: ShadowComparisonRecord, directory?: string): void {
  try {
    const file = shadowLogPath(directory);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
    boundShadowFile(file);
  } catch {
    // Advisory only: the legacy decision has already been made.
  }
}

/** Read the in-process shadow observation buffer. */
export function readShadowLog(): ShadowComparisonRecord[] {
  return [...shadowBuffer];
}

/** Aggregate counts for omc-doctor/trace style summaries. */
export function summarizeShadowLog(): Record<ShadowVerdict, number> {
  const summary: Record<ShadowVerdict, number> = {
    equivalent: 0,
    divergent: 0,
    deferred: 0,
    unmapped: 0,
  };
  for (const record of shadowBuffer) {
    summary[record.verdict] += 1;
  }
  return summary;
}

/** Clear the in-process shadow observation buffer. */
export function clearShadowLog(): void {
  shadowBuffer.length = 0;
}

/**
 * Record one shadow observation for a completed legacy bridge execution.
 * Never throws, never changes the legacy decision, and never exceeds
 * SHADOW_OBSERVATION_BUDGET_MS of added latency. `directory` selects the
 * project whose state root receives the log.
 */
export async function runShadowObservation(
  hookType: string,
  legacyOutput: ShadowDecisionInput | undefined,
  legacyDurationMs: number,
  directory?: string,
): Promise<ShadowComparisonRecord | null> {
  if (!isHookShadowEnabled()) return null;
  const started = performance.now();
  try {
    const registry = getShadowRegistry();
    const entries = entriesForHookType(registry, hookType);
    const event: HookEvent | null = entries.length > 0 ? entries[0].event : null;

    // Run the dispatcher in shadow mode for the same event: this exercises
    // selection/ordering/timeout/fail-mode logic with dry-run handlers only.
    let shadowDurationMs = 0;
    let verdict: ShadowVerdict | null = null;
    if (event !== null) {
      const dispatcher = createHookDispatcher(registry, {});
      const dispatchResult = await Promise.race([
        dispatcher.dispatch(event, shadowInputFor(entries[0])),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), SHADOW_OBSERVATION_BUDGET_MS),
        ),
      ]);
      shadowDurationMs = performance.now() - started;
      if (dispatchResult === null) {
        verdict = 'divergent';
      } else if (entries.length === 1) {
        // No dry-run handlers are registered by default, so decision
        // equivalence remains deferred; selection equivalence holds when the
        // dispatcher selected the same single entry.
        const selected = dispatchResult.records.map((r) => r.hookId);
        verdict = selected.includes(entries[0].id) ? 'deferred' : 'divergent';
      }
    }

    const record: ShadowComparisonRecord = {
      ...compareShadowExecution(
        hookType,
        registry,
        legacyOutput,
        legacyDurationMs,
        shadowDurationMs,
      ),
      ...(verdict !== null ? { verdict } : {}),
    };
    appendShadowRecord(record);
    persistShadowRecord(record, directory);
    return record;
  } catch (error) {
    // Shadow observation is advisory and always fails open. The error is recorded like any other observation.
    const record: ShadowComparisonRecord = {
      schemaVersion: 1,
      hookType,
      event: null,
      registryEntryIds: [],
      verdict: 'unmapped',
      legacyDurationMs,
      shadowDurationMs: performance.now() - started,
      legacyDecisionDigest: decisionDigest(legacyOutput),
      errorClass: error instanceof Error ? error.name : 'UnknownError',
      recordedAt: new Date().toISOString(),
    };
    appendShadowRecord(record);
    persistShadowRecord(record, directory);
    return record;
  }
}
