import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { ciede2000, clusterColors } from '../../scripts/cluster-colors.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTRACT = join(ROOT, 'scripts', 'extract-tokens.mjs');
const CLUSTER = join(ROOT, 'scripts', 'cluster-colors.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'design-extract-test-'));

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function fixture(name, files) {
  const dir = join(tmp, name);
  for (const [rel, text] of Object.entries(files)) {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return dir;
}

function runExtract(project) {
  const out = join(tmp, `${basename(project)}-out`);
  execFileSync(process.execPath, [EXTRACT, '--project', project, '--out', out], { encoding: 'utf8' });
  return {
    raw: readFileSync(join(out, '10_design', 'tokens.json'), 'utf8'),
    tokens: JSON.parse(readFileSync(join(out, '10_design', 'tokens.json'), 'utf8')),
    conflicts: readFileSync(join(out, '90_evidence', 'conflicts.md'), 'utf8'),
  };
}

describe('extract-tokens script', () => {
  it('takes the higher-confidence code token over the CSS variable and records the conflict', () => {
    const project = fixture('acceptance', {
      'styles.css': ':root{--color-primary:#3366ff;--space-2:8px}\n',
      'tailwind.config.js': "module.exports = { theme: { colors: { primary: '#3355ee' } } };\n",
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(tokens.color.primary.omc).toMatchObject({ source: 'tailwind', confidence: 0.95, file: 'tailwind.config.js' });
    expect(tokens.space['2'].$value).toBe('8px');
    expect(tokens.space['2'].$type).toBe('dimension');
    expect(tokens.space['2'].omc).toMatchObject({ source: 'css-variable', confidence: 0.9, file: 'styles.css' });
    expect(conflicts).toContain('color.primary');
  });

  it('records no conflict when two sources agree on a value', () => {
    const project = fixture('agree', {
      'styles.css': ':root{--color-primary:#3355ee}\n',
      'tailwind.config.js': "module.exports = { colors: { primary: '#3355ee' } };\n",
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(conflicts).not.toContain('color.primary');
  });

  it('reads a W3C tokens.json at the code confidence', () => {
    const project = fixture('tokens-json', {
      'tokens.json': JSON.stringify({ brand: { '500': { $value: '#112233', $type: 'color' } } }),
    });
    const { tokens } = runExtract(project);
    expect(tokens.brand['500']).toMatchObject({
      $value: '#112233',
      $type: 'color',
      omc: { source: 'tokens-json', confidence: 0.95, file: 'tokens.json' },
    });
  });

  it('reads literal values only and skips references it cannot resolve', () => {
    const project = fixture('literal-only', {
      'styles.css': ':root{--color-alias: var(--color-primary);--space-1:4px}\n',
      'tailwind.config.js': "const brand = pick();\nmodule.exports = { theme: { colors: { primary: brand, accent: 'rgb(1, 2, 3)', dynamic: `#${brand}` } } };\n",
    });
    const { tokens } = runExtract(project);
    expect(tokens.color.accent.$value).toBe('rgb(1, 2, 3)');
    expect(tokens.color.accent.$type).toBe('color');
    expect(tokens.color.primary).toBeUndefined();
    expect(tokens.color.dynamic).toBeUndefined();
    expect(tokens.color.alias).toBeUndefined();
    expect(tokens.space['1'].$value).toBe('4px');
  });

  it('keeps the leaf when a name is both a value and a group, and records the dropped path', () => {
    const project = fixture('shape', {
      'styles.css': ':root{--color-primary:#3355ee;--color-primary-dark:#112233}\n',
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(tokens.color.primary.dark).toBeUndefined();
    expect(conflicts).toContain('color.primary.dark');
  });

  it('gives identical output for identical input', () => {
    const project = fixture('stable', {
      'styles.css': ':root{--color-a:#000000;--color-b:#ffffff;--space-1:1px}\n',
      'tailwind.config.js': "module.exports = { colors: { c: '#123456' } };\n",
    });
    expect(runExtract(project).raw).toBe(runExtract(project).raw);
  });
});

describe('cluster-colors script', () => {
  it('matches the CIEDE2000 reference pair from Sharma et al. (2005)', () => {
    expect(ciede2000([50, 2.6772, -79.7751], [50, 0, -82.7485])).toBeCloseTo(2.0425, 4);
  });

  it('is zero for identical colours', () => {
    expect(ciede2000([50, 1, 2], [50, 1, 2])).toBeCloseTo(0, 10);
  });

  it('merges near-duplicates (delta E below 2) into one cluster', () => {
    const result = clusterColors(['#ff0000', '#ff0101', '#0000ff']);
    expect(result.clusters).toHaveLength(2);
    expect(result.clusters.map((c) => c.members).sort()).toEqual([1, 2]);
  });

  it('caps the number of clusters at k', () => {
    const colours = [];
    for (let i = 0; i < 20; i += 1) {
      const hex = (v) => v.toString(16).padStart(2, '0');
      colours.push(`#${hex(i * 12)}${hex(255 - i * 12)}${hex((i * 37) % 256)}`);
    }
    const result = clusterColors(colours, { k: 8 });
    expect(result.clusters.length).toBeGreaterThan(1);
    expect(result.clusters.length).toBeLessThanOrEqual(8);
    expect(result.clusters.reduce((sum, c) => sum + c.members, 0)).toBe(20);
    expect(result.clusters.every((c) => c.confidence === 0.6)).toBe(true);
  });

  it('skips values it cannot read and counts them', () => {
    const result = clusterColors(['#fff', 'hsl(0 0% 0%)', 'rgb(0, 0, 0)']);
    expect(result.input).toBe(3);
    expect(result.skipped).toBe(1);
    expect(result.clusters).toHaveLength(2);
  });

  it('is deterministic for the same input', () => {
    const input = ['#102030', '#405060', '#708090', '#a0b0c0', '#c0d0e0', '#ff8800', '#00aa55', '#333333', '#eeeeee', '#884499'];
    expect(clusterColors(input, { k: 3 })).toEqual(clusterColors(input, { k: 3 }));
  });

  it('runs from the command line and writes the JSON file', () => {
    const dir = fixture('cluster-cli', { 'colors.json': JSON.stringify([{ value: '#ff0000' }, '#0000ff']) });
    const out = join(dir, 'clusters.json');
    execFileSync(process.execPath, [CLUSTER, '--in', join(dir, 'colors.json'), '--out', out], { encoding: 'utf8' });
    const written = JSON.parse(readFileSync(out, 'utf8'));
    expect(written.clusters).toHaveLength(2);
    expect(written.input).toBe(2);
  });
});
