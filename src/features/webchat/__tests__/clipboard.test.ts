import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COPY_TOOLS, copyClipboardText, PASTE_TOOLS, readClipboardText } from '../clipboard.js';

describe('clipboard tools', () => {
  it('does not use clip.exe, which takes the text in the console code page and mangles non-ASCII text', () => {
    expect(COPY_TOOLS.map((tool) => tool.command)).not.toContain('clip.exe');
  });

  it('sets UTF-8 as the console encoding of both PowerShell commands', () => {
    const copy = COPY_TOOLS.find((tool) => tool.command === 'powershell');
    const paste = PASTE_TOOLS.find((tool) => tool.command === 'powershell');

    expect(copy?.args.join(' ')).toContain('[Console]::InputEncoding = [System.Text.Encoding]::UTF8');
    expect(paste?.args.join(' ')).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8');
  });
});

// Runs on the Windows runner only: the copy and the read go through PowerShell with UTF-8 console streams (clip.exe is not used), and the
// text must come back with its non-ASCII letters unchanged.
describe.skipIf(process.platform !== 'win32')('clipboard on Windows', () => {
  it('copies non-ASCII text through PowerShell and reads it back unchanged', () => {
    const text = 'zażółć gęślą jaźń ✓';

    expect(copyClipboardText(text, process.cwd(), {})).toBe('powershell');
    expect(readClipboardText(process.cwd(), {}).trimEnd()).toBe(text);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('copy with a clipboard tool that forks into the background', () => {
  let dir: string;
  let previousPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-clipboard-'));
    // xclip keeps a child with its stdout open after it exits, as the X11 tools do: the copy must not wait for that child.
    writeFileSync(join(dir, 'xclip'), '#!/bin/sh\n/bin/sleep 5 &\nexit 0\n');
    chmodSync(join(dir, 'xclip'), 0o755);
    previousPath = process.env.PATH;
    process.env.PATH = dir;
  });

  afterEach(() => {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns when the tool exits, without waiting for the child that holds its output', () => {
    const started = Date.now();

    expect(copyClipboardText('text', dir, {})).toBe('xclip');
    expect(Date.now() - started).toBeLessThan(2000);
  }, 20_000);
});
