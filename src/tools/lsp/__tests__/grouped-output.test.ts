import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import type { Location, Range, SymbolInformation } from '../client.js';
import { formatDiagnostics, formatLocations, formatWorkspaceSymbols } from '../utils.js';

const fileA = resolve('proj', 'src', 'a.ts');
const fileB = resolve('proj', 'src', 'b.ts');
const uriA = pathToFileURL(fileA).href;
const uriB = pathToFileURL(fileB).href;

function range(startLine: number, startCharacter: number, endLine: number, endCharacter: number): Range {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  };
}

describe('formatLocations', () => {
  const locations: Location[] = [
    { uri: uriA, range: range(0, 0, 0, 3) },
    { uri: uriB, range: range(9, 0, 9, 5) },
    { uri: uriA, range: range(4, 2, 4, 2) },
    { uri: uriA, range: range(7, 0, 7, 1) },
  ];

  it('lists one full path per location when grouping is off', () => {
    expect(formatLocations(locations, { grouped: false })).toBe(
      [`${fileA}:1:1-1:4`, `${fileB}:10:1-10:6`, `${fileA}:5:3`, `${fileA}:8:1-8:2`].join('\n'),
    );
  });

  it('lists each file once with its ranges under it when grouping is on', () => {
    expect(formatLocations(locations, { grouped: true })).toBe(
      [`## ${fileA}`, '  1:1-1:4', '  5:3', '  8:1-8:2', '', `## ${fileB}`, '  10:1-10:6'].join('\n'),
    );
  });

  it('keeps the no-result text when there are no locations', () => {
    expect(formatLocations([], { grouped: true })).toBe('No locations found');
    expect(formatLocations(null, { grouped: true })).toBe('No locations found');
  });
});

describe('formatWorkspaceSymbols', () => {
  const symbols: SymbolInformation[] = [
    { name: 'foo', kind: 12, location: { uri: uriA, range: range(0, 0, 0, 3) } },
    { name: 'Bar', kind: 5, containerName: 'ns', location: { uri: uriB, range: range(2, 0, 9, 1) } },
    { name: 'baz', kind: 12, location: { uri: uriA, range: range(5, 0, 5, 3) } },
  ] as SymbolInformation[];

  it('keeps one full path per symbol when grouping is off', () => {
    expect(formatWorkspaceSymbols(symbols, { grouped: false })).toBe(
      [
        'Function: foo\n  ' + `${fileA}:1:1-1:4`,
        'Class: Bar (in ns)\n  ' + `${fileB}:3:1-10:2`,
        'Function: baz\n  ' + `${fileA}:6:1-6:4`,
      ].join('\n\n'),
    );
  });

  it('lists each file once with its symbols under it when grouping is on', () => {
    expect(formatWorkspaceSymbols(symbols, { grouped: true })).toBe(
      [
        `## ${fileA}`,
        '  1:1-1:4 Function: foo',
        '  6:1-6:4 Function: baz',
        '',
        `## ${fileB}`,
        '  3:1-10:2 Class: Bar (in ns)',
      ].join('\n'),
    );
  });
});

describe('formatDiagnostics', () => {
  const diagnostic = {
    range: range(0, 0, 0, 3),
    severity: 1,
    source: 'ts',
    message: 'boom',
  };

  it('keeps the path on the location line for a single file when no grouping applies', () => {
    expect(formatDiagnostics([diagnostic], fileA)).toBe(`Error[ts]: boom\n  at ${fileA}:1:1-1:4`);
  });

  it('prints only the range when the file path is left out', () => {
    expect(formatDiagnostics([diagnostic])).toBe('Error[ts]: boom\n  at 1:1-1:4');
  });
});
