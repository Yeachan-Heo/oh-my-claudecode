import { writeFileSync } from 'fs';
import { resolve } from 'path';
import { exportTurns, toMarkdown } from '../../features/session-history-search/export.js';
import {
  loadTranscript, lookupSession, recordsOf, runSessionCommand, type LoggerLike, type TranscriptScope,
} from '../../features/session-history-search/transcript.js';

export interface SessionExportOptions extends TranscriptScope {
  format?: string;
  out?: string;
  force?: boolean;
  full?: boolean;
}

// Exports one session as markdown or JSON. Subagent transcripts are not part of the export.
// Returns the exit code: 0, or 1 for an unknown format, session, scope, or an existing --out file without --force.
export async function sessionExportCommand(
  sessionId: string,
  options: SessionExportOptions,
  logger: LoggerLike = console,
): Promise<number> {
  return runSessionCommand(logger, async () => {
    const format = options.format ?? 'md';
    if (format !== 'md' && format !== 'json') throw new Error(`Unknown format: ${format} (use md or json)`);
    const lookup = lookupSession(sessionId, options);
    if (!lookup.ok) throw new Error(lookup.message);
    const loaded = await loadTranscript(lookup.ref, false);
    const turns = exportTurns(recordsOf(loaded.entries, false), options.full === true);
    const text = format === 'json'
      ? `${JSON.stringify({ sessionId, turns }, null, 2)}\n`
      : toMarkdown(sessionId, turns);
    if (options.out === undefined) {
      logger.log(text.trimEnd());
      return 0;
    }
    const path = resolve(options.out);
    try {
      // The export holds the conversation: a new file is readable by its owner only.
      writeFileSync(path, text, { flag: options.force === true ? 'w' : 'wx', mode: 0o600 });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new Error(`Output file already exists: ${path} (use --force to overwrite)`);
      }
      throw error;
    }
    logger.log(`Wrote ${path}`);
    return 0;
  });
}
