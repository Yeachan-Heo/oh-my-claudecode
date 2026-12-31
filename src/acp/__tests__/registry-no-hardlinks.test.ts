/**
 * The claim of a session turn on a file system without hard links (exFAT, network shares): linkSync fails with the errno codes of such a
 * file system, and the claim is then created with flag wx. A live owner still blocks the claim, and any other link error still fails.
 */
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { claimSessionTurn } from '../registry.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, linkSync: vi.fn(actual.linkSync) };
});

const actualLinkSync = (await vi.importActual<typeof import('node:fs')>('node:fs')).linkSync;
const ID = 'acp-nohard-1';

describe('session turn claim without hard links', () => {
  let cwd = '';
  let dir = '';
  let claim = '';
  const stateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-acp-nohard-'));
    // Its own state root, so no test shares the state of the home directory.
    process.env.OMC_STATE_DIR = join(cwd, 'state-root');
    mkdirSync(getOmcRoot(cwd), { recursive: true });
    dir = join(getOmcRoot(cwd), 'state', 'acp');
    claim = join(dir, `${ID}.claim`);
  });

  afterEach(() => {
    vi.mocked(linkSync).mockImplementation(actualLinkSync);
    if (stateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = stateDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Every hard link fails with this errno code, as on a file system without hard links. */
  function linksFailWith(code: string): void {
    vi.mocked(linkSync).mockImplementation(() => {
      throw Object.assign(new Error(`${code}: hard links are not supported`), { code });
    });
  }

  it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'EISDIR'])(
    'holds a free session with its owner in the claim when links fail with %s, and leaves no file behind when released',
    (code) => {
      linksFailWith(code);

      const release = claimSessionTurn(cwd, ID);

      expect(JSON.parse(readFileSync(claim, 'utf8'))).toEqual({
        pid: process.pid,
        startedAt: getProcessStartIdentitySync(process.pid),
      });
      expect(readdirSync(dir)).toEqual([`${ID}.claim`]);
      release();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('refuses a second claim while the first is held, and leaves only the first claim behind', () => {
    linksFailWith('EPERM');
    const release = claimSessionTurn(cwd, ID);
    try {
      expect(() => claimSessionTurn(cwd, ID)).toThrow('ACP_SESSION_BUSY');
      expect(readdirSync(dir)).toEqual([`${ID}.claim`]);
    } finally {
      release();
    }
  });

  it('still fails on a link error that is not a missing hard link', () => {
    linksFailWith('EIO');

    expect(() => claimSessionTurn(cwd, ID)).toThrow('EIO');
    expect(readdirSync(dir)).toEqual([]);
  });
});
