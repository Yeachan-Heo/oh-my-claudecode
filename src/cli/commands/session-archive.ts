import {
  archiveSession,
  archiveTranscripts,
  deleteArchives,
  listArchives,
  listTranscripts,
  openArchivedSession,
  parseDurationMs,
  prunePlan,
  restoreSession,
  SessionArchiveError,
  type ArchiveMeta,
} from '../../features/session-archive/store.js';

// A transcript idle for this long belongs to a session that is no longer running.
const CLOSED_AFTER_MS = 3_600_000;
const ARCHIVE_USAGE = 'Usage: omc session archive <id...> | --older-than <duration> | --all-closed [--move]';

export interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

export interface SessionArchiveOptions {
  olderThan?: string;
  allClosed?: boolean;
  move?: boolean;
}

export interface SessionArchivedOptions {
  json?: boolean;
  query?: string;
  sort?: string;
}

export interface SessionPruneOptions {
  keepDays: number;
  maxEntries: number;
  dryRun?: boolean;
  yes?: boolean;
}

// Prints the error and returns its exit code: 2 for usage and integrity failures, 1 otherwise.
function fail(logger: LoggerLike, error: unknown): number {
  logger.error(error instanceof Error ? error.message : String(error));
  if (error instanceof SessionArchiveError && (error.code === 'invalid' || error.code === 'integrity')) return 2;
  return 1;
}

function shellPath(path: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(path)) return path;
  // cmd.exe and PowerShell do not take single quotes as quoting; a Windows path cannot contain a double quote.
  return process.platform === 'win32' ? `"${path}"` : `'${path.replace(/'/g, `'\\''`)}'`;
}

/** `omc session archive`: copies transcripts into the archive. Returns the process exit code. */
export function sessionArchiveCommand(ids: string[], options: SessionArchiveOptions, logger: LoggerLike = console): number {
  try {
    const modes = [ids.length > 0, options.olderThan !== undefined, options.allClosed === true].filter(Boolean).length;
    if (modes !== 1) throw new SessionArchiveError('invalid', ARCHIVE_USAGE);

    const move = options.move === true;
    const line = (meta: ArchiveMeta): string => `Archived ${meta.sessionId} (${meta.bytes} bytes)${move ? '; original moved' : ''}`;
    // Each session is archived and reported on its own: a failure of one does not hide the others, and with --move the
    // originals of the ones already archived are reported before the command ends.
    let code = 0;
    if (ids.length > 0) {
      for (const id of ids) {
        try {
          logger.log(line(archiveSession(id, { move })));
        } catch (error) {
          code = Math.max(code, fail(logger, error));
        }
      }
      return code;
    }
    const idleMs = options.olderThan !== undefined ? parseDurationMs(options.olderThan) : CLOSED_AFTER_MS;
    const cutoff = Date.now() - idleMs;
    const selected = listTranscripts().filter((transcript) => transcript.mtimeMs < cutoff);
    if (selected.length === 0) logger.log('No sessions matched.');
    for (const transcript of selected) {
      try {
        const [meta] = archiveTranscripts([transcript], { move });
        logger.log(line(meta));
      } catch (error) {
        code = Math.max(code, fail(logger, error));
      }
    }
    return code;
  } catch (error) {
    return fail(logger, error);
  }
}

/** `omc session archived`: lists the archive, newest first. */
export function sessionArchivedCommand(options: SessionArchivedOptions, logger: LoggerLike = console): number {
  try {
    if (options.sort !== undefined && options.sort !== 'archivedAt') {
      throw new SessionArchiveError('invalid', `unknown sort key: ${options.sort} (use archivedAt)`);
    }
    const needle = options.query?.trim().toLowerCase();
    const metas = listArchives().filter((meta) =>
      !needle || [meta.sessionId, meta.project, meta.title ?? ''].some((value) => value.toLowerCase().includes(needle)));

    if (options.json) {
      logger.log(JSON.stringify(metas, null, 2));
    } else if (metas.length === 0) {
      logger.log('No archived sessions.');
    } else {
      for (const meta of metas) logger.log(`${meta.archivedAt}  ${meta.sessionId}  ${meta.bytes} bytes  ${meta.title ?? ''}`.trimEnd());
    }
    return 0;
  } catch (error) {
    return fail(logger, error);
  }
}

/** `omc session restore <id>`: puts an archived transcript back after its SHA-256 check. */
export function sessionRestoreCommand(sessionId: string, options: { force?: boolean }, logger: LoggerLike = console): number {
  try {
    const { path } = restoreSession(sessionId, options);
    logger.log(`Restored ${sessionId} to ${path}`);
    return 0;
  } catch (error) {
    return fail(logger, error);
  }
}

/** `omc session open <id>`: unpacks an archived transcript and prints the resume command for it. */
export function sessionOpenCommand(sessionId: string, logger: LoggerLike = console): number {
  try {
    logger.log(`claude --resume ${shellPath(openArchivedSession(sessionId))}`);
    return 0;
  } catch (error) {
    return fail(logger, error);
  }
}

/** `omc session prune`: deletes archives outside the keep window; the newest `maxEntries` stay. */
export function sessionPruneCommand(options: SessionPruneOptions, logger: LoggerLike = console): number {
  try {
    if (options.dryRun !== true && options.yes !== true) {
      throw new SessionArchiveError('invalid', 'prune deletes archives: pass --yes to delete or --dry-run to preview');
    }
    const plan = prunePlan({ keepDays: options.keepDays, maxEntries: options.maxEntries });
    for (const meta of plan) {
      logger.log(`${options.dryRun === true ? 'Would delete' : 'Deleting'} ${meta.sessionId} (archived ${meta.archivedAt}, ${meta.bytes} bytes)  project ${meta.project}`);
    }
    if (plan.length === 0) logger.log('Nothing to prune.');
    if (options.dryRun !== true) deleteArchives(plan);
    return 0;
  } catch (error) {
    return fail(logger, error);
  }
}
