/**
 * LSP Utilities
 *
 * Helper functions for formatting LSP results and converting between formats.
 */

import { fileURLToPath } from 'node:url';

import type { Hover, Location, DocumentSymbol, SymbolInformation, Diagnostic, CodeAction, WorkspaceEdit, Range } from './client.js';

/**
 * Symbol kind names (LSP spec)
 */
const SYMBOL_KINDS: Record<number, string> = {
  1: 'File',
  2: 'Module',
  3: 'Namespace',
  4: 'Package',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  15: 'String',
  16: 'Number',
  17: 'Boolean',
  18: 'Array',
  19: 'Object',
  20: 'Key',
  21: 'Null',
  22: 'EnumMember',
  23: 'Struct',
  24: 'Event',
  25: 'Operator',
  26: 'TypeParameter'
};

/**
 * Diagnostic severity names
 */
const SEVERITY_NAMES: Record<number, string> = {
  1: 'Error',
  2: 'Warning',
  3: 'Information',
  4: 'Hint'
};

/**
 * Convert URI to file path
 */
export function uriToPath(uri: string): string {
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      // Unsupported or malformed file URI — preserve the raw path segment
      return uri.slice(7);
    }
  }
  return uri;
}

/**
 * Format a position for display
 */
export function formatPosition(line: number, character: number): string {
  return `${line + 1}:${character + 1}`;
}

/**
 * Format a range for display
 */
export function formatRange(range: Range): string {
  const start = formatPosition(range.start.line, range.start.character);
  const end = formatPosition(range.end.line, range.end.character);
  return start === end ? start : `${start}-${end}`;
}

function locationPath(location: Location): string | undefined {
  const uri = location.uri || (location as any).targetUri;
  return uri ? uriToPath(uri) : undefined;
}

function locationRange(location: Location): Range | undefined {
  return location.range || (location as any).targetRange || (location as any).targetSelectionRange;
}

/**
 * Format a location for display
 */
export function formatLocation(location: Location): string {
  const path = locationPath(location);
  if (!path) return 'Unknown location';
  const range = locationRange(location);
  if (!range) return path;
  return `${path}:${formatRange(range)}`;
}

/**
 * Group lines under one `## file` heading per file, files in order of first appearance
 */
function groupByFile<T>(
  items: T[],
  fileOf: (item: T) => string | undefined,
  lineOf: (item: T) => string,
): string {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const file = fileOf(item) ?? 'Unknown location';
    const lines = groups.get(file);
    if (lines) {
      lines.push(lineOf(item));
    } else {
      groups.set(file, [lineOf(item)]);
    }
  }
  return [...groups].map(([file, lines]) => [`## ${file}`, ...lines].join('\n')).join('\n\n');
}

export interface LocationFormatOptions {
  /** One `## file` heading per file with the ranges under it */
  grouped?: boolean;
}

/**
 * Format hover content
 */
export function formatHover(hover: Hover | null): string {
  if (!hover) return 'No hover information available';

  let text = '';

  if (typeof hover.contents === 'string') {
    text = hover.contents;
  } else if (Array.isArray(hover.contents)) {
    text = hover.contents.map(c => {
      if (typeof c === 'string') return c;
      return c.value;
    }).join('\n\n');
  } else if ('value' in hover.contents) {
    text = hover.contents.value;
  }

  if (hover.range) {
    text += `\n\nRange: ${formatRange(hover.range)}`;
  }

  return text || 'No hover information available';
}

/**
 * Format locations array
 */
export function formatLocations(
  locations: Location | Location[] | null,
  options: LocationFormatOptions = {},
): string {
  if (!locations) return 'No locations found';

  const locs = Array.isArray(locations) ? locations : [locations];

  if (locs.length === 0) return 'No locations found';

  if (options.grouped) {
    return groupByFile(
      locs,
      loc => locationPath(loc),
      loc => {
        const range = locationRange(loc);
        return `  ${range ? formatRange(range) : 'Unknown range'}`;
      },
    );
  }

  return locs.map(loc => formatLocation(loc)).join('\n');
}

/**
 * Format document symbols (hierarchical)
 */
export function formatDocumentSymbols(symbols: DocumentSymbol[] | SymbolInformation[] | null, indent = 0): string {
  if (!symbols || symbols.length === 0) return 'No symbols found';

  const lines: string[] = [];
  const prefix = '  '.repeat(indent);

  for (const symbol of symbols) {
    const kind = SYMBOL_KINDS[symbol.kind] || 'Unknown';

    if ('range' in symbol) {
      // DocumentSymbol
      const range = formatRange(symbol.range);
      lines.push(`${prefix}${kind}: ${symbol.name} [${range}]`);

      if (symbol.children && symbol.children.length > 0) {
        lines.push(formatDocumentSymbols(symbol.children, indent + 1));
      }
    } else {
      // SymbolInformation
      const loc = formatLocation(symbol.location);
      const container = symbol.containerName ? ` (in ${symbol.containerName})` : '';
      lines.push(`${prefix}${kind}: ${symbol.name}${container} [${loc}]`);
    }
  }

  return lines.join('\n');
}

/**
 * Format workspace symbols
 */
export function formatWorkspaceSymbols(
  symbols: SymbolInformation[] | null,
  options: LocationFormatOptions = {},
): string {
  if (!symbols || symbols.length === 0) return 'No symbols found';

  if (options.grouped) {
    return groupByFile(
      symbols,
      symbol => locationPath(symbol.location),
      symbol => {
        const kind = SYMBOL_KINDS[symbol.kind] || 'Unknown';
        const range = locationRange(symbol.location);
        const container = symbol.containerName ? ` (in ${symbol.containerName})` : '';
        return `  ${range ? formatRange(range) : 'Unknown range'} ${kind}: ${symbol.name}${container}`;
      },
    );
  }

  const lines = symbols.map(symbol => {
    const kind = SYMBOL_KINDS[symbol.kind] || 'Unknown';
    const loc = formatLocation(symbol.location);
    const container = symbol.containerName ? ` (in ${symbol.containerName})` : '';
    return `${kind}: ${symbol.name}${container}\n  ${loc}`;
  });

  return lines.join('\n\n');
}

/**
 * Format diagnostics
 */
export function formatDiagnostics(diagnostics: Diagnostic[], filePath?: string): string {
  if (diagnostics.length === 0) return 'No diagnostics';

  const lines = diagnostics.map(diag => {
    const severity = SEVERITY_NAMES[diag.severity || 1] || 'Unknown';
    const range = formatRange(diag.range);
    const source = diag.source ? `[${diag.source}]` : '';
    const code = diag.code ? ` (${diag.code})` : '';
    const location = filePath ? `${filePath}:${range}` : range;

    return `${severity}${code}${source}: ${diag.message}\n  at ${location}`;
  });

  return lines.join('\n\n');
}

/**
 * Format code actions
 */
export function formatCodeActions(actions: CodeAction[] | null): string {
  if (!actions || actions.length === 0) return 'No code actions available';

  const lines = actions.map((action, index) => {
    const preferred = action.isPreferred ? ' (preferred)' : '';
    const kind = action.kind ? ` [${action.kind}]` : '';
    return `${index + 1}. ${action.title}${kind}${preferred}`;
  });

  return lines.join('\n');
}

/**
 * A WorkspaceEdit.documentChanges entry: a text edit, or a resource operation
 * (create, rename, delete) that the client type does not describe.
 */
interface DocumentChange {
  kind?: string;
  uri?: string;
  oldUri?: string;
  newUri?: string;
  textDocument?: { uri: string };
  edits?: Array<{ range: Range; newText: string }>;
}

/**
 * Format workspace edit
 */
export function formatWorkspaceEdit(edit: WorkspaceEdit | null): string {
  if (!edit) return 'No edits';

  const lines: string[] = [];

  if (edit.changes) {
    for (const [uri, changes] of Object.entries(edit.changes)) {
      const path = uriToPath(uri);
      lines.push(`File: ${path}`);
      for (const change of changes) {
        const range = formatRange(change.range);
        const preview = change.newText.length > 50
          ? change.newText.slice(0, 50) + '...'
          : change.newText;
        lines.push(`  ${range}: "${preview}"`);
      }
    }
  }

  if (edit.documentChanges) {
    for (const docChange of edit.documentChanges as DocumentChange[]) {
      if (docChange.kind !== undefined) {
        const renamed = docChange.newUri !== undefined;
        if (renamed ? docChange.oldUri === undefined : docChange.uri === undefined) {
          throw new Error(`malformed ${docChange.kind} resource operation`);
        }
        const target = renamed
          ? `${uriToPath(docChange.oldUri ?? '')} -> ${uriToPath(docChange.newUri ?? '')}`
          : uriToPath(docChange.uri ?? '');
        lines.push(`${docChange.kind}: ${target}`);
        continue;
      }
      if (!docChange.textDocument || !docChange.edits) {
        throw new Error('malformed document change');
      }
      const path = uriToPath(docChange.textDocument.uri);
      lines.push(`File: ${path}`);
      for (const change of docChange.edits) {
        const range = formatRange(change.range);
        const preview = change.newText.length > 50
          ? change.newText.slice(0, 50) + '...'
          : change.newText;
        lines.push(`  ${range}: "${preview}"`);
      }
    }
  }

  return lines.length > 0 ? lines.join('\n') : 'No edits';
}

/**
 * Count edits in a workspace edit
 */
export function countEdits(edit: WorkspaceEdit | null): { files: number; edits: number } {
  if (!edit) return { files: 0, edits: 0 };

  let files = 0;
  let edits = 0;

  if (edit.changes) {
    files += Object.keys(edit.changes).length;
    edits += Object.values(edit.changes).reduce((sum, changes) => sum + changes.length, 0);
  }

  if (edit.documentChanges) {
    for (const doc of edit.documentChanges as DocumentChange[]) {
      files += 1;
      if (doc.kind !== undefined) continue;
      if (!doc.edits) throw new Error('malformed document change');
      edits += doc.edits.length;
    }
  }

  return { files, edits };
}
