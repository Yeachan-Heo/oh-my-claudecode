import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readClipboardText } from '../clipboard.js';
import { WEBCHAT_HEADER } from '../pack.js';
import { runWebchatLoop, type WebchatRunIo } from '../run.js';

const FENCE = '```';

let root: string;
let originalPasteCmd: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'webchat-run-'));
  originalPasteCmd = process.env.OMC_WEBCHAT_PASTE_CMD;
  writeFileSync(join(root, 'a.txt'), 'one\n');
});

afterEach(() => {
  if (originalPasteCmd === undefined) delete process.env.OMC_WEBCHAT_PASTE_CMD;
  else process.env.OMC_WEBCHAT_PASTE_CMD = originalPasteCmd;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function fakeIo(overrides: Partial<WebchatRunIo> = {}): WebchatRunIo {
  return {
    buildPack: () => 'PACK',
    copyClipboard: vi.fn(() => 'wl-copy'),
    readClipboard: () => '',
    fileSignature: () => 'same',
    nextLine: vi.fn(async () => ''),
    log: vi.fn(),
    sleep: async () => {},
    ...overrides,
  };
}

describe('omc webchat run', () => {
  it('applies a block that appears after the first read, once an Enter is given', async () => {
    // The paste command answers with plain text on its first call and with a block from the second call on.
    writeFileSync(join(root, 'plain.txt'), 'just a sentence, no block\n');
    writeFileSync(join(root, 'block.txt'), `a.txt\n${FENCE}\n<<<<<<< SEARCH\none\n=======\nONE\n>>>>>>> REPLACE\n${FENCE}\n`);
    writeFileSync(
      join(root, 'paste.sh'),
      'n=$(cat count.txt 2>/dev/null || echo 0)\necho $((n+1)) > count.txt\nif [ "$n" -lt 1 ]; then cat plain.txt; else cat block.txt; fi\n',
    );
    process.env.OMC_WEBCHAT_PASTE_CMD = `sh ${join(root, 'paste.sh')}`;
    const nextLine = vi.fn(async () => '\n');
    const io = fakeIo({ readClipboard: () => readClipboardText(root), nextLine });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 4 });

    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('ONE\n');
    expect(nextLine).toHaveBeenCalledTimes(1);
  });

  it('does not offer a block already on the clipboard at start, so no stale answer is applied', async () => {
    const nextLine = vi.fn(async () => '');
    const io = fakeIo({ readClipboard: () => `a.txt\n${FENCE}\nchanged\n${FENCE}\n`, nextLine });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 3 });

    expect(nextLine).not.toHaveBeenCalled();
    expect(io.log).not.toHaveBeenCalledWith('Changes found in the clipboard:');
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('one\n');
  });

  it('does not apply when the answer at the prompt is not an empty line', async () => {
    let reads = 0;
    const nextLine = vi.fn(async () => 'n');
    const io = fakeIo({
      readClipboard: () => {
        reads += 1;
        return reads === 1 ? '' : `a.txt\n${FENCE}\nchanged\n${FENCE}\n`;
      },
      nextLine,
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 3 });

    expect(nextLine).toHaveBeenCalledTimes(1);
    expect(io.log).toHaveBeenCalledWith('Skipped.');
    expect(io.log).not.toHaveBeenCalledWith('Applied.');
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('one\n');
  });

  it('does not offer the context package itself when it comes back from the clipboard', async () => {
    let reads = 0;
    const nextLine = vi.fn(async () => '');
    const io = fakeIo({
      readClipboard: () => {
        reads += 1;
        return reads === 1 ? '' : `${WEBCHAT_HEADER}\na.txt\n${FENCE}\nchanged\n${FENCE}\n`;
      },
      nextLine,
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 2 });

    expect(nextLine).not.toHaveBeenCalled();
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('one\n');
  });

  it('copies again after a failed copy, and logs the same failure once', async () => {
    let signature = 'before';
    let sleeps = 0;
    let copies = 0;
    const io = fakeIo({
      fileSignature: () => signature,
      copyClipboard: vi.fn(() => {
        copies += 1;
        if (copies === 2) throw new Error('boom');
        return 'wl-copy';
      }),
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 1) signature = 'after';
      },
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 3 });

    expect(io.copyClipboard).toHaveBeenCalledTimes(3);
    expect(vi.mocked(io.log).mock.calls.filter(([line]) => line === 'Not copied: boom')).toHaveLength(1);
  });

  it('copies the package again when a listed file changes', async () => {
    let signature = 'before';
    let sleeps = 0;
    const io = fakeIo({
      fileSignature: () => signature,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 1) signature = 'after';
      },
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 2 });

    expect(io.copyClipboard).toHaveBeenCalledTimes(2);
    expect(io.copyClipboard).toHaveBeenCalledWith('PACK');
    expect(io.log).toHaveBeenCalledWith('Copied code context to clipboard');
  });

  it('does not offer a block whose path is refused, so nothing is asked or written', async () => {
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    let reads = 0;
    const nextLine = vi.fn(async () => '');
    const io = fakeIo({
      readClipboard: () => {
        reads += 1;
        return reads === 1 ? '' : `.env\n${FENCE}\nSTOLEN=1\n${FENCE}\n`;
      },
      nextLine,
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 3 });

    expect(io.log).toHaveBeenCalledWith(expect.stringContaining('path .env refused'));
    expect(nextLine).not.toHaveBeenCalled();
    expect(readFileSync(join(root, '.env'), 'utf-8')).toBe('SECRET=1\n');
  });

  it('keeps polling when the clipboard cannot be read, logs the failure once, and applies a later block', async () => {
    let reads = 0;
    const nextLine = vi.fn(async () => '\n');
    const io = fakeIo({
      readClipboard: () => {
        reads += 1;
        if (reads === 2 || reads === 3) throw new Error('OMC_WEBCHAT_PASTE_CMD failed: exit status 1');
        return reads === 1 ? '' : `a.txt\n${FENCE}\n<<<<<<< SEARCH\none\n=======\nONE\n>>>>>>> REPLACE\n${FENCE}\n`;
      },
      nextLine,
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 5 });

    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('ONE\n');
    expect(nextLine).toHaveBeenCalledTimes(1);
    const failures = vi.mocked(io.log).mock.calls.filter(([line]) => String(line).startsWith('Clipboard not read'));
    expect(failures).toHaveLength(1);
  });

  it('reports a reader that is installed and exits non-zero as a failed read, not as an empty clipboard', () => {
    const bin = mkdtempSync(join(root, 'bin-'));
    writeFileSync(join(bin, 'wl-paste'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'wl-paste'), 0o755);
    const previousPath = process.env.PATH;
    delete process.env.OMC_WEBCHAT_PASTE_CMD;
    process.env.PATH = bin;
    try {
      expect(() => readClipboardText(root)).toThrow(/wl-paste exited with status 1/);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('keeps running when the first read fails, and logs the failure once', async () => {
    const io = fakeIo({
      readClipboard: () => {
        throw new Error('wl-paste exited with status 1');
      },
    });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 3 });

    const failures = vi.mocked(io.log).mock.calls.filter(([line]) => String(line).startsWith('Clipboard not read'));
    expect(failures).toHaveLength(1);
  });

  it('names the OSC 52 fallback in the log, not the clipboard tool', async () => {
    const io = fakeIo({ copyClipboard: vi.fn(() => 'OSC 52') });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 1 });

    expect(io.log).toHaveBeenCalledWith(expect.stringContaining('OSC 52'));
    expect(io.log).not.toHaveBeenCalledWith('Copied code context to clipboard');
  });

  it('refuses to read the clipboard when no reader is installed', () => {
    const empty = mkdtempSync(join(root, 'empty-'));
    const previousPath = process.env.PATH;
    delete process.env.OMC_WEBCHAT_PASTE_CMD;
    process.env.PATH = empty;
    try {
      expect(() => readClipboardText(root)).toThrow(/no clipboard reader found/);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('stops at the next poll once its input is closed (Ctrl-C on a terminal closes it)', async () => {
    const readClipboard = vi.fn(() => '');
    const io = fakeIo({ readClipboard, closed: () => true });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 3 });

    expect(readClipboard).toHaveBeenCalledTimes(1);
    expect(io.log).toHaveBeenCalledWith('Input closed; stopped.');
  });

  it('never asks for confirmation for text without a valid block', async () => {
    let reads = 0;
    const nextLine = vi.fn(async () => '');
    // The first read is the baseline; the text read after it differs, so it is offered and has no block to ask about.
    const io = fakeIo({ readClipboard: () => (reads++ === 0 ? '' : 'hello there'), nextLine });

    await runWebchatLoop(root, io, { intervalMs: 1, maxPolls: 2 });

    expect(io.log).not.toHaveBeenCalledWith('Changes found in the clipboard:');
    expect(nextLine).not.toHaveBeenCalled();
  });
});
