/* global process, URL */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = fileURLToPath(new URL('../../../scripts/', import.meta.url));

function runScript(name, args) {
  return spawnSync(process.execPath, [join(SCRIPTS, name), ...args], { encoding: 'utf8' });
}

describe.skipIf(process.platform === 'win32')('[P00635, P00634] design scripts through links outside the output folder', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'r2-design-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('[P00635] extract-tokens writes neither tokens.json nor conflicts.md through a link outside the output folder', () => {
    const project = join(root, 'project');
    mkdirSync(project);
    // Control: a plain output folder gets both files, so a failure below is about the link and not the input.
    const control = runScript('extract-tokens.mjs', ['--project', project, '--out', join(root, 'control')]);
    expect(control.status).toBe(0);
    expect(existsSync(join(root, 'control', '10_design', 'tokens.json'))).toBe(true);
    expect(existsSync(join(root, 'control', '90_evidence', 'conflicts.md'))).toBe(true);

    const out = join(root, 'out');
    const outside = join(root, 'outside');
    mkdirSync(join(out, '10_design'), { recursive: true });
    mkdirSync(join(out, '90_evidence'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, 'tokens.json'), 'user file\n');
    writeFileSync(join(outside, 'conflicts.md'), 'user file\n');
    symlinkSync(join(outside, 'tokens.json'), join(out, '10_design', 'tokens.json'));
    symlinkSync(join(outside, 'conflicts.md'), join(out, '90_evidence', 'conflicts.md'));

    runScript('extract-tokens.mjs', ['--project', project, '--out', out]);

    expect(readFileSync(join(outside, 'tokens.json'), 'utf8')).toBe('user file\n');
    expect(readFileSync(join(outside, 'conflicts.md'), 'utf8')).toBe('user file\n');
  });

  it('[P00634] cluster-colors writes no clusters.json through a link outside the output folder', () => {
    const input = join(root, 'colours.json');
    writeFileSync(input, JSON.stringify(['#ff0000', '#00ff00', '#0000ff']));
    // Control: a plain output path gets the file, so a failure below is about the link and not the input.
    const control = runScript('cluster-colors.mjs', ['--in', input, '--out', join(root, 'control', 'clusters.json'), '--k', '2']);
    expect(control.status).toBe(0);
    expect(existsSync(join(root, 'control', 'clusters.json'))).toBe(true);

    const out = join(root, 'out');
    const outside = join(root, 'outside');
    mkdirSync(out);
    mkdirSync(outside);
    writeFileSync(join(outside, 'clusters.json'), 'user file\n');
    symlinkSync(join(outside, 'clusters.json'), join(out, 'clusters.json'));

    runScript('cluster-colors.mjs', ['--in', input, '--out', join(out, 'clusters.json'), '--k', '2']);

    expect(readFileSync(join(outside, 'clusters.json'), 'utf8')).toBe('user file\n');
  });
});
