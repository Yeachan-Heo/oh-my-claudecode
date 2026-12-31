import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readProjectRequirements } from '../../scripts/lib/project-requirements.mjs';
import { missingBin } from '../../scripts/lib/requirement-names.mjs';

// The shared helper and the copy that the video-pipeline skill ships with.
const REQUIREMENT_NAMES_COPIES = [
  'scripts/lib/requirement-names.mjs',
  'skills/video-pipeline/scripts/lib/requirement-names.mjs',
];

// Removes the leading comment block, so the two copies may differ in their header only.
function withoutHeaderComment(source: string): string {
  return source.replace(/^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*\s*/, '');
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-project-requirements-'));
  // A repository root marks where the search for the project config stops.
  mkdirSync(join(root, '.git'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeProjectConfig(text: string): void {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'omc.jsonc'), text);
}

describe('readProjectRequirements', () => {
  it('reads the env and bin names of a valid requires section', () => {
    writeProjectConfig(JSON.stringify({ requires: { env: ['STRIPE_API_KEY'], bin: ['ffmpeg'] } }));

    expect(readProjectRequirements(root)).toMatchObject({
      state: 'ok',
      env: ['STRIPE_API_KEY'],
      bin: ['ffmpeg'],
    });
  });

  it('returns none when there is no config file', () => {
    expect(readProjectRequirements(root)).toEqual({ state: 'none' });
  });

  it('finds the same config file from a subdirectory of the repository', () => {
    writeProjectConfig(JSON.stringify({ requires: { env: ['STRIPE_API_KEY'], bin: ['ffmpeg'] } }));
    const nested = join(root, 'src', 'deep');
    mkdirSync(nested, { recursive: true });

    expect(readProjectRequirements(nested)).toEqual(readProjectRequirements(root));
    expect(readProjectRequirements(nested)).toMatchObject({ state: 'ok' });
  });

  it('reports a value-looking entry as invalid without echoing it', () => {
    writeProjectConfig(JSON.stringify({ requires: { env: ['sk-live-abc'] } }));

    const result = readProjectRequirements(root);

    expect(result).toMatchObject({ state: 'invalid', problems: [expect.stringContaining('requires.env entry 1')] });
    expect(JSON.stringify(result)).not.toContain('sk-live-abc');
  });

  it('reports an unparsable file without echoing its content', () => {
    writeProjectConfig('{ "note": "sekret-9d1c", "requires": { "env": ["STRIPE_API_KEY"] }');

    const result = readProjectRequirements(root);

    expect(result).toMatchObject({ state: 'unreadable' });
    expect(JSON.stringify(result)).not.toContain('sekret-9d1c');
  });

  // Stands in for a config value. A problem message must name the position and the rule, never the value.
  const MARKER = 'do-not-echo-me';

  it('accepts a requires section that names only bin', () => {
    writeProjectConfig(JSON.stringify({ requires: { bin: ['ffmpeg'] } }));

    expect(readProjectRequirements(root)).toEqual({
      state: 'ok',
      path: join(root, '.claude', 'omc.jsonc'),
      env: [],
      bin: ['ffmpeg'],
    });
  });

  it.each<[string, unknown, string[]]>([
    ['null', { requires: null, note: MARKER }, ['requires must be an object']],
    ['an array', { requires: [MARKER] }, ['requires must be an object']],
    ['text', { requires: MARKER }, ['requires must be an object']],
    ['a number', { requires: 42, note: MARKER }, ['requires must be an object']],
    ['an unknown key with a value', { requires: { env: ['STRIPE_API_KEY'], shell: MARKER } }, ['requires has an unknown key']],
    ['an unknown key that is the value', { requires: { [MARKER]: true } }, ['requires has an unknown key']],
    ['env as text', { requires: { env: MARKER } }, ['requires.env must be an array']],
    ['env as an object', { requires: { env: { name: MARKER } } }, ['requires.env must be an array']],
    ['env as null', { requires: { env: null } }, ['requires.env must be an array']],
    ['bin as text', { requires: { bin: MARKER } }, ['requires.bin must be an array']],
    ['bin as an object', { requires: { bin: { name: MARKER } } }, ['requires.bin must be an array']],
    ['bin as null', { requires: { bin: null } }, ['requires.bin must be an array']],
    ['an env entry that is null', { requires: { env: [null] } }, ['requires.env entry 1 is not a variable name']],
    ['an env entry that is an object', { requires: { env: [{ name: MARKER }] } }, ['requires.env entry 1 is not a variable name']],
    ['a bin entry that is a boolean', { requires: { bin: [true] } }, ['requires.bin entry 1 is not a program name']],
    ['an empty env entry', { requires: { env: [''] } }, ['requires.env entry 1 is not a variable name']],
    ['an empty bin entry', { requires: { bin: [''] } }, ['requires.bin entry 1 is not a program name']],
    ['an env name that is the value', { requires: { env: [MARKER] } }, ['requires.env entry 1 is not a variable name']],
    ['a bin name with a slash', { requires: { bin: [`${MARKER}/x`] } }, ['requires.bin entry 1 is not a program name']],
    ['a bad second env entry', { requires: { env: ['STRIPE_API_KEY', MARKER] } }, ['requires.env entry 2 is not a variable name']],
    ['several problems together', { requires: { shell: MARKER, env: [MARKER], bin: MARKER } }, [
      'requires has an unknown key',
      'requires.env entry 1 is not a variable name',
      'requires.bin must be an array',
    ]],
  ])('rejects requires with %s and echoes no value', (_label, config, problems) => {
    writeProjectConfig(JSON.stringify(config));

    const result = readProjectRequirements(root);

    expect(result).toEqual({ state: 'invalid', path: join(root, '.claude', 'omc.jsonc'), problems });
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it('keeps the two copies of requirement-names.mjs identical apart from the header comment', () => {
    const [shared, skill] = REQUIREMENT_NAMES_COPIES.map((path) => withoutHeaderComment(readFileSync(path, 'utf8')));

    expect(skill).toBe(shared);
  });
});

describe('missingBin', () => {
  it.skipIf(process.platform === 'win32')('finds a program in the current directory when a PATH component is empty', () => {
    const name = `omc-empty-path-bin-${process.pid}`;
    const file = join(root, name);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
    const previous = process.cwd();
    process.chdir(root);
    try {
      expect(missingBin([name], { PATH: ':/bin' }, process.platform)).toEqual([]);
      expect(missingBin([name], { PATH: '/bin:' }, process.platform)).toEqual([]);
      expect(missingBin([name], { PATH: '/bin' }, process.platform)).toEqual([name]);
    } finally {
      process.chdir(previous);
    }
  });
});

describe('docs/schemas/omc.schema.json', () => {
  it('reaches the requires section from the top-level properties and lists env and bin as string arrays', () => {
    const schema = JSON.parse(readFileSync('docs/schemas/omc.schema.json', 'utf8')) as {
      properties: Record<string, { $ref?: string }>;
      definitions: Record<string, { properties?: Record<string, { type?: string; items?: { type?: string } }> }>;
    };

    const ref = schema.properties.requires?.$ref ?? '';
    expect(ref).toBe('#/definitions/requires');

    const section = schema.definitions[ref.replace('#/definitions/', '')]?.properties ?? {};
    expect(Object.keys(section).sort()).toEqual(['bin', 'env']);
    for (const key of ['env', 'bin']) {
      expect(section[key]).toMatchObject({ type: 'array', items: { type: 'string' } });
    }
  });
});
