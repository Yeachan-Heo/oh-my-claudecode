import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { copyCodexConversation } from '../codex-conversation-move.js';
import { findCodexConversationFiles } from '../codex-usage-limit.js';

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return { ...actual, atomicWriteFileSync: vi.fn(actual.atomicWriteFileSync) };
});

const fsControl = vi.hoisted(() => ({
  // Refuse the restore of a file set aside by a copy, as a failing disk does.
  failRestores: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: vi.fn((...args: Parameters<typeof actual.renameSync>) => {
      if (fsControl.failRestores && String(args[0]).includes('.replaced-')) {
        throw Object.assign(new Error('EIO: rename refused'), { code: 'EIO' });
      }
      return actual.renameSync(...args);
    }),
    writeSync: vi.fn(actual.writeSync),
  };
});

const SESSION = '0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b';
const PART = '0198a1b2-c3d4-4e5f-8a6b-000000000001';
const OTHER = '0198a1b2-c3d4-4e5f-8a6b-0000000000aa';
const DAY = join('2026', '12', '31');

/** A rollout name of the session: the file named with the id, plus the given ending after it. */
const rollout = (id: string, ending: string): string => `rollout-2026-12-31T09-00-00-${id}${ending}`;

let root: string;
let fromHome: string;
let toHome: string;

/** Writes a rollout under `<home>/sessions/<day>` with the given modification time (seconds since the epoch). */
function write(home: string, name: string, content: string, mtimeSeconds: number): void {
  const path = join(home, 'sessions', DAY, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, mtimeSeconds, mtimeSeconds);
}

/** Every file under `<home>/sessions`, as paths relative to it. */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? tree(join(dir, entry.name)).map((name) => join(entry.name, name)) : [entry.name],
  );
}

function sessionsOf(home: string): string[] {
  return tree(join(home, 'sessions')).sort();
}

/** The conversation's rollouts under `<home>/sessions`, as paths relative to it. */
function conversationOf(home: string, id: string = SESSION): string[] {
  return findCodexConversationFiles(home, id)
    .map((path) => relative(join(home, 'sessions'), path))
    .sort();
}

/** The error thrown by `run`; fails the test when it does not throw. */
function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-conversation-move-')));
  fromHome = join(root, 'from');
  toHome = join(root, 'to');
});

afterEach(() => {
  fsControl.failRestores = false;
  vi.mocked(atomicWriteFileSync).mockClear();
  rmSync(root, { recursive: true, force: true });
});

describe('copyCodexConversation', () => {
  it('copies both parts of the conversation to the same relative paths, keeps the source and skips other conversations', () => {
    const first = rollout(SESSION, '.jsonl');
    const second = rollout(SESSION, `_${PART}.jsonl`);
    write(fromHome, first, 'first part', 100);
    write(fromHome, second, 'second part', 200);
    write(fromHome, rollout(OTHER, '.jsonl'), 'other conversation', 300);

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(conversationOf(toHome)).toEqual(conversationOf(fromHome));
    expect(conversationOf(toHome)).toEqual([join(DAY, first), join(DAY, second)].sort());
    expect(readFileSync(join(toHome, 'sessions', DAY, first), 'utf8')).toBe('first part');
    expect(statSync(join(toHome, 'sessions', DAY, first)).mtimeMs).toBe(100_000);
    expect(readFileSync(join(fromHome, 'sessions', DAY, first), 'utf8')).toBe('first part');
    expect(sessionsOf(toHome).some((name) => name.includes(OTHER))).toBe(false);
  });

  it('throws conversation_not_found for a missing conversation and for an id that is not a UUID', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'conversation', 100);

    expect(thrownBy(() => copyCodexConversation({ sessionId: OTHER, fromHome, toHome }))).toMatchObject({
      code: 'conversation_not_found',
    });
    expect(thrownBy(() => copyCodexConversation({ sessionId: '../x', fromHome, toHome }))).toMatchObject({
      code: 'conversation_not_found',
    });
    expect(sessionsOf(toHome)).toEqual([]);
  });

  it('replaces the older .jsonl with the newer .jsonl.zst when the conversation moves back, renaming the old file aside', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'old', 100);
    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });
    write(toHome, rollout(SESSION, '.jsonl.zst'), 'newer', 200);

    copyCodexConversation({ sessionId: SESSION, fromHome: toHome, toHome: fromHome });

    expect(conversationOf(fromHome)).toEqual([join(DAY, rollout(SESSION, '.jsonl.zst'))]);
    expect(readFileSync(join(fromHome, 'sessions', DAY, rollout(SESSION, '.jsonl.zst')), 'utf8')).toBe('newer');
    const renamed = sessionsOf(fromHome).filter((name) => name.includes('.replaced-'));
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.startsWith(join(DAY, `${rollout(SESSION, '.jsonl')}.replaced-`))).toBe(true);
  });

  it('keeps the target part when it is newer than the source part', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'source, older', 100);
    write(toHome, rollout(SESSION, '.jsonl'), 'target, newer', 300);

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(readFileSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl')), 'utf8')).toBe('target, newer');
    expect(sessionsOf(toHome).some((name) => name.includes('.replaced-'))).toBe(false);
  });

  it('never lets an empty file win over a non-empty one', () => {
    write(fromHome, rollout(SESSION, '.jsonl.zst'), 'compressed', 100);
    write(fromHome, rollout(SESSION, '.jsonl'), '', 500);

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(conversationOf(toHome)).toEqual([join(DAY, rollout(SESSION, '.jsonl.zst'))]);
    expect(readFileSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl.zst')), 'utf8')).toBe('compressed');
  });

  it('copies a part with a fractional time once, and does not copy it again on the next run', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'fractional time', 100.0007);

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });
    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(vi.mocked(atomicWriteFileSync)).toHaveBeenCalledTimes(1);
    expect(sessionsOf(toHome)).toEqual([join(DAY, rollout(SESSION, '.jsonl'))]);
    expect(statSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl'))).mtimeMs).toBeCloseTo(100_000.7, 2);
  });

  it('copies a rollout larger than one copy step intact', () => {
    const large = 'r'.repeat(3 * 1024 * 1024 + 17);
    write(fromHome, rollout(SESSION, '.jsonl'), large, 100);

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(readFileSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl')), 'utf8')).toBe(large);
  });

  it('throws conversation_not_found when every part of the conversation is empty, and copies nothing', () => {
    write(fromHome, rollout(SESSION, '.jsonl.zst'), '', 100);
    write(fromHome, rollout(SESSION, '.jsonl'), '', 200);

    expect(thrownBy(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome }))).toMatchObject({
      code: 'conversation_not_found',
    });
    expect(sessionsOf(toHome)).toEqual([]);
  });

  it('undoes the first part and throws when the second part cannot be written', async () => {
    const first = rollout(SESSION, '.jsonl');
    const second = rollout(SESSION, `_${PART}.jsonl`);
    write(fromHome, first, 'first part', 100);
    write(fromHome, second, 'second part', 200);
    const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    vi.mocked(atomicWriteFileSync)
      .mockImplementationOnce(actual.atomicWriteFileSync)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: write refused'), { code: 'EIO' });
      });

    expect(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome })).toThrow('EIO: write refused');

    expect(sessionsOf(toHome)).toEqual([]);
    expect(conversationOf(fromHome)).toEqual([join(DAY, first), join(DAY, second)].sort());
    expect(readFileSync(join(fromHome, 'sessions', DAY, first), 'utf8')).toBe('first part');
  });

  it.skipIf(process.platform === 'win32')('writes the copy with mode 0600 and creates its directories with mode 0700', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'private', 100);

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(statSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl'))).mode & 0o777).toBe(0o600);
    expect(statSync(join(toHome, 'sessions', DAY)).mode & 0o777).toBe(0o700);
    expect(statSync(join(toHome, 'sessions')).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === 'win32')('refuses to overwrite a symbolic link at the target path and leaves its destination alone', () => {
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, 'outside');
    write(fromHome, rollout(SESSION, '.jsonl'), 'source', 200);
    mkdirSync(join(toHome, 'sessions', DAY), { recursive: true });
    symlinkSync(outside, join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl')));

    expect(thrownBy(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome }))).toMatchObject({
      code: 'target_occupied',
    });
    expect(readFileSync(outside, 'utf8')).toBe('outside');
  });

  it.skipIf(process.platform === 'win32')('does not copy a rollout that is a symbolic link out of the account', () => {
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, 'outside');
    mkdirSync(join(fromHome, 'sessions', DAY), { recursive: true });
    symlinkSync(outside, join(fromHome, 'sessions', DAY, rollout(SESSION, '.jsonl')));

    expect(thrownBy(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome }))).toMatchObject({
      code: 'conversation_not_found',
    });
    expect(sessionsOf(toHome)).toEqual([]);
  });

  it('restores the old names of the target part when the copy fails', async () => {
    write(toHome, rollout(SESSION, '.jsonl'), 'old target', 100);
    write(fromHome, rollout(SESSION, '.jsonl.zst'), 'newer source', 200);
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    // The first rename sets the old file aside; the second, which publishes the copy, fails.
    vi.mocked(renameSync)
      .mockImplementationOnce(actual.renameSync)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: rename refused'), { code: 'EIO' });
      });

    expect(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome })).toThrow('EIO: rename refused');

    expect(sessionsOf(toHome)).toEqual([join(DAY, rollout(SESSION, '.jsonl'))]);
    expect(readFileSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl')), 'utf8')).toBe('old target');
  });

  // The copy order follows the directory listing, so the first part may be either one; the check holds for both orders.
  it.each([
    ['a different name', '.jsonl.zst'],
    ['the same name', '.jsonl'],
  ])('keeps the copy of a part when a later part fails and its old file cannot be restored, with %s', async (_form, ending) => {
    write(toHome, rollout(SESSION, '.jsonl'), 'old one', 100);
    write(toHome, rollout(SESSION, `_${PART}.jsonl`), 'old two', 100);
    write(fromHome, rollout(SESSION, ending), 'newer one', 200);
    write(fromHome, rollout(SESSION, `_${PART}${ending}`), 'newer two', 200);
    const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    vi.mocked(atomicWriteFileSync)
      .mockImplementationOnce(actual.atomicWriteFileSync)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: write refused'), { code: 'EIO' });
      });
    fsControl.failRestores = true;

    expect(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome })).toThrow('EIO: write refused');

    const kept = sessionsOf(toHome).filter((name) => !name.includes('.replaced-'));
    expect(kept.filter((name) => readFileSync(join(toHome, 'sessions', name), 'utf8').startsWith('newer'))).toHaveLength(1);
  });

  it('fails and leaves no copy when the source is cut short after it was checked', async () => {
    const name = rollout(SESSION, '.jsonl');
    write(fromHome, name, 'a rollout longer than the cut', 100);
    const source = join(fromHome, 'sessions', DAY, name);
    const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    vi.mocked(atomicWriteFileSync).mockImplementationOnce((target, content, hooks) =>
      actual.atomicWriteFileSync(target, content, {
        beforeRename: (ctx) => {
          writeFileSync(source, 'cut');
          hooks?.beforeRename?.(ctx);
        },
      }),
    );

    expect(thrownBy(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome }))).toMatchObject({
      code: 'source_truncated',
    });
    expect(sessionsOf(toHome)).toEqual([]);
    expect(readFileSync(source, 'utf8')).toBe('cut');
  });

  it('copies a source that grew after it was checked in full', async () => {
    const name = rollout(SESSION, '.jsonl');
    write(fromHome, name, 'checked', 100);
    const source = join(fromHome, 'sessions', DAY, name);
    const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    vi.mocked(atomicWriteFileSync).mockImplementationOnce((target, content, hooks) =>
      actual.atomicWriteFileSync(target, content, {
        beforeRename: (ctx) => {
          writeFileSync(source, 'checked and more');
          hooks?.beforeRename?.(ctx);
        },
      }),
    );

    copyCodexConversation({ sessionId: SESSION, fromHome, toHome });

    expect(readFileSync(join(toHome, 'sessions', DAY, name), 'utf8')).toBe('checked and more');
  });

  it('fails when the copy writes no bytes, and leaves no temporary file', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'conversation', 100);
    vi.mocked(writeSync).mockImplementationOnce(() => 0);

    expect(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome })).toThrow(
      'conversation copy wrote no bytes',
    );
    expect(sessionsOf(toHome)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the old target in place until its copy is made, and a failed copy leaves no temporary file', async () => {
    const old = rollout(SESSION, '.jsonl');
    const newer = rollout(SESSION, '.jsonl.zst');
    write(toHome, old, 'old target', 100);
    write(fromHome, newer, 'newer source', 200);
    const source = join(fromHome, 'sessions', DAY, newer);
    const oldTarget = join(toHome, 'sessions', DAY, old);
    const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    let oldPresentAtCopy = false;
    vi.mocked(atomicWriteFileSync).mockImplementationOnce((target, content, hooks) =>
      actual.atomicWriteFileSync(target, content, {
        beforeRename: (ctx) => {
          oldPresentAtCopy = existsSync(oldTarget);
          // A directory where the source file was makes the copy's read fail with EISDIR.
          rmSync(source);
          mkdirSync(source);
          hooks?.beforeRename?.(ctx);
        },
      }),
    );

    expect(thrownBy(() => copyCodexConversation({ sessionId: SESSION, fromHome, toHome }))).toMatchObject({
      code: 'EISDIR',
    });
    expect(oldPresentAtCopy).toBe(true);
    expect(sessionsOf(toHome)).toEqual([join(DAY, old)]);
    expect(readFileSync(oldTarget, 'utf8')).toBe('old target');
  });

  it('retries a rename that Windows refuses while the old target is held open', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    write(toHome, rollout(SESSION, '.jsonl'), 'old target', 100);
    write(fromHome, rollout(SESSION, '.jsonl.zst'), 'newer source', 200);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });

    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      copyCodexConversation({ sessionId: SESSION, fromHome, toHome });
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }

    expect(readFileSync(join(toHome, 'sessions', DAY, rollout(SESSION, '.jsonl.zst')), 'utf8')).toBe('newer source');
    expect(sessionsOf(toHome).filter((name) => name.includes('.replaced-'))).toHaveLength(1);
  });

  it('reads the session id as text, so a pattern matches no rollout', () => {
    write(fromHome, rollout(SESSION, '.jsonl'), 'conversation', 100);

    expect(thrownBy(() => copyCodexConversation({ sessionId: '.*', fromHome, toHome }))).toMatchObject({
      code: 'conversation_not_found',
    });
    expect(sessionsOf(toHome)).toEqual([]);
  });
});
