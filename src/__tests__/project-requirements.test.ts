import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readProjectRequirements } from '../../scripts/lib/project-requirements.mjs';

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

  it('keeps the two copies of requirement-names.mjs identical apart from the header comment', () => {
    const [shared, skill] = REQUIREMENT_NAMES_COPIES.map((path) => withoutHeaderComment(readFileSync(path, 'utf8')));

    expect(skill).toBe(shared);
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
