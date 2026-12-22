import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

describe('importing a script runs no command', () => {
  for (const script of [EXTRACT, CLUSTER]) {
    it(`${basename(script)} exports its functions without running its CLI`, () => {
      const url = pathToFileURL(script).href;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)}); process.stdout.write(String(process.exitCode ?? 0));`], { encoding: 'utf8' });
      expect(res.stderr).toBe('');
      expect(res.stdout).toBe('0');
    });
  }
});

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

  it('skips .claude, .worktrees and nested repositories, so their copies never win', () => {
    const project = fixture('skip-copies', {
      'tailwind.config.js': "module.exports = { colors: { primary: '#222222' } };\n",
      '.claude/worktrees/x/tailwind.config.js': "module.exports = { colors: { primary: '#111111' } };\n",
      '.worktrees/y/tailwind.config.js': "module.exports = { colors: { primary: '#333333' } };\n",
      'apps/nested/.git': 'gitdir: ../../.git/worktrees/nested\n',
      'apps/nested/tailwind.config.js': "module.exports = { colors: { primary: '#444444' } };\n",
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#222222');
    expect(tokens.color.primary.omc.file).toBe('tailwind.config.js');
    expect(conflicts).not.toContain('color.primary');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips a directory it cannot list and reads the rest', () => {
    const project = fixture('locked-dir', {
      'styles.css': ':root{--color-primary:#3355ee}\n',
      'pgdata/PG_VERSION': '16\n',
    });
    const locked = join(project, 'pgdata');
    chmodSync(locked, 0o000);
    try {
      const { tokens, conflicts } = runExtract(project);
      expect(tokens.color.primary.$value).toBe('#3355ee');
      expect(conflicts).toContain('`pgdata`: cannot list directory (EACCES)');
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('lists a source over 2 MB as unreadable and reports the count', () => {
    const project = fixture('too-large', {
      'styles.css': ':root{--color-primary:#3355ee}\n',
      'tokens.json': JSON.stringify({ brand: { '500': { $value: '#112233' } } }) + ' '.repeat(2 * 1024 * 1024),
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.brand).toBeUndefined();
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(conflicts).toContain('- `tokens.json`: larger than 2 MB');
    const stdout = execFileSync(process.execPath, [EXTRACT, '--project', project, '--out', join(tmp, 'too-large-stdout')], { encoding: 'utf8' });
    expect(stdout).toContain('unreadable: 1');
  });

  it('skips a DTCG alias in tokens.json, so the literal value from CSS wins', () => {
    const project = fixture('alias', {
      'styles.css': ':root{--color-primary:#3355ee}\n',
      'tokens.json': JSON.stringify({ color: { primary: { $value: '{color.blue-500}', $type: 'color' }, 'blue-500': { $value: '#0055ff' } } }),
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(tokens.color.primary.omc).toMatchObject({ source: 'css-variable' });
    expect(conflicts).not.toContain('color.primary');
  });

  it('reads custom properties from a rule whose selector list has :root as one selector', () => {
    const project = fixture('root-list', {
      'styles.css': '@import url("base.css");\n:root, [data-theme="light"] { --color-primary: #3355ee; }\n',
    });
    const { tokens } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
  });

  it('reads custom properties from an html:root rule as from :root', () => {
    const project = fixture('html-root', { 'styles.css': 'html:root{--color-primary:#3355ee}\n' });
    const { tokens } = runExtract(project);
    expect(tokens.color.primary).toMatchObject({ $value: '#3355ee', omc: { source: 'css-variable', confidence: 0.9, file: 'styles.css' } });
  });

  it('lists a nested checkout or submodule in conflicts.md without reading it', () => {
    const project = fixture('nested-checkout', {
      'styles.css': ':root{--color-primary:#3355ee}\n',
      'apps/clone/.git/HEAD': 'ref: refs/heads/main\n',
      'apps/clone/styles.css': ':root{--color-primary:#ff0000;--color-clone:#ff0000}\n',
      'vendor/sub/.git': 'gitdir: ../../.git/modules/sub\n',
      'vendor/sub/tailwind.config.js': "module.exports = { colors: { secondary: '#00ff00' } };\n",
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(tokens.color.clone).toBeUndefined();
    expect(tokens.color.secondary).toBeUndefined();
    expect(conflicts).toContain('- `apps/clone`: nested git checkout or submodule, not read');
    expect(conflicts).toContain('- `vendor/sub`: nested git checkout or submodule, not read');
  });

  for (const [label, pattern] of [
    ['a single quote', "/'/g"],
    ['a double quote', '/"/g'],
    ['a comment opener', '/\\/*$/'],
  ]) {
    it(`reads colors after a regex literal that contains ${label}`, () => {
      const project = fixture(`regex-${label.replace(/\s+/g, '-')}`, {
        'tailwind.config.js': `const pattern = ${pattern};\nmodule.exports = { theme: { colors: { primary: '#3355ee' }, spacing: { 2: '8px' } } };\n`,
      });
      const { tokens, conflicts } = runExtract(project);
      expect(tokens.color.primary.$value).toBe('#3355ee');
      expect(tokens.space['2'].$value).toBe('8px');
      expect(conflicts).not.toContain('color.primary');
    });
  }

  it('skips a regex literal inside a colors value, so the entries after it still count', () => {
    const project = fixture('regex-in-value', {
      'tailwind.config.js': "module.exports = { theme: { colors: { label: text.replace(/'/g, ''), primary: '#3355ee' } } };\n",
    });
    const { tokens } = runExtract(project);
    expect(tokens.color.label).toBeUndefined();
    expect(tokens.color.primary.$value).toBe('#3355ee');
  });

  it('reads colors and spacing only from code, never from a comment or a string', () => {
    const project = fixture('comments-strings', {
      'tailwind.config.js': "// colors: { primary: '#000000' },\n/* spacing: { 9: '90px' } */\nconst note = \"colors: { primary: '#111111' }\";\nmodule.exports = { theme: { colors: { primary: '#3355ee' }, spacing: { 2: '8px' } } };\n",
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(tokens.space['9']).toBeUndefined();
    expect(tokens.space['2'].$value).toBe('8px');
    expect(conflicts).not.toContain('color.primary');
  });

  it('skips var() references in every source, so the literal CSS value wins', () => {
    const project = fixture('var-refs', {
      'styles.css': ':root{--color-primary:#3355ee;--color-accent:#aa0000}\n',
      'tailwind.config.js': "module.exports = { theme: { colors: { primary: 'var(--color-primary)', accent: 'hsl(var(--color-accent))' } } };\n",
      'theme.json': JSON.stringify({ colors: { primary: 'var(--color-primary)' } }),
      'tokens.json': JSON.stringify({ color: { primary: { $value: 'var(--color-primary)' }, accent: { $value: 'hsl(var(--color-accent))' } } }),
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(tokens.color.primary.omc).toMatchObject({ source: 'css-variable', file: 'styles.css' });
    expect(tokens.color.accent.$value).toBe('#aa0000');
    expect(conflicts).not.toContain('color.primary');
  });

  it('keeps a base token and its variants: the base moves to DEFAULT when variants sit under it', () => {
    const project = fixture('shape-variants', {
      'styles.css': ':root{--primary:#111111;--primary-foreground:#ffffff;--color-brand:#0066ff;--color-brand-hover:#0055dd}\n',
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.primary.DEFAULT.$value).toBe('#111111');
    expect(tokens.primary.foreground.$value).toBe('#ffffff');
    expect(tokens.color.brand.DEFAULT.$value).toBe('#0066ff');
    expect(tokens.color.brand.hover.$value).toBe('#0055dd');
    expect(conflicts).not.toContain('| shape |');
  });

  it('takes only $value leaves from tokens.json, so a bare string is never a token', () => {
    const project = fixture('bare-string', {
      'config/tokens.json': JSON.stringify({ oauth: 'secret-value-123', brand: { '500': { $value: '#112233', $type: 'color' } } }),
    });
    const { raw, tokens, conflicts } = runExtract(project);
    expect(tokens.oauth).toBeUndefined();
    expect(tokens.brand['500'].$value).toBe('#112233');
    expect(raw).not.toContain('secret-value-123');
    expect(conflicts).not.toContain('secret-value-123');
  });

  it('reads a tokens.json with a UTF-8 BOM, and records an unparsable one as unreadable without stopping', () => {
    const project = fixture('unreadable', {
      'styles.css': ':root{--color-primary:#3355ee}\n',
      'a/tokens.json': `\uFEFF${JSON.stringify({ brand: { '500': { $value: '#112233' } } })}`,
      'b/tokens.json': '{ not json',
    });
    const { tokens, conflicts } = runExtract(project);
    expect(tokens.brand['500'].$value).toBe('#112233');
    expect(tokens.color.primary.$value).toBe('#3355ee');
    expect(conflicts).toContain('b/tokens.json');
  });

  it.skipIf(process.platform === 'win32')('runs when started through a symlink and writes its output', () => {
    const link = join(tmp, 'linked-extract.mjs');
    symlinkSync(EXTRACT, link);
    const project = fixture('via-symlink', { 'styles.css': ':root{--color-primary:#3355ee}\n' });
    const out = join(tmp, 'via-symlink-out');
    execFileSync(process.execPath, [link, '--project', project, '--out', out], { encoding: 'utf8' });
    expect(JSON.parse(readFileSync(join(out, '10_design', 'tokens.json'), 'utf8')).color.primary.$value).toBe('#3355ee');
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

  it('skips translucent colours and counts them, so rgba(0, 0, 0, 0) is not black', () => {
    const result = clusterColors(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0.5)', '#ff0000']);
    expect(result.input).toBe(3);
    expect(result.skipped).toBe(2);
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0].members).toBe(1);
  });

  it('reads the space-separated rgb syntax with an opaque alpha', () => {
    const result = clusterColors(['rgb(0 0 255)', 'rgb(0 0 255 / 100%)', 'rgb(0 0 255 / 1)', 'rgb(0 0 0 / 50%)']);
    expect(result.skipped).toBe(1);
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0].members).toBe(3);
  });

  it('creates the parent directory of --out', () => {
    const dir = fixture('cluster-nested', { 'colors.json': JSON.stringify(['#ff0000']) });
    const out = join(dir, 'deep', 'clusters.json');
    execFileSync(process.execPath, [CLUSTER, '--in', join(dir, 'colors.json'), '--out', out], { encoding: 'utf8' });
    expect(JSON.parse(readFileSync(out, 'utf8')).input).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('runs through a symlink and writes the JSON file', () => {
    const dir = fixture('cluster-symlink', { 'colors.json': JSON.stringify(['#ff0000']) });
    const link = join(tmp, 'linked-cluster.mjs');
    symlinkSync(CLUSTER, link);
    const out = join(dir, 'clusters.json');
    execFileSync(process.execPath, [link, '--in', join(dir, 'colors.json'), '--out', out], { encoding: 'utf8' });
    expect(JSON.parse(readFileSync(out, 'utf8')).input).toBe(1);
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
