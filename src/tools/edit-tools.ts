/**
 * The edit_file tool (OMC_ENABLE_TOOLS=edit): hashline and find edits of project files in one call.
 *
 * Every section is read, checked and applied in memory before any file is written; a call that fails validation writes
 * nothing. An I/O error while the files are written can leave the sections written before it. The formats live in scripts/lib/edit-apply.mjs (ported from oh-my-pi, MIT).
 */

import { closeSync, fstatSync, linkSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { z } from 'zod';
import { atomicReplaceUserFileSync, type UserFileSnapshot } from '../lib/atomic-write.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import {
  applyOps,
  compileFind,
  EditError,
  joinLines,
  parseFind,
  parseHashline,
  parseInput,
  snapshotTag,
  splitLines,
  type Op,
} from '../../scripts/lib/edit-apply.mjs';
import { unseenLines } from '../../scripts/lib/hashline-state.mjs';
import { openRegularFile } from '../../scripts/lib/regular-file.mjs';
import { EXT_TO_LANG, getSgModule, toLangEnum } from './ast-tools.js';
import { capToolText, resolveToolFile } from './tool-output.js';

const EDIT_FILE_DESCRIPTION = `Edit project files in one call. A section starts with [PATH#TAG] (hashline) or @@:open PATH (find). TAG is the 4-character tag of the latest read of that file.

Hashline operations (line numbers are the lines of that read; every number refers to the original file):
  PUT N.=M:  replace lines N..M with the + rows that follow
  PUT <N:    insert before line N (<1 is the head)
  PUT >N:    insert after line N (>$ is the tail)
  CUT N.=M   delete lines N..M
  REM        delete the file (alone in its section)
  MV DEST    rename the file after the edits
  + rows carry the new text verbatim; a lone + is a blank line.

Find operations (no line numbers, no tag):
  @@:open PATH
  @@:find, old lines, @@:rep, new lines       one match only
  @@:find, old lines, @@:repn, new lines      every match; a bare identifier matches whole words
  @@:find, old lines, @@:before|@@:after, raw lines
  A … row on the old side captures the lines it skips; put … on the new side to reuse them.
  A source row that starts with @@: or [ is written with one more leading backslash.

Every section is checked before any file is written. dry_run shows the result and writes nothing.`;

/** The result of one tool call, in the shape the other tools return. */
export interface EditResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const UTF8_BOM = '\uFEFF';

/** One file to write: its content before and after the call, and the file operations of its section. */
interface Plan {
  path: string;
  real: string;
  /** The text without a leading BOM; `bom` says whether the file had one, and writePlans puts it back. */
  before: string;
  after: string | null;
  bom: boolean;
  snapshot: UserFileSnapshot;
  remove: boolean;
  moveTo: string | null;
}

const text = (body: string, isError = false): EditResult => ({
  content: [{ type: 'text', text: body }],
  ...(isError ? { isError: true } : {}),
});

/**
 * The real path, the text, the BOM flag and the identity of a project file. Refuses a file that is not regular, not inside the
 * project, not UTF-8, or that has other hard links (the write would split them). The text has no BOM: the tag and the lines are
 * taken over it, as the Read hook takes them, and writePlans writes the BOM back.
 */
function readTarget(path: string): { real: string; text: string; bom: boolean; snapshot: UserFileSnapshot } {
  const real = resolveToolFile(resolve(validateWorkingDirectory(), path), { insideProject: true });
  const fd = openRegularFile(real);
  let bytes: Buffer;
  let snapshot: UserFileSnapshot;
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (stats.nlink > 1n) {
      throw new EditError('path', `${path} has ${stats.nlink} hard links; refusing to edit it because the write would split them`);
    }
    snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  let decoded: string;
  try {
    // ignoreBOM keeps a leading BOM in the output, so it can be told apart and written back.
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EditError('invalid_utf8', `${path} is not UTF-8 text`);
  }
  const bom = decoded.startsWith(UTF8_BOM);
  return { real, text: bom ? decoded.slice(1) : decoded, bom, snapshot };
}

// The lines around the anchors of the edit, for the model to retry with the current tag and no extra read.
function staleMessage(path: string, current: string, lines: string[], anchors: Set<number>): string {
  const shown = new Set<number>();
  for (const anchor of anchors) {
    for (let n = Math.max(1, anchor - 3); n <= Math.min(lines.length, anchor + 3); n++) shown.add(n);
  }
  const rows = [...shown].sort((x, y) => x - y).map((n) => `${n}:${lines[n - 1]}`);
  return `${path} changed since it was read. Current tag: [${path}#${current}]\n${rows.join('\n')}`;
}

// The lines (1-based) that the operations name: the lines they change, and the lines on either side of an insert. Bounds are
// checked before any range is expanded, so a malformed huge range cannot allocate before applyOps rejects it.
function anchorsOf(ops: Op[], count: number): Set<number> {
  const anchors = new Set<number>();
  for (const op of ops) {
    if (op.type === 'range') {
      if (!Number.isInteger(op.a) || !Number.isInteger(op.b) || op.a < 0 || op.a >= op.b || op.b > count) {
        throw new EditError('out_of_range', `lines ${op.a + 1}..${op.b} are not in the file (${count} lines)`);
      }
      for (let n = op.a + 1; n <= op.b; n++) anchors.add(n);
    } else if (op.type === 'insert') {
      const gap = op.gap === 'end' ? count : op.gap;
      if (!Number.isInteger(gap) || gap < 0 || gap > count) {
        throw new EditError('out_of_range', `insert at ${op.gap} is not in the file`);
      }
      for (const n of [gap, gap + 1]) if (n >= 1 && n <= count) anchors.add(n);
    } else {
      if (!Number.isInteger(op.line) || op.line < 1 || op.line > count) {
        throw new EditError('out_of_range', `line ${op.line} is not in the file (${count} lines)`);
      }
      anchors.add(op.line);
    }
  }
  return anchors;
}

const HEADING = /^(#{1,6})\s/;

// A markdown block: the heading on the line, down to the next heading of the same or a higher level.
function markdownBlock(lines: string[], line: number): { a: number; b: number } {
  const level = HEADING.exec(lines[line - 1])?.[1].length ?? 0;
  if (level === 0) throw new EditError('ambiguous_boundary', `line ${line} is not a markdown heading`);
  let end = lines.length;
  for (let i = line; i < lines.length; i++) {
    const next = HEADING.exec(lines[i])?.[1].length ?? 0;
    if (next > 0 && next <= level) {
      end = i;
      break;
    }
  }
  return { a: line - 1, b: end };
}

// The block of a code line: the outermost node that starts on the line and runs over more than one line. The root node is left
// out, since it starts on the first line of any file.
async function blockRange(path: string, text: string, line: number): Promise<{ a: number; b: number }> {
  const lines = splitLines(text).lines;
  const first = lines[line - 1];
  if (first === undefined) throw new EditError('out_of_range', `line ${line} is not in ${path}`);
  const trimmed = first.trim();
  if (trimmed === '') throw new EditError('ambiguous_boundary', `line ${line} is blank`);
  if (/^[)\]}]|^end\b/.test(trimmed)) throw new EditError('ambiguous_boundary', `line ${line} closes a block`);
  const ext = extname(path).toLowerCase();
  if (ext === '.md') return markdownBlock(lines, line);
  const lang = EXT_TO_LANG[ext];
  const parser = await getSgModule();
  const native = parser && lang ? langOrNull(parser, lang) : null;
  if (!parser || !native) throw new EditError('parse', `${path}: block operations need a parser for this file type`);
  const root = parser.parse(native, text).root();
  const starting: Array<{ start: number; end: number }> = [];
  const visit = (node: ParsedNode): void => {
    const range = node.range();
    if (range.start.line === line - 1 && range.end.line > range.start.line) {
      starting.push({ start: range.start.line, end: range.end.line });
    }
    for (const child of node.children()) visit(child);
  };
  for (const child of root.children()) visit(child);
  if (starting.length === 0) throw new EditError('ambiguous_boundary', `no block starts on line ${line} of ${path}`);
  const block = starting.reduce((best, next) => (next.end - next.start > best.end - best.start ? next : best));
  return { a: block.start, b: block.end + 1 };
}

// The block operations become range operations, counted against the text before the call.
async function resolveBlocks(path: string, text: string, ops: Op[]): Promise<Op[]> {
  const resolved: Op[] = [];
  for (const op of ops) {
    if (op.type !== 'block') {
      resolved.push(op);
      continue;
    }
    const range = await blockRange(path, text, op.line);
    resolved.push({ type: 'range', a: range.a, b: range.b, body: op.cut ? [] : op.body });
  }
  return resolved;
}

async function planHashline(path: string, tag: string, body: string[]): Promise<Plan> {
  const parsed = parseHashline(body);
  const target = readTarget(path);
  const current = snapshotTag(target.text);
  const layout = splitLines(target.text);
  const { lines } = layout;
  const plan: Plan = {
    path,
    real: target.real,
    before: target.text,
    after: null,
    bom: target.bom,
    snapshot: target.snapshot,
    remove: parsed.rem,
    moveTo: null,
  };
  const anchors = anchorsOf(parsed.ops, lines.length);
  if (current !== tag) throw new EditError('stale_tag', staleMessage(path, current, lines, anchors));
  const unseen = unseenLines({ text: target.text, lines: [...anchors] });
  if (unseen.length > 0) {
    throw new EditError('unseen_lines', `lines ${unseen.join(', ')} of ${path} are longer than 2000 characters, which a read cuts; edit them by another means`);
  }
  // A pure rename (MV alone) changes no content: the file keeps its text and only moves.
  if (!parsed.rem && (parsed.ops.length > 0 || parsed.mv === null)) {
    plan.after = joinLines(applyOps(lines, await resolveBlocks(path, target.text, parsed.ops)), layout);
  }
  if (parsed.mv !== null) plan.moveTo = destinationOf(parsed.mv);
  return plan;
}

function planFind(body: string[]): Plan {
  const parsed = parseFind(body);
  const target = readTarget(parsed.path);
  const layout = splitLines(target.text);
  const { lines } = layout;
  const after = joinLines(applyOps(lines, compileFind(lines, parsed)), layout);
  return {
    path: parsed.path,
    real: target.real,
    before: target.text,
    after,
    bom: target.bom,
    snapshot: target.snapshot,
    remove: false,
    moveTo: null,
  };
}

// Whether a path exists as an entry (a symlink or a directory counts; a dangling symlink too).
function occupied(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// A rename target must stay inside the project, its directory must exist, and nothing may already occupy it.
function destinationOf(path: string): string {
  const root = realpathSync(validateWorkingDirectory());
  const target = resolve(root, path);
  const parent = realpathSync(dirname(target));
  const rel = relative(root, parent);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new EditError('path', `MV target is outside the project root: ${path}`);
  }
  const dest = join(parent, basename(target));
  if (occupied(dest)) throw new EditError('path', `MV target already exists: ${path}`);
  return dest;
}

async function prepare(input: string): Promise<Plan[]> {
  const plans: Plan[] = [];
  const seen = new Set<string>();
  const destinations = new Set<string>();
  for (const section of parseInput(input)) {
    const plan = section.format === 'find' ? planFind(section.body) : await planHashline(section.path, section.tag, section.body);
    if (seen.has(plan.real)) throw new EditError('parse', `${plan.path} appears in more than one section`);
    seen.add(plan.real);
    plans.push(plan);
  }
  for (const plan of plans) {
    if (plan.moveTo === null) continue;
    if (destinations.has(plan.moveTo) || seen.has(plan.moveTo)) {
      throw new EditError('path', `MV target ${plan.moveTo} is also named by another section`);
    }
    destinations.add(plan.moveTo);
  }
  return plans;
}

// The common head and tail lines of two texts: the changed lines are between them.
function changeBounds(a: string[], b: string[]): { head: number; tail: number } {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { head, tail };
}

// The lines that changed, as a short diff.
function diffPreview(before: string, after: string): { firstChangedLine: number; diff: string } {
  const a = splitLines(before).lines;
  const b = splitLines(after).lines;
  const { head, tail } = changeBounds(a, b);
  const removed = a.slice(head, a.length - tail).map((line) => `-${line}`);
  const added = b.slice(head, b.length - tail).map((line) => `+${line}`);
  return { firstChangedLine: head + 1, diff: capToolText([...removed, ...added].join('\n'), 1200) };
}

// The changed region with three lines of context, before and after the call (auto-repair.md layout).
function regionOf(before: string, after: string): { before: string; after: string } {
  const a = splitLines(before).lines;
  const b = splitLines(after).lines;
  const { head, tail } = changeBounds(a, b);
  const from = Math.max(0, head - 3);
  return {
    before: a.slice(from, Math.min(a.length, a.length - tail + 3)).join('\n'),
    after: b.slice(from, Math.min(b.length, b.length - tail + 3)).join('\n'),
  };
}

interface ParsedNode {
  kind(): string;
  range(): { start: { line: number }; end: { line: number } };
  children(): ParsedNode[];
}

type AstModule = typeof import('@ast-grep/napi');
type AstLang = import('@ast-grep/napi').Lang;

// The ast-grep language of a language name, or null when the loaded runtime does not provide it.
function langOrNull(parser: AstModule, language: string): AstLang | null {
  try {
    return toLangEnum(parser, language);
  } catch {
    return null;
  }
}

function hasParseError(parser: AstModule, lang: AstLang, content: string): boolean {
  const visit = (node: ParsedNode): boolean => node.kind() === 'ERROR' || node.children().some(visit);
  return visit(parser.parse(lang, content).root());
}

// The edit must not turn a file that parsed into one that does not. A file that did not parse before is not judged.
async function checkParse(plans: Plan[]): Promise<string[]> {
  const notes: string[] = [];
  for (const plan of plans) {
    if (plan.after === null) continue;
    const lang = EXT_TO_LANG[extname(plan.real).toLowerCase()];
    if (!lang) continue;
    const parser = await getSgModule();
    if (!parser) {
      notes.push(`parse check skipped for ${plan.path}`);
      continue;
    }
    const native = langOrNull(parser, lang);
    if (native === null) continue;
    if (hasParseError(parser, native, plan.before) || !hasParseError(parser, native, plan.after)) continue;
    const region = regionOf(plan.before, plan.after);
    throw new EditError(
      'parse',
      `${plan.path} would not parse after the edit; nothing was written\nBEFORE (valid ${lang}):\n\`\`\`\n${region.before}\n\`\`\`\nAFTER (broken):\n\`\`\`\n${region.after}\n\`\`\``,
    );
  }
  return notes;
}

// Refuse to remove or move a file whose inode or mtime no longer matches the snapshot taken when it was read.
function assertSnapshotUnchanged(path: string, expected: UserFileSnapshot): void {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isFile()) throw new EditError('path', `target is not a regular file: ${path}`);
  if (stats.nlink > 1n) {
    throw new EditError('path', `${path} has ${stats.nlink} hard links; refusing to change it because the write would split them`);
  }
  if (stats.dev !== expected.dev || stats.ino !== expected.ino) throw new EditError('path', `target was replaced: ${path}`);
  if (stats.mtimeMs !== expected.mtimeMs) throw new EditError('path', `target was modified after it was read: ${path}`);
}

// Move a file without replacing an existing destination: link fails with EEXIST if another call created it after the check.
function moveWithoutClobber(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new EditError('path', `MV target already exists: ${to}`);
    }
    throw error;
  }
  unlinkSync(from);
}

// Writes each changed file in place of its old one, keeping its mode, owner and BOM. The snapshot taken at the read refuses a file
// that changed since.
function writePlans(plans: Plan[]): void {
  for (const plan of plans) {
    if (plan.after === null) continue;
    atomicReplaceUserFileSync(plan.real, (plan.bom ? UTF8_BOM : '') + plan.after, plan.snapshot);
  }
  for (const plan of plans) {
    if (plan.remove) {
      assertSnapshotUnchanged(plan.real, plan.snapshot);
      unlinkSync(plan.real);
    }
    if (plan.moveTo !== null) {
      if (plan.after === null) assertSnapshotUnchanged(plan.real, plan.snapshot);
      moveWithoutClobber(plan.real, plan.moveTo);
    }
  }
}

function report(plans: Plan[], dryRun: boolean, notes: string[]): string {
  const lines: string[] = [...notes];
  for (const plan of plans) {
    if (plan.remove) {
      lines.push(`deleted ${plan.path}`);
      continue;
    }
    const changed = plan.after !== null && plan.after !== plan.before;
    if (!changed && plan.moveTo === null) {
      lines.push(`${plan.path}: no change`);
      continue;
    }
    if (plan.moveTo !== null) lines.push(`moved ${plan.path} to ${plan.moveTo}`);
    const content = plan.after ?? plan.before;
    lines.push(`[${plan.path}#${snapshotTag(content)}]`);
    if (changed && plan.after !== null) {
      const { firstChangedLine, diff } = diffPreview(plan.before, plan.after);
      lines.push(`firstChangedLine: ${firstChangedLine}`);
      lines.push(diff);
    }
  }
  return dryRun ? `dry run, nothing written\n${lines.join('\n')}` : lines.join('\n');
}

async function editFile(args: { input: string; dry_run?: boolean }): Promise<EditResult> {
  try {
    const plans = await prepare(args.input);
    const notes = await checkParse(plans);
    if (!args.dry_run) {
      writePlans(plans);
    }
    return text(report(plans, args.dry_run === true, notes));
  } catch (error) {
    if (error instanceof EditError) return text(`${error.code}: ${error.message}`, true);
    return text(`path: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

export interface EditToolDef {
  name: string;
  description: string;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  schema: { input: z.ZodString; dry_run: z.ZodOptional<z.ZodBoolean> };
  handler: (args: { input: string; dry_run?: boolean }) => Promise<EditResult>;
}

export const editTools: EditToolDef[] = [
  {
    name: 'edit_file',
    description: EDIT_FILE_DESCRIPTION,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    schema: {
      input: z.string().describe('One or more sections: [PATH#TAG] hashline operations, or @@:open PATH find blocks.'),
      dry_run: z.boolean().optional().describe('Show the result without writing any file.'),
    },
    handler: editFile,
  },
];
