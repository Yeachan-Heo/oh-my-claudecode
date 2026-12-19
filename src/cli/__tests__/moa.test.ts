import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moaCommand } from '../commands/moa.js';

describe('omc moa list', () => {
  let dir: string;
  let written: string[];
  let savedProfiles: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-moa-'));
    mkdirSync(join(dir, 'state'), { recursive: true });
    const file = join(dir, 'providers.jsonc');
    const profile = {
      baseUrl: 'https://llm.example.test/anthropic',
      apiKey: { file: join(dir, 'key') },
      models: { opus: { id: 'opus-model' }, sonnet: { id: 'sonnet-model' } },
      stateDir: join(dir, 'state'),
      moa: { default_preset: 'duo', presets: { duo: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' } } } },
    };
    writeFileSync(file, JSON.stringify({ defaultProfile: 'acme', profiles: { acme: profile } }));
    savedProfiles = process.env.OMC_PROVIDER_PROFILES_FILE;
    process.env.OMC_PROVIDER_PROFILES_FILE = file;
    written = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedProfiles === undefined) delete process.env.OMC_PROVIDER_PROFILES_FILE;
    else process.env.OMC_PROVIDER_PROFILES_FILE = savedProfiles;
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('lists the presets with their references, aggregator and default, and says OMC_MOA is off', () => {
    moaCommand(['list']);
    const text = written.join('');
    expect(text).toContain('OMC_MOA: disabled');
    expect(text).toContain('claude-moa-duo (default)  references: ref-a  aggregator: agg  fanout: user_turn');
    expect(text).toContain('warning: Each request to a moa preset is billed by the aggregator provider');
  });

  it('--json prints the same listing as JSON', () => {
    moaCommand(['list', '--json']);
    const listing = JSON.parse(written.join(''));
    expect(listing.enabled).toBe(false);
    expect(listing.presets).toEqual([
      { name: 'duo', enabled: true, default: true, references: ['ref-a'], aggregator: 'agg', fanout: 'user_turn' },
    ]);
  });

  it('an unknown subcommand prints the help and sets exit code 2', () => {
    moaCommand(['delete']);
    expect(written.join('')).toContain('omc moa list');
    expect(process.exitCode).toBe(2);
  });
});
