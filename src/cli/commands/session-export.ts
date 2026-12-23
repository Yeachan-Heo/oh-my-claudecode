import { closeSync, constants as fsConstants, fchmodSync, fstatSync, ftruncateSync, openSync, rmSync, writeFileSync } from 'fs';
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

function openExport(path: string, force: boolean): { fd: number; created: boolean } {
  try {
    return { fd: openSync(path, 'wx', 0o600), created: true };
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    if (!force) throw new Error(`Output file already exists: ${path} (use --force to overwrite)`);
    // No O_TRUNC: the old content stays until the mode is set.
    return { fd: openSync(path, fsConstants.O_WRONLY), created: false };
  }
}

// Writes the export with mode 0600. The file is cut only after its mode is set: when the mode cannot be set (EPERM on a file
// of another user, a file system without modes), the old content stays, the export is refused, and a file this call created
// is removed. A special file (not a regular file) keeps its mode and is written as it is.
function writeExport(path: string, text: string, force: boolean): void {
  const { fd, created } = openExport(path, force);
  let written = false;
  try {
    if (fstatSync(fd).isFile()) {
      try {
        fchmodSync(fd, 0o600);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot set mode 0600 on ${path}, so the export was not written: ${reason}`);
      }
      ftruncateSync(fd, 0);
    }
    writeFileSync(fd, text);
    written = true;
  } finally {
    closeSync(fd);
    if (!written && created) rmSync(path, { force: true });
  }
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
    // The export holds the conversation, so the file ends with mode 0600, also when it already existed. The mode is set on
    // the descriptor the text is written to, never on the path.
    const path = resolve(options.out);
    writeExport(path, text, options.force === true);
    logger.log(`Wrote ${path}`);
    return 0;
  });
}
