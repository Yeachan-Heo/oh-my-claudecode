import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelSourceNames } from '../../../mcp/channel-sources.js';
import type { GroupFile } from '../../feature-panel/types.js';
import { revisionOf, writeUserSettingsChanges, type EnvChange } from '../record.js';

const NAME = 'OMC_CHANNEL_SOURCES';

let dir: string;
let settings: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-channel-sources-'));
  settings = join(dir, 'settings.json');
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Writes settings.json with OMC_CHANNEL_SOURCES set to `value`, or absent when `value` is undefined. */
function settingsWith(value: string | undefined): void {
  writeFileSync(settings, JSON.stringify(value === undefined ? {} : { env: { [NAME]: value } }));
}

/** The raw value of OMC_CHANNEL_SOURCES in settings.json after the write. */
function written(): unknown {
  const parsed = JSON.parse(readFileSync(settings, 'utf8')) as { env?: Record<string, unknown> };
  return parsed.env?.[NAME];
}

/** One change to a channel item, with the revision of the value that the change was read from. */
function itemChange(item: string, to: 'on' | 'off' | 'reset', before: string | undefined, unsetItems: string[]): EnvChange {
  return { kind: 'item', name: NAME, item, to, unsetItems, expected: revisionOf(before) };
}

const toolGroups = (await import('../../feature-panel/entries/tool-groups.js')).default as GroupFile;
const channelEntries = toolGroups.features.filter((feature) => feature.id.startsWith('channel-'));

describe('OMC_CHANNEL_SOURCES list switches', () => {
  it('gives each channel entry a manual switch that names omc channel launch, which sets the sources', () => {
    expect(channelEntries.map((feature) => feature.id).sort()).toEqual([
      'channel-email',
      'channel-homeassistant',
      'channel-inbox',
      'channel-msgraph',
    ]);
    for (const feature of channelEntries) {
      expect(feature.switch.kind, feature.id).toBe('manual');
      expect(feature.switch.kind === 'manual' ? feature.switch.howTo : '', feature.id).toContain('omc channel launch --sources');
    }
  });

  it('keeps the inbox when another source is turned on while the variable is absent', () => {
    settingsWith(undefined);
    const results = writeUserSettingsChanges([itemChange('email', 'on', undefined, ['inbox'])]);

    expect(results[0]?.status).toBe('changed');
    expect(written()).toBe('inbox,email');
    expect(channelSourceNames(written() as string)).toEqual(['inbox', 'email']);
  });

  it('returns to the absent variable when the last added source is turned off, so the inbox runs again', () => {
    settingsWith('inbox,email');
    const results = writeUserSettingsChanges([itemChange('email', 'off', 'inbox,email', ['inbox'])]);

    expect(results[0]?.status).toBe('changed');
    expect(written()).toBeUndefined();
    expect(channelSourceNames(undefined)).toEqual(['inbox']);
  });

  it('keeps the inbox off when the last source is turned off from a variable that named only that source', () => {
    settingsWith('email');
    const results = writeUserSettingsChanges([itemChange('email', 'off', 'email', ['inbox'])]);

    expect(results[0]?.status).toBe('changed');
    expect(written()).toBe('');
    expect(channelSourceNames('')).toEqual([]);
  });
});
