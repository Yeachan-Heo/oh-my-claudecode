/**
 * @license
 * Ported from integrations/test-failure-explorer/src/report-query.ts of qwen-code (Copyright 2026 Qwen Team,
 * Apache-2.0). The view-spec part is left out. A result is one line of description and one JSON line, at most
 * MAX_RESULT_BYTES bytes; a detail fragment is shortened until the whole result fits.
 */
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import {
  ExplorerError,
  MAX_DETAIL_CHARS,
  MAX_RESULT_BYTES,
  testStatusSchema,
  type ReportItem,
  type ReportSnapshot,
} from './contracts.js';

const offsetSchema = z.number().int().safe().nonnegative();
const LIST_PAGE_MAX = 50;
const IMPORT_FAILURES = 10;

export const querySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('summary') }).strict(),
  z
    .object({
      kind: z.literal('list'),
      collection: z.enum(['failures', 'assertions', 'file-errors']),
      text: z.string().max(512).optional(),
      status: testStatusSchema.optional(),
      offset: offsetSchema.default(0),
      // A limit above the page maximum is clamped to it.
      limit: z
        .number()
        .int()
        .min(1)
        .transform((value) => Math.min(value, LIST_PAGE_MAX))
        .default(25),
    })
    .strict(),
  z
    .object({
      kind: z.literal('detail'),
      itemId: z.string().regex(/^f\d+:(?:a\d+|error)$/),
      field: z.enum(['path', 'title', 'diagnostics']).default('diagnostics'),
      offset: offsetSchema.default(0),
    })
    .strict(),
]);

// eslint-disable-next-line no-control-regex -- Report text must not control the terminal.
const controls = new RegExp('[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f]', 'g');

/** Report text without terminal escape sequences or control characters. */
function terminalText(value: string): string {
  return stripVTControlCharacters(value).replace(controls, '');
}

/** A string end that does not split a UTF-16 surrogate pair. */
function safeEnd(value: string, end: number): number {
  if (
    end > 0 &&
    end < value.length &&
    value.charCodeAt(end - 1) >= 0xd800 &&
    value.charCodeAt(end - 1) <= 0xdbff &&
    value.charCodeAt(end) >= 0xdc00 &&
    value.charCodeAt(end) <= 0xdfff
  ) {
    return end - 1;
  }
  return end;
}

function preview(value: string, maximum = 320) {
  const clean = terminalText(value);
  const end = safeEnd(clean, Math.min(clean.length, maximum));
  return { text: clean.slice(0, end), truncated: end < clean.length };
}

function fits(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') <= MAX_RESULT_BYTES;
}

function render(description: string, payload: Record<string, unknown>): string {
  return `${description}\n${JSON.stringify(payload)}`;
}

function itemHeader(item: ReportItem) {
  return {
    itemId: item.itemId,
    kind: item.kind,
    status: item.status,
    path: preview(item.path),
    title: preview(item.fullName),
    duration: item.duration,
    location: item.location,
    diagnosticsAvailable: item.diagnostics.length > 0,
  };
}

function summary(snapshot: ReportSnapshot) {
  return {
    adapter: snapshot.adapter,
    source: {
      relativePath: preview(snapshot.source.relativePath),
      sha256: snapshot.source.sha256,
      bytes: snapshot.source.bytes,
    },
    importedAt: snapshot.importedAt,
    provenance: snapshot.provenance,
    reported: snapshot.reported,
    computed: snapshot.computed,
    consistencyWarnings: snapshot.consistencyWarnings.slice(0, 8).map((warning) => preview(warning)),
    consistencyWarningCount: snapshot.consistencyWarnings.length,
    limits: {
      resultBytes: MAX_RESULT_BYTES,
      pageItems: LIST_PAGE_MAX,
      detailChars: MAX_DETAIL_CHARS,
    },
  };
}

function allItems(snapshot: ReportSnapshot): ReportItem[] {
  return snapshot.files.flatMap((file) => file.items);
}

/** The longest prefix of `items` whose result fits; the result is refused when not even one item fits. */
function fitPage<T>(items: T[], build: (page: T[]) => string): { text: string; count: number } {
  const page: T[] = [];
  for (const item of items) {
    page.push(item);
    if (!fits(build(page))) {
      page.pop();
      break;
    }
  }
  return { text: build(page), count: page.length };
}

function refuseIfTooLarge(text: string, message: string): string {
  if (!fits(text)) throw new ExplorerError('REPORT_TOO_LARGE', message);
  return text;
}

/** The result of test_report_import: the summary and the first failures of the report. */
export function importResult(snapshot: ReportSnapshot): string {
  const { computed, reported } = snapshot;
  const description =
    `Imported ${snapshot.reportId}: ${computed.fileEntries} file entries, ${computed.assertions} assertions, ` +
    `${computed.failures} failure entries. Report success: ${reported.success}. Process exit and run completeness ` +
    `are unknown. ${snapshot.consistencyWarnings.length} consistency warnings. Query this reportId for more.`;
  const failures = allItems(snapshot).filter((item) => item.status === 'failed').slice(0, IMPORT_FAILURES);
  const { text } = fitPage(failures, (page) =>
    render(description, {
      kind: 'import',
      reportId: snapshot.reportId,
      summary: summary(snapshot),
      firstFailures: page.map(itemHeader),
    }),
  );
  return refuseIfTooLarge(text, 'Report summary exceeds the tool result budget.');
}

function summaryText(snapshot: ReportSnapshot): string {
  const { computed, reported } = snapshot;
  const description =
    `${snapshot.reportId}: ${computed.fileEntries} file entries, ${computed.assertions} assertions, ` +
    `${computed.failures} failure entries. Report success: ${reported.success}; process exit is unknown. ` +
    `${snapshot.consistencyWarnings.length} consistency warnings.`;
  return refuseIfTooLarge(
    render(description, { kind: 'summary', reportId: snapshot.reportId, summary: summary(snapshot) }),
    'Report summary exceeds the tool result budget.',
  );
}

type ListQuery = Extract<z.infer<typeof querySchema>, { kind: 'list' }>;

function listText(snapshot: ReportSnapshot, input: ListQuery): string {
  if (
    input.status &&
    ((input.collection === 'failures' && input.status !== 'failed') ||
      (input.collection === 'file-errors' && input.status !== 'failed' && input.status !== 'passed'))
  ) {
    throw new ExplorerError('INVALID_QUERY', 'The status filter is incompatible with this collection.');
  }
  const needle = input.text === undefined ? undefined : terminalText(input.text);
  const matched = allItems(snapshot).filter((item) => {
    if (input.collection === 'assertions' && item.kind !== 'assertion') return false;
    if (input.collection === 'file-errors' && item.kind !== 'file-error') return false;
    if (input.collection === 'failures' && item.status !== 'failed') return false;
    if (input.status && item.status !== input.status) return false;
    return (
      needle === undefined ||
      [item.path, item.fullName, item.title, item.diagnostics].some((field) => terminalText(field).includes(needle))
    );
  });
  const candidates = matched.slice(input.offset, input.offset + input.limit);
  const build = (page: ReportItem[]) =>
    render(
      `${input.collection}: ${matched.length} matching entries; returned ${page.length} at offset ${input.offset}.`,
      {
        kind: 'list',
        reportId: snapshot.reportId,
        collection: input.collection,
        searchScope: 'whole-report/path/title/diagnostics; terminal-safe, case-sensitive literal text',
        matchedCount: matched.length,
        returnedCount: page.length,
        offset: input.offset,
        nextOffset: input.offset + page.length < matched.length ? input.offset + page.length : null,
        items: page.map(itemHeader),
      },
    );
  const { text, count } = fitPage(candidates, build);
  if (candidates.length > 0 && count === 0) {
    throw new ExplorerError('REPORT_TOO_LARGE', 'A list entry cannot fit the result budget.');
  }
  return refuseIfTooLarge(text, 'A list entry cannot fit the result budget.');
}

type DetailQuery = Extract<z.infer<typeof querySchema>, { kind: 'detail' }>;

function detailText(snapshot: ReportSnapshot, input: DetailQuery): string {
  const item = allItems(snapshot).find((candidate) => candidate.itemId === input.itemId);
  if (!item) throw new ExplorerError('INVALID_QUERY', 'The itemId does not exist in this report.');
  const field = terminalText(input.field === 'title' ? item.fullName : item[input.field]);
  if (input.offset > field.length || safeEnd(field, input.offset) !== input.offset) {
    throw new ExplorerError('INVALID_QUERY', 'Detail offset is outside the field or splits a Unicode surrogate pair.');
  }
  const build = (end: number) =>
    render(
      `Detail ${item.itemId}, ${input.field}; characters ${input.offset}-${end} of ${field.length}.`,
      {
        kind: 'detail',
        reportId: snapshot.reportId,
        item: itemHeader(item),
        field: input.field,
        textRepresentation: 'terminal-safe',
        text: field.slice(input.offset, end),
        offset: input.offset,
        nextOffset: end < field.length ? end : null,
        totalLength: field.length,
      },
    );
  let end = safeEnd(field, Math.min(field.length, input.offset + MAX_DETAIL_CHARS));
  // Shorten by the bytes over the budget: the JSON of a fragment is at least one byte per character.
  while (!fits(build(end)) && end > input.offset) {
    const over = Buffer.byteLength(build(end), 'utf8') - MAX_RESULT_BYTES;
    end = safeEnd(field, Math.max(input.offset, end - over));
  }
  if (end === input.offset && end < field.length) {
    throw new ExplorerError('REPORT_TOO_LARGE', 'A detail fragment cannot fit the result budget.');
  }
  return refuseIfTooLarge(build(end), 'A detail fragment cannot fit the result budget.');
}

/** The result of test_report_query for one query of a stored snapshot. */
export function queryReport(snapshot: ReportSnapshot, query: unknown): string {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) {
    throw new ExplorerError('INVALID_QUERY', 'Use summary, a bounded list query, or a valid item detail query.');
  }
  const input = parsed.data;
  if (input.kind === 'summary') return summaryText(snapshot);
  if (input.kind === 'list') return listText(snapshot, input);
  return detailText(snapshot, input);
}
