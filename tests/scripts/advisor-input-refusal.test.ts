import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const requireCjs = createRequire(import.meta.url);
const { writeRefusal, verifyPath } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-input.cjs')) as {
  writeRefusal: (raw: string, rel: string, env?: NodeJS.ProcessEnv) => string | null;
  verifyPath: (raw: string, base: string, options: { realpathFn?: (p: string) => string; env?: NodeJS.ProcessEnv }) => { refusal?: string; real?: string };
};

describe('advisor input: the name rules of a write', () => {
  it.each(['.git./hooks/pre-commit', '.claude./settings.json', '.omc./state.json', '.Git /hooks/x', '.GIT/hooks/x'])(
    'refuses %s: a trailing dot or space names the same directory on Windows',
    (path) => {
      expect(writeRefusal(path, path)).toMatch(/component/);
    },
  );

  it.each(['.env.', 'certs/key.pem.', 'id_rsa. '])('refuses the key file %s with a trailing dot or space', (path) => {
    expect(writeRefusal(path, path)).toMatch(/key file/);
  });

  it('refuses the key names and forbidden components in any letter case on every platform', () => {
    expect(writeRefusal('.ENV', '.ENV')).toMatch(/key file/);
    expect(writeRefusal('certs/Root.PEM', 'certs/Root.PEM')).toMatch(/key file/);
    expect(writeRefusal('ID_RSA', 'ID_RSA')).toMatch(/key file/);
    expect(writeRefusal('.Git/config', '.Git/config')).toMatch(/component/);
  });

  it.each(['GIT~1/hooks/pre-commit', 'CLAUDE~1/settings.json', '.env::$DATA', 'certs/key.pem::$DATA', '.git::$INDEX_ALLOCATION'])(
    'refuses %s: a short 8.3 name or an alternate data stream of a protected file on Windows',
    (path) => {
      expect(writeRefusal(path, path)).not.toBeNull();
    },
  );

  it('allows an ordinary path', () => {
    expect(writeRefusal('src/a.ts', 'src/a.ts')).toBeNull();
    expect(writeRefusal('docs/git.md', 'docs/git.md')).toBeNull();
  });

  it('refuses a named file with a trailing dot after its real path resolves, through verifyPath too', () => {
    const verdict = verifyPath('.omc./x.json', '/repo', { realpathFn: (p) => p });

    expect(verdict.refusal).toMatch(/component/);
  });
});
