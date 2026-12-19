import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { moaCommand } from '../commands/moa.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const MOA_SOURCE = join(REPO_ROOT, 'src', 'cli', 'commands', 'moa.ts');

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

// The module as scripts/build-cli.mjs bundles it into bridge/cli.cjs: one CommonJS file, import.meta.url replaced by the
// file URL of that file. The bundle is written one level below the package root, where bridge/cli.cjs sits.
describe('omc moa list in a bundle', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(REPO_ROOT, '.omc-moa-bundle-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('boots and lists the presets', async () => {
    const bundle = join(dir, 'cli.cjs');
    await esbuild.build({
      stdin: {
        contents: `import { moaCommand } from ${JSON.stringify(MOA_SOURCE)};\nmoaCommand(process.argv.slice(2));\n`,
        resolveDir: REPO_ROOT,
        loader: 'ts',
        sourcefile: 'entry.ts',
      },
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      outfile: bundle,
      banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
      define: { 'import.meta.url': 'importMetaUrl' },
      logLevel: 'silent',
    });
    mkdirSync(join(dir, 'state'), { recursive: true });
    const profiles = join(dir, 'providers.jsonc');
    writeFileSync(profiles, JSON.stringify({
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: 'https://llm.example.test/anthropic',
          apiKey: { file: join(dir, 'key') },
          models: { opus: { id: 'opus-model' }, sonnet: { id: 'sonnet-model' } },
          stateDir: join(dir, 'state'),
          moa: { default_preset: 'duo', presets: { duo: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' } } } },
        },
      },
    }));

    const output = execFileSync(process.execPath, [bundle, 'list'], {
      encoding: 'utf8',
      env: { ...process.env, OMC_PROVIDER_PROFILES_FILE: profiles },
      timeout: 20_000,
    });

    expect(output).toContain('claude-moa-duo (default)');
  });
});
