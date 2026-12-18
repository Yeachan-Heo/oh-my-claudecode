/**
 * InstructionsLoaded journal.
 *
 * Claude Code reports each rule or instruction file it loads natively with an
 * InstructionsLoaded event. scripts/instructions-loaded-journal.mjs appends one
 * JSON line per event to a per-session journal kept here. The rules and
 * directory-context injectors read the journal and skip those files, so the
 * same content is not put into the context twice (OMC_RULES_NATIVE_DEDUPE).
 */

import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'fs';
import { join } from 'path';
import { getRulesInjectorStoragePath } from './constants.js';

export interface InstructionsLoadedEntry {
  realpath: string;
  load_reason: string;
  ts: number;
}

function journalPath(sessionId: string): string {
  return join(getRulesInjectorStoragePath(), `${sessionId}.instructions-loaded.jsonl`);
}

/** Skipping files that Claude Code loaded natively is on unless OMC_RULES_NATIVE_DEDUPE=0. */
export function isNativeDedupeEnabled(): boolean {
  return process.env.OMC_RULES_NATIVE_DEDUPE !== '0';
}

/** Append one load event for `filePath`. The path is stored by its realpath, as the injectors compare realpaths. */
export function recordInstructionsLoaded(
  sessionId: string,
  filePath: string,
  loadReason: string,
  ts: number = Date.now(),
): void {
  let realpath = filePath;
  try {
    realpath = realpathSync(filePath);
  } catch {
    // The file is gone or unreadable: keep the path as given.
  }
  const entry: InstructionsLoadedEntry = { realpath, load_reason: loadReason, ts };
  mkdirSync(getRulesInjectorStoragePath(), { recursive: true });
  appendFileSync(journalPath(sessionId), `${JSON.stringify(entry)}\n`);
}

/** Realpaths of the files that Claude Code reported as loaded in this session. A missing journal is empty. */
export function loadInstructionsLoadedRealPaths(sessionId: string): Set<string> {
  const realPaths = new Set<string>();
  let content: string;
  try {
    content = readFileSync(journalPath(sessionId), 'utf-8');
  } catch {
    return realPaths;
  }
  for (const line of content.split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Partial<InstructionsLoadedEntry>;
      if (typeof entry.realpath === 'string') realPaths.add(entry.realpath);
    } catch {
      // A line that is not complete JSON is skipped; the file it names is then injected as before.
    }
  }
  return realPaths;
}

/** Remove the session journal, e.g. at a compaction: the files it lists are no longer in the context. */
export function clearInstructionsLoaded(sessionId: string): void {
  rmSync(journalPath(sessionId), { force: true });
}
