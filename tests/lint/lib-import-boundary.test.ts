/**
 * Regression coverage for the src/lib import boundary in eslint.config.js.
 *
 * src/lib is the lowest source layer: it may import itself plus constants,
 * platform, shared, types, utils and the repo-root scripts/lib. The rules are
 * depth-dependent (an import only crosses the boundary when its `../` segments
 * escape src/lib) and grandfathered violations live in eslint-suppressions.json
 * as per-file counts. These tests exercise the allowed and forbidden paths,
 * including nested files, type-only imports and package-self imports, and the
 * suppression budget from both below and above the recorded count.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ESLint, Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const ESLINT_BIN = join(REPO_ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');

// TypeScript source files are linted with typescript-eslint's projectService,
// which rejects in-memory filenames that do not exist on disk. Disable only
// that parser service for the rule checks below; config matching and rule
// options still come from the committed eslint.config.js.
const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfig: {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: false,
      },
    },
  },
});
const linter = new Linter();

async function computedConfig(filePath: string) {
  const config = await eslint.calculateConfigForFile(join(REPO_ROOT, filePath));
  if (!config) throw new Error(`No ESLint configuration matches ${filePath}`);
  return [
    {
      files: ['**/*.ts'],
      languageOptions: config.languageOptions,
      plugins: config.plugins,
      rules: config.rules,
    },
  ];
}

const configs = new Map<string, Awaited<ReturnType<typeof computedConfig>>>();

async function boundaryViolations(filePath: string, code: string) {
  let fileConfig = configs.get(filePath);
  if (!fileConfig) {
    fileConfig = await computedConfig(filePath);
    configs.set(filePath, fileConfig);
  }
  const messages = linter.verify(code, fileConfig, { filename: join(REPO_ROOT, filePath) });
  const fatal = messages.filter((message) => message.fatal);
  expect(fatal, `${filePath} did not parse: ${fatal.map((message) => message.message).join('; ')}`).toEqual([]);
  return messages.filter((message) => message.ruleId === 'no-restricted-imports');
}

describe('src/lib import boundary (eslint.config.js)', () => {
  describe('allows same-layer and lower-layer imports', () => {
    it.each([
      ['src/lib/a.ts', './sibling.js'],
      ['src/lib/a.ts', '../constants/x.js'],
      ['src/lib/a.ts', '../platform/x.js'],
      ['src/lib/a.ts', '../shared/x.js'],
      ['src/lib/a.ts', '../types/x.js'],
      ['src/lib/a.ts', '../utils/x.js'],
      ['src/lib/a.ts', '../../scripts/lib/x.mjs'],
      ['src/lib/nested/a.ts', '../sibling.js'],
      ['src/lib/nested/a.ts', '../../constants/x.js'],
      ['src/lib/nested/a.ts', '../../../scripts/lib/x.mjs'],
      ['src/lib/nested/deeper/a.ts', '../../sibling.js'],
      ['src/lib/nested/deeper/a.ts', '../../../utils/x.js'],
      ['src/lib/nested/deeper/a.ts', '../../../../scripts/lib/x.mjs'],
    ])('%s may import %s', async (filePath, specifier) => {
      expect(await boundaryViolations(filePath, `export { x } from '${specifier}';\n`)).toEqual([]);
    });
  });

  describe('rejects higher-layer and package-self imports', () => {
    it.each([
      ['src/lib/a.ts', '../hooks/x.js', 'higher layer'],
      ['src/lib/a.ts', '../features/x.js', 'higher layer'],
      ['src/lib/a.ts', '../cli/x.js', 'higher layer'],
      ['src/lib/a.ts', '../scripts/x.js', 'higher layer'],
      ['src/lib/a.ts', 'oh-my-claude-sisyphus', 'package by name'],
      ['src/lib/a.ts', 'oh-my-claude-sisyphus/foo', 'package by name'],
      ['src/lib/nested/a.ts', '../../hooks/x.js', 'higher layer'],
      ['src/lib/nested/a.ts', '../../scripts/x.js', 'higher layer'],
      ['src/lib/nested/a.ts', 'oh-my-claude-sisyphus', 'package by name'],
      ['src/lib/nested/deeper/a.ts', '../../../hooks/x.js', 'higher layer'],
      ['src/lib/nested/deeper/a.ts', '../../../scripts/lib/x.mjs', 'higher layer'],
    ])('%s rejects %s', async (filePath, specifier, reason) => {
      const violations = await boundaryViolations(filePath, `export { x } from '${specifier}';\n`);
      expect(violations).toHaveLength(1);
      expect(violations[0]?.severity).toBe(2);
      expect(violations[0]?.message).toContain(reason);
    });
  });

  describe('type-only imports follow the same boundary', () => {
    it.each([
      ['src/lib/a.ts', '../hooks/x.js'],
      ['src/lib/nested/a.ts', '../../hooks/x.js'],
      ['src/lib/a.ts', 'oh-my-claude-sisyphus'],
    ])('%s rejects type-only %s', async (filePath, specifier) => {
      const violations = await boundaryViolations(filePath, `import type { X } from '${specifier}';\n`);
      expect(violations).toHaveLength(1);
    });

    it('allows a type-only import from an allowed layer', async () => {
      expect(await boundaryViolations('src/lib/a.ts', "import type { X } from '../types/x.js';\n")).toEqual([]);
    });
  });

  describe('test files stay exempt', () => {
    it.each([
      ['src/lib/a.test.ts', '../hooks/x.js'],
      ['src/lib/__tests__/a.ts', '../../hooks/x.js'],
    ])('%s may import %s', async (filePath, specifier) => {
      expect(await boundaryViolations(filePath, `export { x } from '${specifier}';\n`)).toEqual([]);
    });
  });
});

describe('src/lib suppression budget (eslint-suppressions.json)', () => {
  const PROBE_FILE = 'src/lib/probe.ts';

  function forbiddenImports(count: number): string {
    return (
      Array.from(
        { length: count },
        (_, index) => `import { x${index} } from '../hooks/x${index}';\nexport { x${index} };`,
      ).join('\n') + '\n'
    );
  }

  function probeProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'omc-eslint-boundary-'));
    mkdirSync(join(dir, 'src', 'lib'), { recursive: true });
    const baseConfig = pathToFileURL(join(REPO_ROOT, 'eslint.config.js')).href;
    writeFileSync(
      join(dir, 'eslint.config.mjs'),
      [
        `import base from ${JSON.stringify(baseConfig)};`,
        'export default [...base, {',
        "  files: ['src/**/*.ts'],",
        '  languageOptions: { parserOptions: { projectService: false, project: false } },',
        '}];',
      ].join('\n') + '\n',
    );
    return dir;
  }

  function runEslint(dir: string) {
    return spawnSync(
      process.execPath,
      [ESLINT_BIN, '--no-cache', '--config', 'eslint.config.mjs', PROBE_FILE],
      { cwd: dir, encoding: 'utf8' },
    );
  }

  it('fails a new violation when the file has no suppression entry', () => {
    const dir = probeProject();
    try {
      writeFileSync(join(dir, PROBE_FILE), forbiddenImports(1));
      const result = runEslint(dir);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('no-restricted-imports');
      expect(result.stdout).toContain("'../hooks/x0'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes at the recorded count and fails once the count is exceeded', () => {
    const dir = probeProject();
    try {
      writeFileSync(
        join(dir, 'eslint-suppressions.json'),
        JSON.stringify({ [PROBE_FILE]: { 'no-restricted-imports': { count: 1 } } }),
      );

      writeFileSync(join(dir, PROBE_FILE), forbiddenImports(1));
      const within = runEslint(dir);
      expect(within.status, within.stdout + within.stderr).toBe(0);
      expect(within.stdout).not.toContain('no-restricted-imports');

      writeFileSync(join(dir, PROBE_FILE), forbiddenImports(2));
      const over = runEslint(dir);
      expect(over.status).toBe(1);
      expect(over.stdout).toContain('no-restricted-imports');
      expect(over.stdout).toContain("'../hooks/x0'");
      expect(over.stdout).toContain("'../hooks/x1'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
