import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';
import { readRuleRefusal } from '../../scripts/lib/read-rule-guard.mjs';

const ROOT = join(import.meta.dirname, '../..');
// No CLAUDE_PROJECT_DIR and no managed settings: only the user settings file of the test config dir is read.
const ENV = {} as NodeJS.ProcessEnv;

let base: string;
let configDir: string;
let project: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'read-rule-guard-'));
  configDir = join(base, 'claude');
  project = join(base, 'project');
  mkdirSync(configDir);
  mkdirSync(project);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function setDeny(rules: string[]): void {
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ permissions: { deny: rules } }));
}

function file(relative: string): string {
  const path = join(project, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x');
  return path;
}

describe('readRuleRefusal', () => {
  it('refuses nothing without a Read rule', () => {
    setDeny([]);
    expect(readRuleRefusal(file('plain/a.docx'), project, configDir, ENV)).toBeNull();
  });

  it('refuses a file that a *.ext rule names, and leaves other files alone', () => {
    setDeny(['Read(**/*.pem)']);
    expect(readRuleRefusal(file('keys/server.pem'), project, configDir, ENV)).toContain('Read(**/*.pem)');
    expect(readRuleRefusal(file('a.docx'), project, configDir, ENV)).toBeNull();
  });

  it('refuses a file under a directory whose name ends with the *.ext suffix', () => {
    setDeny(['Read(**/*.pem)']);
    expect(readRuleRefusal(file('bundle.pem/inner/a.docx'), project, configDir, ENV)).toContain('may cover');
  });

  it('refuses the files under a directory that a rule names, and no other', () => {
    setDeny(['Read(./secret/**)']);
    expect(readRuleRefusal(file('secret/a.docx'), project, configDir, ENV)).toContain('may cover');
    expect(readRuleRefusal(file('open/a.docx'), project, configDir, ENV)).toBeNull();
  });

  it('gives no reason for a path that does not resolve to a file', () => {
    setDeny(['Read(**)']);
    expect(readRuleRefusal(join(project, 'missing.docx'), project, configDir, ENV)).toBeNull();
  });

  it('works from a bundle placed outside the source tree, as the MCP server bundle is', async () => {
    const dir = mkdtempSync(join(base, 'bundle-'));
    const outfile = join(dir, 'guard.cjs');
    await esbuild.build({
      entryPoints: [join(ROOT, 'scripts/lib/read-rule-guard.mjs')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      outfile,
      logLevel: 'silent',
    });
    const bundled = createRequire(import.meta.url)(outfile) as typeof import('../../scripts/lib/read-rule-guard.mjs');
    setDeny(['Read(**/*.pem)']);
    expect(bundled.readRuleRefusal(file('keys/server.pem'), project, configDir, ENV)).toContain('may cover');
    expect(bundled.readRuleRefusal(file('a.docx'), project, configDir, ENV)).toBeNull();
  });
});
