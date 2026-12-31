import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { memorySwitch, type MemorySwitchName, type RecallMode } from '../../scripts/lib/memory-switch.cjs';
import { offRecordSwitchOn } from '../../scripts/lib/off-record-gate.mjs';
import { historyEnabled } from '../hooks/wiki/history.js';

type Env = Record<string, string>;
type Row = [MemorySwitchName, string, Env, boolean | RecallMode];

// Each boolean switch: its variable, and whether OMC_MEMORY=1 turns it on (capture is not under OMC_MEMORY).
const BOOLEAN_SWITCHES: Array<[MemorySwitchName, string, boolean]> = [
  ['index', 'OMC_MEMORY_INDEX', true],
  ['recallSearch', 'OMC_RECALL_SEARCH', true],
  ['history', 'OMC_WIKI_HISTORY', true],
  ['offRecord', 'OMC_OFF_RECORD', true],
  ['capture', 'OMC_MEMORY_CAPTURE', false],
];

function booleanRows(name: MemorySwitchName, variable: string, underUmbrella: boolean): Row[] {
  return [
    [name, 'no variables', {}, false],
    [name, 'OMC_MEMORY=1 alone', { OMC_MEMORY: '1' }, underUmbrella],
    [name, 'OMC_MEMORY=0 alone', { OMC_MEMORY: '0' }, false],
    [name, 'explicit off beside OMC_MEMORY=1', { OMC_MEMORY: '1', [variable]: '0' }, false],
    [name, 'explicit on alone', { [variable]: '1' }, true],
    [name, 'explicit on beside OMC_MEMORY=1', { OMC_MEMORY: '1', [variable]: '1' }, true],
    [name, 'explicit on beside OMC_MEMORY=0', { OMC_MEMORY: '0', [variable]: '1' }, true],
    [name, 'empty value is unset', { OMC_MEMORY: '1', [variable]: '' }, underUmbrella],
    [name, 'blank value is unset', { OMC_MEMORY: '1', [variable]: '   ' }, underUmbrella],
    [name, 'a value other than 1 is an explicit off', { OMC_MEMORY: '1', [variable]: 'true' }, false],
  ];
}

const BOOLEAN_ROWS: Row[] = BOOLEAN_SWITCHES.flatMap(([name, variable, under]) => booleanRows(name, variable, under));

const RECALL_ROWS: Row[] = [
  ['recall', 'no variables', {}, 'off'],
  ['recall', 'OMC_MEMORY=1 alone', { OMC_MEMORY: '1' }, 'on'],
  ['recall', 'OMC_MEMORY=0 alone', { OMC_MEMORY: '0' }, 'off'],
  ['recall', 'explicit on alone', { OMC_MEMORY_RECALL: 'on' }, 'on'],
  ['recall', 'explicit shadow alone', { OMC_MEMORY_RECALL: 'shadow' }, 'shadow'],
  ['recall', 'explicit off beside OMC_MEMORY=1', { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'off' }, 'off'],
  ['recall', 'shadow beside OMC_MEMORY=1', { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'shadow' }, 'shadow'],
  ['recall', 'surrounding spaces and case are ignored', { OMC_MEMORY: '0', OMC_MEMORY_RECALL: ' ON ' }, 'on'],
  ['recall', 'an unknown value is an explicit off', { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'yes' }, 'off'],
  ['recall', 'empty value is unset', { OMC_MEMORY: '1', OMC_MEMORY_RECALL: '' }, 'on'],
];

describe('memorySwitch: boolean switches', () => {
  it.each(BOOLEAN_ROWS)('%s: %s', (name, _label, env, expected) => {
    expect(memorySwitch(name, env)).toBe(expected);
  });
});

describe('memorySwitch: recall mode', () => {
  it.each(RECALL_ROWS)('%s: %s', (name, _label, env, expected) => {
    expect(memorySwitch(name, env)).toBe(expected);
  });
});

describe('memorySwitch: the memory switch alone', () => {
  it.each<[string, Env, boolean]>([
    ['no variable', {}, false],
    ['OMC_MEMORY=1', { OMC_MEMORY: '1' }, true],
    ['surrounding spaces are ignored', { OMC_MEMORY: ' 1 ' }, true],
    ['OMC_MEMORY=0', { OMC_MEMORY: '0' }, false],
    ['a value other than 1 is off', { OMC_MEMORY: 'true' }, false],
    ['a blank value is unset', { OMC_MEMORY: '   ' }, false],
  ])('%s', (_label, env, expected) => {
    expect(memorySwitch('memory', env)).toBe(expected);
  });
});

describe('off-record switch: OMC_MEMORY and the gate', () => {
  it.each<[string, Env, boolean]>([
    ['no variables', {}, false],
    ['OMC_MEMORY=1 alone', { OMC_MEMORY: '1' }, true],
    ['OMC_MEMORY=1 beside OMC_OFF_RECORD=0', { OMC_MEMORY: '1', OMC_OFF_RECORD: '0' }, false],
    ['OMC_OFF_RECORD=1 alone', { OMC_OFF_RECORD: '1' }, true],
    ['OMC_MEMORY=0 beside OMC_OFF_RECORD=1', { OMC_MEMORY: '0', OMC_OFF_RECORD: '1' }, true],
  ])('%s', (_label, env, expected) => {
    expect(memorySwitch('offRecord', env)).toBe(expected);
    expect(offRecordSwitchOn(env)).toBe(expected);
  });
});

describe('memorySwitch: value reading kept from before the switch', () => {
  it('reads OMC_MEMORY_INDEX without trimming, as memory-index.ts did', () => {
    expect(memorySwitch('index', { OMC_MEMORY_INDEX: ' 1 ' })).toBe(false);
  });

  it('reads OMC_OFF_RECORD with surrounding spaces trimmed, as off-record-gate.mjs did', () => {
    expect(memorySwitch('offRecord', { OMC_OFF_RECORD: ' 1 ' })).toBe(true);
  });

  it('reads OMC_MEMORY_CAPTURE without trimming, as run.cjs did', () => {
    expect(memorySwitch('capture', { OMC_MEMORY_CAPTURE: ' 1' })).toBe(false);
  });
});

describe('memorySwitch: names and default environment', () => {
  const saved: Record<string, string | undefined> = {};
  const keys = ['OMC_MEMORY', 'OMC_MEMORY_INDEX'];

  beforeEach(() => {
    for (const key of keys) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('reads process.env when no environment is given', () => {
    delete process.env.OMC_MEMORY;
    process.env.OMC_MEMORY_INDEX = '1';
    expect(memorySwitch('index')).toBe(true);
    delete process.env.OMC_MEMORY_INDEX;
    process.env.OMC_MEMORY = '1';
    expect(memorySwitch('index')).toBe(true);
  });

  it('throws a TypeError for an unknown switch name', () => {
    expect(() => memorySwitch('bogus' as MemorySwitchName, {})).toThrow(TypeError);
  });
});

describe('historyEnabled', () => {
  const saved = { OMC_MEMORY: process.env.OMC_MEMORY, OMC_WIKI_HISTORY: process.env.OMC_WIKI_HISTORY };

  beforeEach(() => {
    delete process.env.OMC_MEMORY;
    delete process.env.OMC_WIKI_HISTORY;
  });

  afterEach(() => {
    for (const key of ['OMC_MEMORY', 'OMC_WIKI_HISTORY'] as const) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('is off with no variables', () => {
    expect(historyEnabled()).toBe(false);
  });

  it('is on with OMC_WIKI_HISTORY=1', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    expect(historyEnabled()).toBe(true);
  });

  it('is on with OMC_MEMORY=1 alone', () => {
    process.env.OMC_MEMORY = '1';
    expect(historyEnabled()).toBe(true);
  });

  it('is off when OMC_WIKI_HISTORY=0 beside OMC_MEMORY=1', () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_WIKI_HISTORY = '0';
    expect(historyEnabled()).toBe(false);
  });
});
