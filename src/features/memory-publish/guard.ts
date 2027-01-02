/**
 * What may leave this computer through memory publishing. Every outward path (the queue, the drain and `omc memory publish obsidian`)
 * asks here; in doubt nothing is sent.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { offRecordMarkedSync, offRecordMarkerPath } from '../../../scripts/lib/off-record-gate.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { loadPublicBoundaryRules, scanLines } from '../../../scripts/lib/public-boundary.mjs';
import { maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { secretMaskLiterals } from '../../../scripts/lib/secret-mask.mjs';
import { loadEntries, secretsDir } from '../../../scripts/lib/secret-store.mjs';
import { memoryEgress } from '../../lib/external-policy.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { PublishEntry, PublishSinkName } from './queue.js';

/** Whether this session, or a session an item names as its source, is off-record (`OMC_OFF_RECORD=1` and its marker). */
export function publishOffRecord(sources: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): boolean {
  return [env.CLAUDE_CODE_SESSION_ID, ...sources].some(id => offRecordMarkedSync(id, env));
}

/**
 * The security policy that keeps data on this machine (`disableExternalLLM`) leaves only the local Obsidian vault. The policy is the
 * memory egress of the directory `cwd` the item was written from, in the project `project` (see memoryEgress).
 */
export function allowedSinks(project: string, sinks: PublishSinkName[], cwd: string): PublishSinkName[] {
  return memoryEgress(cwd, project).disabled() ? sinks.filter(sink => sink === 'obsidian') : sinks;
}

type OutwardText = Pick<PublishEntry, 'title' | 'body' | 'tags' | 'sources'>;

/**
 * Why an item may not leave now. `transient` concerns the publisher's state (this session is off-record, a store, a rules file or a
 * source's marker cannot be read): the item may go once that is fixed. `permanent` concerns the item itself (a source is off-record, a
 * secret in the title, a public boundary finding): it does not go. The reason names the condition and never holds the text of a secret.
 */
export interface OutwardRefusal {
  readonly kind: 'transient' | 'permanent';
  readonly reason: string;
}

/** The item as it may leave, or the refusal that holds it. */
export type OutwardCheck<T> = { readonly entry: T } | { readonly refusal: OutwardRefusal };

/** Whether a session's marker is on disk. offRecordMarkedSync also counts a marker that cannot be read as present; here it is not, so the item waits for the next attempt. */
function markerOnDisk(sessionId: string, env: NodeJS.ProcessEnv): boolean {
  const path = offRecordMarkerPath(sessionId, env);
  if (path === undefined) return false;
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The item as it may leave: stored secrets, private blocks and secret shapes masked, or the refusal with its kind. Checked in this order:
 * an off-record session (transient), a source that is off-record (permanent, or transient when its marker cannot be read), a secret store
 * that cannot be read (transient), a secret in the title (permanent), and, with `OMC_PUBLIC_BOUNDARY=1`, rules that cannot be read
 * (transient) or a public boundary finding (permanent).
 */
export function checkOutwardEntry<T extends OutwardText>(project: string, entry: T, env: NodeJS.ProcessEnv = process.env): OutwardCheck<T> {
  if (offRecordMarkedSync(env.CLAUDE_CODE_SESSION_ID, env)) return { refusal: { kind: 'transient', reason: 'this session is off-record' } };
  const sourcesOff = entry.sources.filter(id => offRecordMarkedSync(id, env));
  // A marker on disk is final. One that cannot be read may be readable at the next attempt, so the item waits for it.
  if (sourcesOff.some(id => markerOnDisk(id, env))) return { refusal: { kind: 'permanent', reason: 'a source of the item is off-record' } };
  if (sourcesOff.length > 0) return { refusal: { kind: 'transient', reason: 'the off-record marker of a source cannot be read' } };
  // The stored values are read from the store whatever the tool switches say: a value the store keeps is masked on this path even
  // when OMC_ENABLE_TOOLS is unset. A store that cannot be read holds the item, as the session does for its own output.
  let literals: string[];
  try {
    literals = secretMaskLiterals(loadEntries(secretsDir(env)));
  } catch {
    return { refusal: { kind: 'transient', reason: 'the secret store cannot be read' } };
  }
  const mask = (text: string): string => maskSecrets(stripPrivate(maskStoredSecretsIn(String(text ?? ''), literals)));
  if (mask(entry.title) !== entry.title) return { refusal: { kind: 'permanent', reason: 'the title holds a secret' } };
  const masked: T = { ...entry, body: mask(entry.body), tags: entry.tags.map(mask), sources: entry.sources.map(mask) };
  if (env.OMC_PUBLIC_BOUNDARY === '1') {
    let findings: number;
    try {
      const rules = loadPublicBoundaryRules({ configPath: join(getClaudeConfigDir(), '.omc-config.json'), cwd: project, env });
      const text = [masked.title, masked.body, ...masked.tags, ...masked.sources].join('\n');
      const lines = text.split('\n').map((line, index) => ({ number: index + 1, text: line }));
      findings = scanLines(lines, rules).length;
    } catch {
      return { refusal: { kind: 'transient', reason: 'the public boundary rules cannot be read or checked' } };
    }
    if (findings > 0) return { refusal: { kind: 'permanent', reason: 'a public boundary rule matches the item' } };
  }
  return { entry: masked };
}

/**
 * The item as it may leave, or null when it must not leave for any reason, transient or permanent. The queue, the import and
 * `omc memory publish obsidian` use this: a held item is not queued or written. See checkOutwardEntry for the reasons.
 */
export function outwardEntry<T extends OutwardText>(project: string, entry: T, env: NodeJS.ProcessEnv = process.env): T | null {
  const check = checkOutwardEntry(project, entry, env);
  return 'entry' in check ? check.entry : null;
}
