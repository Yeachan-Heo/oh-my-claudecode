/**
 * The edit_file tool (OMC_ENABLE_TOOLS=edit): hashline and find edits of project files in one call.
 *
 * Every section is read, checked and applied in memory before any file is written; a call that fails in one section
 * writes nothing. The formats live in scripts/lib/edit-apply.mjs (ported from oh-my-pi, MIT).
 */

import { closeSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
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
import { forgetHashlineView, unseenLines } from '../../scripts/lib/hashline-state.mjs';
import { openRegularFile } from '../../scripts/lib/regular-file.mjs';
import { resolveSessionId } from '../lib/session-id.js';
import { EXT_TO_LANG, getSgModule } from './ast-tools.js';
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
  A source row that starts with @@: is written with one more leading backslash.

Every section is checked before any file is written. dry_run shows the result and writes nothing.`;

/** The result of one tool call, in the shape the other tools return. */
export interface EditResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** One file to write: its content before and after the call, and the file operations of its section. */
interface Plan {
  path: string;
  real: string;
  eol: string;
  before: string;
  after: string | null;
  remove: boolean;
  moveTo: string | null;
}

const text = (body: string, isError = false): EditResult => ({
  content: [{ type: 'text', text: body }],
  ...(isError ? { isError: true } : {}),
});

/** The real path and the text of a project file. Refuses a file that is not regular, not inside the project, or not UTF-8. */
function readTarget(path: string): { real: string; text: string } {
  const real = resolveToolFile(resolve(validateWorkingDirectory(), path), { insideProject: true });
  const fd = openRegularFile(real);
  let bytes: Buffer;
  try {
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    return { real, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    throw new EditError('invalid_utf8', `${path} is not UTF-8 text`);
  }
}

function eolOf(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n';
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

// The lines (1-based) that the operations name: the lines they change, and the lines on either side of an insert.
function anchorsOf(ops: Op[], count: number): Set<number> {
  const anchors = new Set<number>();
  for (const op of ops) {
    if (op.type === 'range') {
      for (let n = op.a + 1; n <= op.b; n++) anchors.add(n);
    } else {
      const gap = op.gap === 'end' ? count : op.gap;
      for (const n of [gap, gap + 1]) if (n >= 1 && n <= count) anchors.add(n);
    }
  }
  return anchors;
}

function planHashline(path: string, tag: string, body: string[]): Plan {
  const parsed = parseHashline(body);
  const target = readTarget(path);
  const current = snapshotTag(target.text);
  const { lines, trailingNewline } = splitLines(target.text);
  const plan: Plan = {
    path,
    real: target.real,
    eol: eolOf(target.text),
    before: target.text,
    after: null,
    remove: parsed.rem,
    moveTo: null,
  };
  const anchors = anchorsOf(parsed.ops, lines.length);
  if (current !== tag) throw new EditError('stale_tag', staleMessage(path, current, lines, anchors));
  const unseen = unseenLines({
    cwd: validateWorkingDirectory(),
    sessionId: resolveSessionId({ context: 'cli' }),
    filePath: target.real,
    text: target.text,
    lines: [...anchors],
  });
  if (unseen.length > 0) {
    throw new EditError('unseen_lines', `lines ${unseen.join(', ')} were not shown by the last read of ${path}; read them again`);
  }
  if (!parsed.rem) plan.after = joinLines(applyOps(lines, parsed.ops), trailingNewline);
  if (parsed.mv !== null) plan.moveTo = destinationOf(parsed.mv);
  return plan;
}

function planFind(body: string[]): Plan {
  const parsed = parseFind(body);
  const target = readTarget(parsed.path);
  const { lines, trailingNewline } = splitLines(target.text);
  const after = joinLines(applyOps(lines, compileFind(lines, parsed)), trailingNewline);
  return { path: parsed.path, real: target.real, eol: eolOf(target.text), before: target.text, after, remove: false, moveTo: null };
}

// A rename target must stay inside the project; its directory must exist.
function destinationOf(path: string): string {
  const root = realpathSync(validateWorkingDirectory());
  const target = resolve(root, path);
  const parent = realpathSync(dirname(target));
  const rel = relative(root, parent);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new EditError('path', `MV target is outside the project root: ${path}`);
  }
  return join(parent, basename(target));
}

function prepare(input: string): Plan[] {
  const plans: Plan[] = [];
  const seen = new Set<string>();
  for (const section of parseInput(input)) {
    const plan = section.format === 'find' ? planFind(section.body) : planHashline(section.path, section.tag, section.body);
    if (seen.has(plan.real)) throw new EditError('parse', `${plan.path} appears in more than one section`);
    seen.add(plan.real);
    plans.push(plan);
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
  children(): ParsedNode[];
}

function hasParseError(parser: { parse(lang: string, src: string): { root(): ParsedNode } }, lang: string, content: string): boolean {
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
    if (hasParseError(parser, lang, plan.before) || !hasParseError(parser, lang, plan.after)) continue;
    const region = regionOf(plan.before, plan.after);
    throw new EditError(
      'parse',
      `${plan.path} would not parse after the edit; nothing was written\nBEFORE (valid ${lang}):\n\`\`\`\n${region.before}\n\`\`\`\nAFTER (broken):\n\`\`\`\n${region.after}\n\`\`\``,
    );
  }
  return notes;
}

function writePlans(plans: Plan[]): void {
  for (const plan of plans) {
    if (plan.after !== null) atomicWriteFileSync(plan.real, plan.eol === '\r\n' ? plan.after.replace(/\n/g, '\r\n') : plan.after);
  }
  for (const plan of plans) {
    if (plan.remove) unlinkSync(plan.real);
    if (plan.moveTo !== null) renameSync(plan.real, plan.moveTo);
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
    const plans = prepare(args.input);
    const notes = await checkParse(plans);
    if (!args.dry_run) {
      writePlans(plans);
      const cwd = validateWorkingDirectory();
      const sessionId = resolveSessionId({ context: 'cli' });
      for (const plan of plans) {
        if (plan.after !== null || plan.remove || plan.moveTo !== null) forgetHashlineView({ cwd, sessionId, filePath: plan.real });
      }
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
