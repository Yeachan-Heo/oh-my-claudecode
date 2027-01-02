/**
 * Remember-request marks: made by a remember request in a session, consumed once, expiring after thirty minutes, and bound to
 * one project and one session. Each test uses its own state root through OMC_HOME.
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeLibraryRequest,
  consumeUserRequest,
  recordLibraryRequest,
  recordUserRequest,
  UserRequestError,
  userRequestStorePath,
} from '../confirmation.js';
import { registerProject } from '../projects.js';

const CONFIRMATION_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'confirmation.ts')).href;
// One process: make the mark for the session named in SESSION_ID in the directory named in PROJECT_DIR. Several run at once to test that no mark is lost.
const RECORD_CHILD = `
const { recordUserRequest } = await import(process.env.CONFIRMATION_URL);
recordUserRequest(process.env.PROJECT_DIR, process.env.SESSION_ID, 'omc: remember');
`;
const SLOW = 60_000;
const MARK = 'omc: remember';
const THIRTY_MINUTES_MS = 30 * 60 * 1000;

let base = '';
let savedOmcHome: string | undefined;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-confirmation-')));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(base, 'omc');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(base, { recursive: true, force: true });
});

function plainDir(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function makeRepo(dir: string, remote: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['remote', 'add', 'origin', remote]);
  git(dir, ['commit', '--allow-empty', '-q', '-m', 'init']);
}

function recordInChild(dir: string, sessionId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', RECORD_CHILD], {
      env: { ...process.env, CONFIRMATION_URL, PROJECT_DIR: dir, SESSION_ID: sessionId },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited with ${code}: ${stderr}`));
    });
  });
}

describe('remember-request marks', () => {
  it('makes a mark for an omc: remember first line, consumes it once, and stores no prompt text', () => {
    const dir = plainDir('alpha');
    const prompt = 'omc: remember\nsecret decision text';

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
    expect(readFileSync(userRequestStorePath(), 'utf8')).not.toContain('secret decision text');

    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
  });

  it.each(['zapamiętaj: deploy tylko w czwartek', 'Pamiętaj o migracji', 'Remember this', 'ZAPAMIĘTAJ to'])(
    'makes a mark for a remember word at the start of the first line: %s',
    (prompt) => {
      const dir = plainDir('alpha');
      registerProject(dir);

      expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
      expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    },
  );

  it.each([
    'deploy tylko w czwartek',
    'Co pamiętasz o deployu?',
    'zapamiętajmy to',
    'pytanie\nzapamiętaj to',
    'Remember me checkbox is broken',
    'remember-me token expires too early',
    '记住密码功能失效了',
    '记住我',
    '记住密码',
    'remember me',
    'remember forever',
    'Bunu hatırlamıyorum.',
    'Remember that bug from yesterday? It is back.',
    'Remember my password checkbox is broken',
    'Remember for 30 days does not work',
    'Remember the "Delete?" button is broken',
    'Remember the (?) button is broken',
    'Zapamiętaj mój przycisk nie działa',
    'Merk dir den Haken, der funktioniert nicht',
    'Recuerda el botón, no funciona',
    'Hatırla bu düğme çalışmıyor',
    'تذكر الزر لا يعمل',
    '覚えておいて ボタンが壊れている',
    '记住这个按钮失效',
  ])(
    'makes no mark for a prompt that is not a remember request: %s',
    (prompt) => {
      const dir = plainDir('alpha');
      registerProject(dir);

      expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(false);
      expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
    },
  );

  it.each([
    'remember this',
    'merk dir das',
    'Merken Sie sich das',
    'recuerda esto',
    'Acuérdate de esto',
    'hatırla bunu',
    'hatirlayin bunu',
    'تذكر هذا',
    '覚えておいて',
    '覚えてね',
    '覚えてください',
    '记住这个',
    '请记住这个',
    'これを覚えておいて',
    'Bunu hatırla',
  ])('makes a mark for a remember request in another language: %s', (prompt) => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it.each([
    'please remember this',
    'proszę zapamiętaj to',
    'bitte merk dir das',
    'por favor recuerda esto',
    'lütfen hatırla bunu',
    'من فضلك تذكر هذا',
    'お願い、覚えておいて',
  ])('makes a mark for a polite remember request: %s', (prompt) => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it.each(['zapamie\u0328taj to', 'تذكّر هذا'])('makes a mark when the first line is in another Unicode form: %s', (prompt) => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it.each([
    'remember, the deploy is on Friday',
    'remember: deploy only on Thursday',
    'remember we use pnpm',
    'remember i prefer tabs',
    'remember our rule is no force push',
    'remember my token expires monthly',
    'remember all of the migrations',
    'remember always squash',
    'remember never push to main',
    'remember for the next sprint',
  ])('makes a mark for an English remember request with a comma or one of these words: %s', (prompt) => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it.each([
    'remember: the export is broken',
    'Zapamiętaj: przycisk nie działa',
    'Merk dir: der Haken funktioniert nicht',
    'remember: the button says "Delete?"',
    'Remember: is it broken?',
  ])(
    'makes a mark for a remember request with a colon, even when it names a fault: %s',
    (prompt) => {
      const dir = plainDir('alpha');
      registerProject(dir);

      expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
      expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    },
  );

  it.each(['记住：部署只在周四', '记住:部署只在周四', '记住，部署只在周四', '记住,部署只在周四', '记住、部署只在周四', '记住以后用pnpm', '记住我们的约定'])(
    'makes a mark for a Chinese remember request before a colon, a comma, 以后 or 我们: %s',
    (prompt) => {
      const dir = plainDir('alpha');
      registerProject(dir);

      expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
      expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    },
  );

  it.each(['Bunu hatırla.', 'Bunu hatırla!', 'Bunu hatırla…', 'これを覚えておいて。', 'これを覚えておいて！', 'これを覚えておいて．'])(
    'makes a mark for a remember request that ends with final punctuation: %s',
    (prompt) => {
      const dir = plainDir('alpha');
      registerProject(dir);

      expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
      expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    },
  );

  it.each([
    "Remember that we don't save secrets in logs",
    'Remember to restart the server, it does not work otherwise',
    'Zapamiętaj że testy nie działają bez dockera',
    'Merk dir dass der Test ohne Docker nicht funktioniert',
    'Recuerda que no guarda los secretos en los logs',
    'Hatırla ki testler Docker olmadan çalışmıyor',
    'تذكر أن الاختبارات لا تعمل بدون Docker',
    '覚えておいて、テストはDockerなしでは動かない',
    '记住以后不能用npm',
    '记住我们不能用npm',
    'Remember that the (?) button is broken',
    'remember this: the (?) button is fine',
  ])(
    'makes a mark for a request whose fault follows a word that introduces its content, or whose question mark is inside the line: %s',
    (prompt) => {
      const dir = plainDir('alpha');
      registerProject(dir);

      expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
      expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    },
  );

  it.each([
    'remember this: https://example.com/list?limit=10',
    'remember this: user?.name is null',
    'zapamiętaj: https://example.com/list?limit=10',
  ])('makes a mark when a question mark is inside a word: %s', (prompt) => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it.each([
    'Erinnerst du dich, was wir vereinbart haben?',
    '¿Recuerdas lo que acordamos?',
    'Recuerda lo que dijimos?',
    'Hatırlıyor musun, ne karar verdik?',
    'هل تتذكر ما اتفقنا عليه؟',
    '覚えてる',
    '覚えてる？',
    '覚えていますか？',
    '记住了吗',
    '你还记得我们定了什么吗？',
    'Remember this?',
    'remember this? yes',
    'Remember this?!',
    '覚えて？これは木曜',
  ])('makes no mark for a question about memory: %s', (prompt) => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, 'sess-1', prompt)).toBe(false);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
  });

  it('makes no mark and writes no store without a valid session identifier', () => {
    const dir = plainDir('alpha');
    registerProject(dir);

    expect(recordUserRequest(dir, undefined, MARK)).toBe(false);
    expect(recordUserRequest(dir, '', MARK)).toBe(false);
    expect(recordUserRequest(dir, '../escape', MARK)).toBe(false);
    expect(consumeUserRequest(dir, undefined)).toBe(false);
    expect(existsSync(userRequestStorePath())).toBe(false);
  });

  it('refuses a directory that cannot be placed', () => {
    expect(() => recordUserRequest(join(base, 'missing'), 'sess-1', MARK)).toThrow();
  });

  it('a prompt that is not a request ends the mark of its session and project only', () => {
    const dir = plainDir('alpha');
    const other = plainDir('beta');
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);
    expect(recordUserRequest(dir, 'sess-2', MARK)).toBe(true);
    expect(recordUserRequest(other, 'sess-1', MARK)).toBe(true);

    expect(recordUserRequest(dir, 'sess-1', 'deploy tylko w czwartek')).toBe(false);

    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
    expect(consumeUserRequest(dir, 'sess-2')).toBe(true);
    expect(consumeUserRequest(other, 'sess-1')).toBe(true);
  });

  it('a prompt that is not a request writes no store for an unregistered project', () => {
    const dir = plainDir('alpha');

    expect(recordUserRequest(dir, 'sess-1', 'deploy tylko w czwartek')).toBe(false);
    expect(existsSync(userRequestStorePath())).toBe(false);
  });

  it('does not consume a mark for an unregistered project', () => {
    const dir = plainDir('alpha');
    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
  });

  it('a mark is consumed by the next save of its session only, and is not seen by another session', () => {
    const dir = plainDir('alpha');
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);

    expect(consumeUserRequest(dir, 'sess-2')).toBe(false);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it('a mark is not seen by another project, even in the same session', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    expect(recordUserRequest(a, 'sess-1', MARK)).toBe(true);
    registerProject(b);

    expect(consumeUserRequest(b, 'sess-1')).toBe(false);
    expect(consumeUserRequest(a, 'sess-1')).toBe(true);
  });

  it('a mark made in one clone is not seen by another clone with the same identifier', () => {
    const first = join(base, 'a', 'tool');
    const second = join(base, 'b', 'tool');
    makeRepo(first, 'https://example.com/acme/tool.git');
    makeRepo(second, 'https://example.com/acme/tool.git');
    expect(registerProject(second).id).toBe(registerProject(first).id);

    expect(recordUserRequest(first, 'sess-1', MARK)).toBe(true);

    expect(consumeUserRequest(second, 'sess-1')).toBe(false);
    expect(consumeUserRequest(first, 'sess-1')).toBe(true);
  });

  it('a mark made in one clone does not replace the mark of another clone in the same session', () => {
    const first = join(base, 'a', 'tool');
    const second = join(base, 'b', 'tool');
    makeRepo(first, 'https://example.com/acme/tool.git');
    makeRepo(second, 'https://example.com/acme/tool.git');

    expect(recordUserRequest(first, 'sess-1', MARK)).toBe(true);
    expect(recordUserRequest(second, 'sess-1', MARK)).toBe(true);

    expect(consumeUserRequest(first, 'sess-1')).toBe(true);
    expect(consumeUserRequest(second, 'sess-1')).toBe(true);
  });

  it('a mark is shared by checkouts of one repository', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    expect(recordUserRequest(repo, 'sess-1', MARK)).toBe(true);

    expect(consumeUserRequest(worktree, 'sess-1')).toBe(true);
  });

  it('a mark is kept when the repository moves', () => {
    const before = join(base, 'before');
    const after = join(base, 'after');
    makeRepo(before, 'https://example.com/acme/moved.git');
    expect(recordUserRequest(before, 'sess-1', MARK)).toBe(true);

    renameSync(before, after);

    expect(consumeUserRequest(after, 'sess-1')).toBe(true);
  });

  it('a second mark in the same session replaces the first', () => {
    const dir = plainDir('alpha');
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);

    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
  });

  it('a mark is still valid twenty-nine minutes after it was made', () => {
    const dir = plainDir('alpha');
    const start = Date.parse('2026-12-31T10:00:00Z');
    const now = vi.spyOn(Date, 'now');

    now.mockReturnValue(start);
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);

    now.mockReturnValue(start + THIRTY_MINUTES_MS - 60_000);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it('a mark expires after thirty minutes and is not consumed', () => {
    const dir = plainDir('alpha');
    const start = Date.parse('2026-12-31T10:00:00Z');
    const now = vi.spyOn(Date, 'now');

    now.mockReturnValue(start);
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);

    now.mockReturnValue(start + THIRTY_MINUTES_MS);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
  });

  it('does not read a mark in the old identifier shape as a mark, and does not overwrite it', () => {
    const dir = plainDir('alpha');
    const { id } = registerProject(dir);
    const path = userRequestStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const old = JSON.stringify({
      schemaVersion: 1,
      requests: [{ projectId: id, sessionId: 'sess-1', createdAt: new Date().toISOString() }],
    });
    writeFileSync(path, old);

    expect(() => consumeUserRequest(dir, 'sess-1')).toThrow(UserRequestError);
    expect(readFileSync(path, 'utf8')).toBe(old);
  });

  it('a damaged store grants no mark and is not overwritten', () => {
    const dir = plainDir('alpha');
    registerProject(dir);
    const path = userRequestStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = '{"schemaVersion":1,"requests":[{"storageKey":';
    writeFileSync(path, damaged);

    expect(() => consumeUserRequest(dir, 'sess-1')).toThrow(UserRequestError);
    expect(() => recordUserRequest(dir, 'sess-1', MARK)).toThrow(UserRequestError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });

  it.skipIf(process.platform === 'win32')('writes the store with mode 0600', () => {
    recordUserRequest(plainDir('alpha'), 'sess-1', MARK);

    expect(statSync(userRequestStorePath()).mode & 0o777).toBe(0o600);
  });

  it('keeps every mark when marks are made in parallel processes', async () => {
    const dir = plainDir('alpha');
    const sessions = ['s1', 's2', 's3', 's4'];

    await Promise.all(sessions.map((session) => recordInChild(dir, session)));

    for (const session of sessions) expect(consumeUserRequest(dir, session)).toBe(true);
  }, SLOW);
});

describe('library marks of a directory in no project', () => {
  it('makes a library mark for a remember request, consumes it once, and stores no prompt text', () => {
    expect(recordLibraryRequest('sess-1', 'omc: remember\nsecret decision text')).toBe(true);
    expect(readFileSync(userRequestStorePath(), 'utf8')).not.toContain('secret decision text');

    expect(consumeLibraryRequest('sess-1')).toBe(true);
    expect(consumeLibraryRequest('sess-1')).toBe(false);
  });

  it('a library mark is not seen by another session', () => {
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);

    expect(consumeLibraryRequest('sess-2')).toBe(false);
    expect(consumeLibraryRequest('sess-1')).toBe(true);
  });

  it('a library mark is not seen by a project in the same session', () => {
    const dir = plainDir('alpha');
    registerProject(dir);
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);

    expect(consumeUserRequest(dir, 'sess-1')).toBe(false);
    expect(consumeLibraryRequest('sess-1')).toBe(true);
  });

  it('a project mark is not seen by the library in the same session', () => {
    const dir = plainDir('alpha');
    expect(recordUserRequest(dir, 'sess-1', MARK)).toBe(true);

    expect(consumeLibraryRequest('sess-1')).toBe(false);
    expect(consumeUserRequest(dir, 'sess-1')).toBe(true);
  });

  it('a second library mark in the same session replaces the first', () => {
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);

    expect(consumeLibraryRequest('sess-1')).toBe(true);
    expect(consumeLibraryRequest('sess-1')).toBe(false);
  });

  it('a prompt that is not a request ends the library mark of its session only', () => {
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);
    expect(recordLibraryRequest('sess-2', MARK)).toBe(true);

    expect(recordLibraryRequest('sess-1', 'deploy tylko w czwartek')).toBe(false);

    expect(consumeLibraryRequest('sess-1')).toBe(false);
    expect(consumeLibraryRequest('sess-2')).toBe(true);
  });

  it('a prompt that is not a request writes no store when there is no library mark', () => {
    expect(recordLibraryRequest('sess-1', 'deploy tylko w czwartek')).toBe(false);
    expect(existsSync(userRequestStorePath())).toBe(false);
  });

  it('makes no library mark and writes no store without a valid session identifier', () => {
    expect(recordLibraryRequest(undefined, MARK)).toBe(false);
    expect(recordLibraryRequest('', MARK)).toBe(false);
    expect(recordLibraryRequest('../escape', MARK)).toBe(false);
    expect(consumeLibraryRequest(undefined)).toBe(false);
    expect(existsSync(userRequestStorePath())).toBe(false);
  });

  it('a library mark is still valid twenty-nine minutes after it was made', () => {
    const start = Date.parse('2026-12-31T10:00:00Z');
    const now = vi.spyOn(Date, 'now');

    now.mockReturnValue(start);
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);

    now.mockReturnValue(start + THIRTY_MINUTES_MS - 60_000);
    expect(consumeLibraryRequest('sess-1')).toBe(true);
  });

  it('a library mark expires after thirty minutes and is not consumed', () => {
    const start = Date.parse('2026-12-31T10:00:00Z');
    const now = vi.spyOn(Date, 'now');

    now.mockReturnValue(start);
    expect(recordLibraryRequest('sess-1', MARK)).toBe(true);

    now.mockReturnValue(start + THIRTY_MINUTES_MS);
    expect(consumeLibraryRequest('sess-1')).toBe(false);
  });

  it('a damaged store grants no library mark and is not overwritten', () => {
    const path = userRequestStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = '{"schemaVersion":1,"requests":[{"storageKey":';
    writeFileSync(path, damaged);

    expect(() => consumeLibraryRequest('sess-1')).toThrow(UserRequestError);
    expect(() => recordLibraryRequest('sess-1', MARK)).toThrow(UserRequestError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });
});
