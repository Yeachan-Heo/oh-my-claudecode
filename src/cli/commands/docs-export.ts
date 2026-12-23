/**
 * `omc docs export` - converts a Markdown file to PPTX, DOCX, PDF or Markdown with a local pandoc.
 *
 * The manual, user-invoked export follows claude-octopus (MIT) `.cursor-plugin/commands/octo-docs.md`: the model writes
 * Markdown, the user confirms it, then this command renders it. pandoc runs with an argument list and no shell.
 *
 * Exit codes: 0 written; 1 usage or output error (bad format, existing output without --force, output that would overwrite
 * the input or leave the allowed directories); 2 a required tool is missing (pandoc, or a PDF engine).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { fileIdentityOf, sameFileIdentity } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';

export const DOC_FORMATS = ['pptx', 'docx', 'pdf', 'md'] as const;
export type DocFormat = (typeof DOC_FORMATS)[number];
const DocFormatSchema = z.enum(DOC_FORMATS);

export interface DocsExportOptions {
  to: string;
  out?: string;
  referenceDoc?: string;
  force?: boolean;
}

/** PDF engines in preference order: typst first, xelatex when typst is absent. */
const PDF_ENGINES = ['typst', 'xelatex'] as const;
/** The styles of these formats come from a reference document; pandoc ignores it for the others. */
const REFERENCE_FORMATS: readonly DocFormat[] = ['pptx', 'docx'];
const PANDOC_TIMEOUT_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 10 * 1000;

const PANDOC_HINT =
  'pandoc is not installed or not on PATH. Install it from https://pandoc.org/installing.html, for example: apt install pandoc, or brew install pandoc.';

function toolAvailable(name: string): boolean {
  const probe = spawnSync(name, ['--version'], { stdio: 'ignore', timeout: PROBE_TIMEOUT_MS });
  return probe.error === undefined && probe.status === 0;
}

/** True when `path` lies strictly inside `root`. Both are real paths (symbolic links resolved). */
function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The real path the output will be written to, and whether an entry already sits there. A symbolic link at the output path
 * is followed, so a link to a file outside the allowed directories is refused by the caller. A dangling link is refused here.
 */
function outputTarget(outArg: string): { path: string; exists: boolean } | 'dangling' {
  const target = join(realpathSync(dirname(outArg)), basename(outArg));
  let isLink: boolean;
  try {
    isLink = lstatSync(target).isSymbolicLink();
  } catch {
    return { path: target, exists: false };
  }
  if (!isLink) return { path: target, exists: true };
  try {
    return { path: realpathSync(target), exists: true };
  } catch {
    return 'dangling';
  }
}

function fail(message: string, code: number): number {
  console.error(message);
  return code;
}

/**
 * `omc docs export <file> --to <format>`: writes `<file>` converted to the format, next to the input unless `--out` names
 * the path. The output extension must match `--to`, so pandoc infers the same format the user asked for. The output path
 * is locked across the existence check and the pandoc run, so concurrent exports cannot both pass the check.
 */
export function docsExportCommand(input: string, options: DocsExportOptions): number {
  const parsedFormat = DocFormatSchema.safeParse(options.to);
  if (!parsedFormat.success) {
    return fail(`--to must be one of: ${DOC_FORMATS.join(', ')}`, 1);
  }
  const format: DocFormat = parsedFormat.data;

  if (!existsSync(input) || !statSync(input).isFile()) {
    return fail(`input file not found: ${input}`, 1);
  }

  if (options.referenceDoc !== undefined) {
    if (!REFERENCE_FORMATS.includes(format)) {
      return fail(`--reference-doc applies only to ${REFERENCE_FORMATS.join(' and ')}`, 1);
    }
    if (!existsSync(options.referenceDoc) || !statSync(options.referenceDoc).isFile()) {
      return fail(`reference document not found: ${options.referenceDoc}`, 1);
    }
  }

  const outArg = options.out ?? join(dirname(input), `${basename(input, extname(input))}.${format}`);
  if (extname(outArg) !== `.${format}`) {
    return fail(`the output path must end in .${format} for --to ${format}: ${outArg}`, 1);
  }
  const outDir = dirname(outArg);
  if (!existsSync(outDir)) {
    return fail(`output directory does not exist: ${outDir}`, 1);
  }

  const initialTarget = outputTarget(outArg);
  if (initialTarget === 'dangling') {
    return fail(`output is a dangling symbolic link: ${outArg}`, 1);
  }
  try {
    return withFileLockSync(
      lockPathFor(initialTarget.path),
      () => exportLocked(input, outArg, outDir, format, options),
      { timeoutMs: PANDOC_TIMEOUT_MS + 10_000 },
    );
  } catch (error) {
    return fail(`could not lock output ${outArg}: ${error instanceof Error ? error.message : String(error)}`, 1);
  }
}

function exportLocked(input: string, outArg: string, outDir: string, format: DocFormat, options: DocsExportOptions): number {
  const target = outputTarget(outArg);
  if (target === 'dangling') {
    return fail(`output is a dangling symbolic link: ${outArg}`, 1);
  }
  // The working directory and the directory named by --out (the input's directory when --out is absent) are the allowed roots.
  const roots = [realpathSync(process.cwd()), realpathSync(outDir)];
  if (!roots.some((root) => isInside(target.path, root))) {
    return fail(`output resolves outside the working directory and the output directory: ${target.path}`, 1);
  }
  if (target.path === realpathSync(input)) {
    return fail(`the output would overwrite the input file: ${input}`, 1);
  }
  // A hard link to the input has another path but the same inode; the path check alone misses it.
  if (target.exists && sameFileIdentity(fileIdentityOf(statSync(input, { bigint: true })), fileIdentityOf(statSync(target.path, { bigint: true })))) {
    return fail(`the output would overwrite the input file: ${input}`, 1);
  }
  if (target.exists && !options.force) {
    return fail(`output exists; pass --force to replace it: ${outArg}`, 1);
  }

  if (!toolAvailable('pandoc')) {
    return fail(PANDOC_HINT, 2);
  }
  const args = [input, '-o', outArg];
  if (format === 'pdf') {
    const engine = PDF_ENGINES.find(toolAvailable);
    if (engine === undefined) {
      return fail(
        `PDF output needs a PDF engine on PATH: ${PDF_ENGINES.join(' or ')}. Install typst (for example: brew install typst) or xelatex (for example: apt install texlive-xetex).`,
        2,
      );
    }
    args.push('--pdf-engine', engine);
  }
  if (options.referenceDoc !== undefined) {
    args.push('--reference-doc', options.referenceDoc);
  }

  const run = spawnSync('pandoc', args, { encoding: 'utf8', timeout: PANDOC_TIMEOUT_MS });
  if (run.error !== undefined || run.status !== 0) {
    const detail = (run.stderr ?? '').trim() || (run.error?.message ?? `exit ${run.status ?? 'signal'}`);
    return fail(`pandoc failed: ${detail}`, 1);
  }
  if (!existsSync(outArg)) {
    return fail(`pandoc finished without writing ${outArg}`, 1);
  }
  console.log(`Wrote ${outArg}`);
  return 0;
}
