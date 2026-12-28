/* global process, URL */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = fileURLToPath(new URL('../../scripts/', import.meta.url));

function runScript(name, args) {
  return spawnSync(process.execPath, [join(SCRIPTS, name), ...args], { encoding: 'utf8' });
}

function writeColours(root) {
  const input = join(root, 'colours.json');
  writeFileSync(input, JSON.stringify(['#ff0000', '#00ff00', '#0000ff']));
  return input;
}

// A folder outside the output folder that already holds files the scripts must not touch.
function writeUserFiles(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'tokens.json'), 'user file\n');
  writeFileSync(join(dir, 'conflicts.md'), 'user file\n');
  writeFileSync(join(dir, 'clusters.json'), 'user file\n');
}

describe('design scripts in a plain output folder', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'design-extract-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('extract-tokens exits 0 and writes tokens.json and conflicts.md', () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const out = join(root, 'out');
    const result = runScript('extract-tokens.mjs', ['--project', project, '--out', out]);
    expect(result.status).toBe(0);
    expect(existsSync(join(out, '10_design', 'tokens.json'))).toBe(true);
    expect(existsSync(join(out, '90_evidence', 'conflicts.md'))).toBe(true);
  });

  it('cluster-colors exits 0 and writes clusters.json', () => {
    const out = join(root, 'out', 'clusters.json');
    const result = runScript('cluster-colors.mjs', ['--in', writeColours(root), '--out', out, '--k', '2']);
    expect(result.status).toBe(0);
    expect(existsSync(out)).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('design scripts through a link outside the output folder', () => {
  let root;
  let outside;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'design-extract-'));
    outside = join(root, 'outside');
    writeUserFiles(outside);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('extract-tokens refuses an output subfolder that is a link and leaves the outside folder unchanged', () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const out = join(root, 'out');
    mkdirSync(out);
    symlinkSync(outside, join(out, '10_design'), 'dir');
    const result = runScript('extract-tokens.mjs', ['--project', project, '--out', out]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to write');
    expect(readFileSync(join(outside, 'tokens.json'), 'utf8')).toBe('user file\n');
    expect(readFileSync(join(outside, 'conflicts.md'), 'utf8')).toBe('user file\n');
  });

  it('extract-tokens refuses a tokens.json that is a link and leaves the target unchanged', () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const out = join(root, 'out');
    mkdirSync(join(out, '10_design'), { recursive: true });
    symlinkSync(join(outside, 'tokens.json'), join(out, '10_design', 'tokens.json'));
    const result = runScript('extract-tokens.mjs', ['--project', project, '--out', out]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to write');
    expect(readFileSync(join(outside, 'tokens.json'), 'utf8')).toBe('user file\n');
  });

  it('extract-tokens refuses a conflicts.md that is a link and leaves the target unchanged', () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const out = join(root, 'out');
    mkdirSync(join(out, '90_evidence'), { recursive: true });
    symlinkSync(join(outside, 'conflicts.md'), join(out, '90_evidence', 'conflicts.md'));
    const result = runScript('extract-tokens.mjs', ['--project', project, '--out', out]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to write');
    expect(readFileSync(join(outside, 'conflicts.md'), 'utf8')).toBe('user file\n');
  });

  it('cluster-colors refuses a clusters.json that is a link and leaves the target unchanged', () => {
    const out = join(root, 'out');
    mkdirSync(out);
    symlinkSync(join(outside, 'clusters.json'), join(out, 'clusters.json'));
    const result = runScript('cluster-colors.mjs', ['--in', writeColours(root), '--out', join(out, 'clusters.json'), '--k', '2']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to write');
    expect(readFileSync(join(outside, 'clusters.json'), 'utf8')).toBe('user file\n');
  });

  it('extract-tokens refuses an output folder that is itself a link and leaves the outside folder unchanged', () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const out = join(root, 'out');
    symlinkSync(outside, out, 'dir');
    const result = runScript('extract-tokens.mjs', ['--project', project, '--out', out]);
    expect(result.status).not.toBe(0);
    expect(existsSync(join(outside, '10_design'))).toBe(false);
    expect(existsSync(join(outside, '90_evidence'))).toBe(false);
    expect(readFileSync(join(outside, 'tokens.json'), 'utf8')).toBe('user file\n');
    expect(readFileSync(join(outside, 'conflicts.md'), 'utf8')).toBe('user file\n');
  });
});
