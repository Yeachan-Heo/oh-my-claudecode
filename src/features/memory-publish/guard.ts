/**
 * What may leave this computer through memory publishing. Every outward path (the queue, the drain and `omc memory publish obsidian`)
 * asks here; in doubt nothing is sent.
 */
import { join } from 'node:path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { loadPublicBoundaryRules, scanLines } from '../../../scripts/lib/public-boundary.mjs';
import { maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { secretMaskLiterals } from '../../../scripts/lib/secret-mask.mjs';
import { loadEntries, secretsDir } from '../../../scripts/lib/secret-store.mjs';
import { getSecurityConfig } from '../../lib/security-config.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { PublishEntry, PublishSinkName } from './queue.js';

/** Whether this session, or a session an item names as its source, is off-record (`OMC_OFF_RECORD=1` and its marker). */
export function publishOffRecord(sources: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): boolean {
  return [env.CLAUDE_CODE_SESSION_ID, ...sources].some(id => offRecordMarkedSync(id, env));
}

/** The security policy that keeps data on this machine (`disableExternalLLM`) leaves only the local Obsidian vault. */
export function allowedSinks(project: string, sinks: PublishSinkName[]): PublishSinkName[] {
  return getSecurityConfig(project).disableExternalLLM ? sinks.filter(sink => sink === 'obsidian') : sinks;
}

type OutwardText = Pick<PublishEntry, 'title' | 'body' | 'tags' | 'sources'>;

/**
 * The item as it may leave: stored secrets, private blocks and secret shapes masked. Null when it must not leave: an off-record
 * session, a secret store that cannot be read, a secret in the title (the item's file name is made from it), or, with
 * `OMC_PUBLIC_BOUNDARY=1`, a public boundary finding or rules that cannot be read.
 */
export function outwardEntry<T extends OutwardText>(project: string, entry: T, env: NodeJS.ProcessEnv = process.env): T | null {
  if (publishOffRecord(entry.sources, env)) return null;
  // The stored values are read from the store whatever the tool switches say: a value the store keeps is masked on this path even
  // when OMC_ENABLE_TOOLS is unset. A store that cannot be read holds the item, as the session does for its own output.
  let literals: string[];
  try {
    literals = secretMaskLiterals(loadEntries(secretsDir(env)));
  } catch {
    return null;
  }
  const mask = (text: string): string => maskSecrets(stripPrivate(maskStoredSecretsIn(String(text ?? ''), literals)));
  if (mask(entry.title) !== entry.title) return null;
  const masked: T = { ...entry, body: mask(entry.body), tags: entry.tags.map(mask), sources: entry.sources.map(mask) };
  if (env.OMC_PUBLIC_BOUNDARY === '1') {
    try {
      const rules = loadPublicBoundaryRules({ configPath: join(getClaudeConfigDir(), '.omc-config.json'), cwd: project, env });
      const text = [masked.title, masked.body, ...masked.tags, ...masked.sources].join('\n');
      const lines = text.split('\n').map((line, index) => ({ number: index + 1, text: line }));
      if (scanLines(lines, rules).length > 0) return null;
    } catch {
      return null;
    }
  }
  return masked;
}
