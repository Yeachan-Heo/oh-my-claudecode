/**
 * The binary Office files doc, xls and ppt, for document_read. LibreOffice converts each one to its OOXML form (docx,
 * xlsx or pptx) in a temporary directory, which is removed when the converted file has been read. The converter is the
 * soffice program on PATH; without it, the read fails with the name of LibreOffice.
 */
import { execFile } from 'child_process';
import { access, mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, extname, join } from 'path';
import { pathToFileURL } from 'url';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** The time a conversion may take. A cold start of LibreOffice is the slow part. */
const CONVERT_TIMEOUT_MS = 120_000;

export type LegacyKind = 'doc' | 'xls' | 'ppt';
export type LegacyTarget = 'docx' | 'xlsx' | 'pptx';

const TARGET: Record<LegacyKind, LegacyTarget> = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' };

/**
 * Converts a legacy file, then calls `read` with the converted file and its format. The temporary directory is removed
 * after `read` returns or throws.
 */
export async function withConvertedLegacy<T>(
  path: string,
  kind: LegacyKind,
  read: (convertedPath: string, target: LegacyTarget) => Promise<T>,
): Promise<T> {
  const target = TARGET[kind];
  const outdir = await mkdtemp(join(tmpdir(), 'omc-document-'));
  try {
    await convert(path, target, outdir);
    const converted = join(outdir, `${basename(path, extname(path))}.${target}`);
    await access(converted).catch(() => {
      throw new Error(`LibreOffice did not produce a ${target} file from ${basename(path)}`);
    });
    return await read(converted, target);
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
}

async function convert(path: string, target: LegacyTarget, outdir: string): Promise<void> {
  try {
    // A profile of its own: a LibreOffice already running (the user's window, another read) would otherwise take the job or exit.
    const profile = pathToFileURL(join(outdir, 'profile')).href;
    await execFileAsync('soffice', [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', target, '--outdir', outdir, path], {
      timeout: CONVERT_TIMEOUT_MS,
    });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      throw new Error(`LibreOffice is needed to read ${basename(path)}: put its soffice program on PATH`);
    }
    throw new Error(`LibreOffice could not convert ${basename(path)}: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error);
}
