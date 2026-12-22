import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectWorkContext, projectScanDirectory, scanProjectFiles } from '../../scripts/lib/work-context.mjs';

describe('work context: native C/C++ projects', () => {
  it('reads a C++ project with a CMake manifest as dev, not knowledge', () => {
    const result = detectWorkContext({ files: ['src/main.cpp', 'CMakeLists.txt', 'README.md'] });
    expect(result.context).toBe('dev');
    expect(result.signals.manifests).toEqual(['cmakelists.txt']);
    expect(result.signals.code_files).toBe(1);
  });
});

describe('work context: project scan root', () => {
  it('resolves the git root above a subdirectory and scans files from it', () => {
    const root = mkdtempSync(join(tmpdir(), 'wc-root-'));
    try {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, 'pkg', 'src'), { recursive: true });
      writeFileSync(join(root, 'pkg', 'src', 'index.ts'), '');
      const sub = join(root, 'pkg', 'src');
      expect(projectScanDirectory(sub)).toBe(root);
      expect(scanProjectFiles(projectScanDirectory(sub))).toContain('pkg/src/index.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
