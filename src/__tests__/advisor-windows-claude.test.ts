/**
 * The advisor on Windows without OMC_ADVISOR_CLAUDE_BIN: claude installed by npm is only a claude.cmd shim, which spawn cannot start
 * without cmd.exe. The review must find the shim and start the script it names. The platform is faked as win32 and the shim is
 * written into a temporary folder; the script it names answers in place of claude, so no model is called.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(join(__dirname, '..', '..'));
const RUN_PATH = join(REPO_ROOT, 'scripts', 'advisor-run.mjs');

interface AdvisorRunModule {
  askClaude(prompt: string, config: { model: string; maxUsd: number; claudeBin: string }, directory: string): Promise<string>;
}

let askClaude: AdvisorRunModule['askClaude'];
let folder: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const saved = {
  PATH: process.env.PATH,
  OMC_ADVISOR_CLAUDE_BIN: process.env.OMC_ADVISOR_CLAUDE_BIN,
  OMC_CLAUDE_CHILD_BIN: process.env.OMC_CLAUDE_CHILD_BIN,
};

beforeAll(async () => {
  askClaude = ((await import(pathToFileURL(RUN_PATH).href)) as AdvisorRunModule).askClaude;
});

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'advisor-windows-claude-'));
  delete process.env.OMC_ADVISOR_CLAUDE_BIN;
  delete process.env.OMC_CLAUDE_CHILD_BIN;
});

afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(folder, { recursive: true, force: true });
});

describe('advisor on Windows without OMC_ADVISOR_CLAUDE_BIN', () => {
  it('starts the npm claude.cmd through the script it names, found on PATH', async () => {
    // The shim text as npm writes it: it names the package script beside it.
    writeFileSync(join(folder, 'claude.cmd'), '@ECHO off\r\n"%~dp0\\cli.js" %*\r\n');
    writeFileSync(
      join(folder, 'cli.js'),
      "let input = ''; process.stdin.on('data', (chunk) => { input += chunk; }); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ via: 'claude.cmd', input })); });\n",
    );
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = folder;

    const reply = await askClaude('PROMPT', { model: '', maxUsd: 0.25, claudeBin: 'claude' }, folder);

    expect(JSON.parse(reply)).toEqual({ via: 'claude.cmd', input: 'PROMPT' });
  });
});
