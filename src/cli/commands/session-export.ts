import { closeSync, fchmodSync, fstatSync, ftruncateSync, openSync, writeFileSync } from 'fs';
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
    let fd: number | undefined;
    try {
      // 'a' does not truncate: an existing file keeps its old text until the mode is set, so a failed mode change leaves it intact.
      fd = openSync(path, options.force === true ? 'a' : 'wx', 0o600);
      const regular = fstatSync(fd).isFile();
      // The export holds the conversation: the file ends with mode 0600, also when it already existed. The mode is set on the
      // descriptor the text is written to, never on the path; a special file (not a regular file) keeps its mode.
      if (regular) fchmodSync(fd, 0o600);
      // Only now the old text goes. Writes on 'a' land at the end, which is the start of an empty file.
      if (regular) ftruncateSync(fd, 0);
      writeFileSync(fd, text);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new Error(`Output file already exists: ${path} (use --force to overwrite)`);
      }
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    logger.log(`Wrote ${path}`);
    return 0;
  });
}
