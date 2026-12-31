/**
 * Registry of per-command output filters (scripts/lib/command-filters/index.mjs). A filter is chosen by the command text;
 * a compound or piped command, a command starting with `rtk `, and an unknown command get no filter. Every registered
 * filter must cut at least 20% on each of its fixtures. The fixtures are synthetic, written in the output format of each
 * tool, and the acceptance examples below build their input in the test.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import { commandFilters, filterFor, registerCommandFilter, runCommandFilter } from '../../scripts/lib/command-filters/index.mjs';

const FIXTURES = new URL('./fixtures/command-output/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES), 'utf8');
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

const COMMANDS: Array<[string, string]> = [
  ['git status', 'git-status'],
  ['git log -20', 'git-log'],
  ['git diff HEAD~1', 'git-diff'],
  ['git show abc1234', 'git-diff'],
  ['gh pr checks 12', 'gh-pr-checks'],
  ['cargo test -p core', 'cargo'],
  ['cargo clippy --all-targets', 'cargo'],
  ['npx vitest run src/a.test.ts', 'js-test'],
  ['npx jest', 'js-test'],
  ['go test ./...', 'go-test'],
  ['pnpm install', 'pkg-install'],
  ['npm install --save-dev vitest', 'pkg-install'],
  ['pytest -q', 'pytest'],
  ['docker ps', 'docker-ps'],
  ['docker images', 'docker-images'],
  ['kubectl get pods -n web', 'kubectl-get'],
  ['make test', 'make'],
  ['find src -name "*.ts"', 'find'],
  ['cd /repo && git status 2>&1', 'git-status'],
];

describe('filterFor: the choice by command text', () => {
  it.each(COMMANDS)('chooses a filter for %s', (command, id) => {
    expect(filterFor(command)?.id).toBe(id);
  });

  it.each([
    'git status | tail -3',
    'git status && echo ok',
    'git status; ls',
    'echo $(git status)',
    'git show HEAD:docs/guide.md',
    'git show --word-diff HEAD',
    'git status --porcelain',
    'git status -sb',
    'git log --format=%H -3',
    'rtk git status',
    'git push origin main',
    'cat notes.txt',
    '',
  ])('chooses no filter for %j', (command) => {
    expect(filterFor(command)).toBeNull();
  });

  it('returns the id and the apply function of the filter', () => {
    const filter = filterFor('git status');
    expect(typeof filter.apply).toBe('function');
  });
});

describe('registerCommandFilter: the API checks its input', () => {
  const valid = { id: 'x-valid', match: /^x /, apply: (text: string) => text, fixtures: [] };

  it.each([
    ['a missing id', { ...valid, id: '' }],
    ['a match that is not a RegExp', { ...valid, match: 'x' }],
    ['an apply that is not a function', { ...valid, apply: null }],
    ['an id registered already', { ...valid, id: 'git-status' }],
  ])('throws on %s', (_name, filter) => {
    expect(() => registerCommandFilter(filter)).toThrow();
  });

  it('keeps the registry unchanged after a refused filter', () => {
    expect(commandFilters().map((filter: { id: string }) => filter.id)).not.toContain('x-valid');
  });
});

describe('every registered filter', () => {
  it('has a unique id and at least one fixture', () => {
    const ids = commandFilters().map((filter: { id: string }) => filter.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const filter of commandFilters()) expect(filter.fixtures.length, filter.id).toBeGreaterThan(0);
  });

  for (const filter of commandFilters() as Array<{ id: string; fixtures: Array<{ file: string; command: string }> }>) {
    describe(filter.id, () => {
      for (const { file, command } of filter.fixtures) {
        it(`chooses its own filter for ${command} and cuts at least 20% on ${file}`, () => {
          const text = fixture(file);
          const chosen = filterFor(command);
          expect(chosen?.id).toBe(filter.id);

          const out = chosen.apply(text);
          expect(out.length).toBeGreaterThan(0);
          expect(bytes(out)).toBeLessThanOrEqual(bytes(text) * 0.8);
        });
      }
    });
  }
});

describe('git status with 40 changed and untracked files', () => {
  const longStatus = () => {
    const modified = Array.from({ length: 20 }, (_, i) => `src/module${i % 4}/file-${i}.ts`);
    const untracked = Array.from({ length: 20 }, (_, i) => `notes/week-${i}.md`);
    return [
      'On branch main',
      "Your branch is up to date with 'origin/main'.",
      '',
      'Changes not staged for commit:',
      '  (use "git add <file>..." to update what will be committed)',
      '  (use "git restore <file>..." to discard changes in working directory)',
      ...modified.map((path) => `\tmodified:   ${path}`),
      '',
      'Untracked files:',
      '  (use "git add <file>..." to include in what will be committed)',
      ...untracked.map((path) => `\t${path}`),
      '',
      'no changes added to commit (use "git add" and/or "git commit -a")',
      '',
    ].join('\n');
  };

  it('groups the output by directory, keeps every name, and stays under 55% of the input', () => {
    const text = longStatus();
    const out = filterFor('git status').apply(text);

    for (let i = 0; i < 20; i++) {
      expect(out).toContain(`file-${i}.ts`);
      expect(out).toContain(`week-${i}.md`);
    }
    expect(out).toContain('src/module0/: ');
    expect(out).toContain('notes/: ');
    expect(bytes(out)).toBeLessThanOrEqual(bytes(text) * 0.55);
  });

  it('leaves a clean working tree as it is', () => {
    const clean = 'On branch main\nnothing to commit, working tree clean\n';
    expect(filterFor('git status').apply(clean)).toBe(clean);
  });
});

describe('git status keeps staged and unstaged changes apart', () => {
  it('labels each long-format entry with its section', () => {
    const text = [
      'On branch main',
      '',
      'Changes to be committed:',
      '  (use "git restore --staged <file>..." to unstage)',
      '\tmodified:   staged/a.ts',
      '\tnew file:   staged/b.ts',
      '',
      'Changes not staged for commit:',
      '  (use "git add <file>..." to update what will be committed)',
      '\tmodified:   unstaged/c.ts',
      '',
    ].join('\n');
    const out = filterFor('git status').apply(text);

    expect(out).toContain('staged modified (1):\nstaged/: a.ts');
    expect(out).toContain('staged new file (1):\nstaged/: b.ts');
    expect(out).toContain('unstaged modified (1):\nunstaged/: c.ts');
  });

  it('gives every unmerged code its own label, and the long Unmerged paths block too', () => {
    const short = ['UU src/c.ts', 'AA src/d.ts', 'DD src/e.ts', 'AU src/f.ts', 'UD src/g.ts', 'UA src/h.ts', 'DU src/i.ts', '!! build/', ''].join('\n');
    const shortOut = filterFor('git status').apply(short);

    expect(shortOut).toContain('unmerged (7):');
    expect(shortOut).toContain('!! (1):');
    expect(shortOut).not.toContain('staged');
    expect(shortOut).not.toContain('unstaged');

    const long = [
      'On branch main',
      'You have unmerged paths.',
      '',
      'Unmerged paths:',
      '  (use "git add <file>..." to mark resolution)',
      '\tboth modified:   src/c.ts',
      '',
    ].join('\n');
    expect(filterFor('git status').apply(long)).toContain('unmerged (1):\nsrc/: c.ts');
  });

  it('keeps both halves of a short-format code (AM, MM) and the untracked label', () => {
    const text = [' M unstaged/a.ts', 'M  staged/b.ts', 'AM both/c.ts', 'MM both/d.ts', '?? new/e.ts', ''].join('\n');
    const out = filterFor('git status').apply(text);

    expect(out).toContain('unstaged modified (3):\nunstaged/: a.ts\nboth/: c.ts d.ts');
    expect(out).toContain('staged modified (2):\nstaged/: b.ts\nboth/: d.ts');
    expect(out).toContain('staged new file (1):\nboth/: c.ts');
    expect(out).toContain('untracked (1):\nnew/: e.ts');
  });
});

describe('kubectl get: only the default pod table is cut', () => {
  const pods = fixture('kubectl-get.txt');

  it('still cuts the default pod table to NAME, READY, STATUS and RESTARTS', () => {
    const out = filterFor('kubectl get pods -n web').apply(pods);
    expect(out.split('\n')[0]).toBe('NAME  READY  STATUS  RESTARTS  AGE');
  });

  it.each([
    [
      'kubectl get pods -A',
      [
        'NAMESPACE   NAME             READY   STATUS    RESTARTS   AGE',
        'staging     api-6f9d7c8b5    1/1     Running   0          3d',
        'prod        api-6f9d7c8b5    1/1     Running   0          3d',
        '',
      ].join('\n'),
    ],
    [
      'kubectl get pods -o wide',
      [
        'NAME           READY   STATUS    RESTARTS   AGE   IP           NODE     NOMINATED NODE   READINESS GATES',
        'omc-api-1      1/1     Running   0          3d    10.42.0.12   node-a   <none>           <none>',
        '',
      ].join('\n'),
    ],
    [
      'kubectl get svc',
      [
        'NAME            TYPE        CLUSTER-IP   EXTERNAL-IP   PORT(S)   AGE',
        'omc-api         ClusterIP   10.0.0.5     <none>        80/TCP    3d',
        '',
      ].join('\n'),
    ],
    [
      'kubectl get deploy',
      ['NAME        READY   UP-TO-DATE   AVAILABLE   AGE', 'omc-api     3/3     3            3           3d', ''].join('\n'),
    ],
    [
      'kubectl get all -n web',
      [
        'NAME                         READY   STATUS    RESTARTS   AGE',
        'pod/omc-api-1               1/1     Running   0          3d',
        '',
        'NAME              TYPE        CLUSTER-IP   EXTERNAL-IP   PORT(S)   AGE',
        'service/omc-api   ClusterIP   10.0.0.5     <none>        80/TCP    3d',
        '',
      ].join('\n'),
    ],
  ])('passes the output of %s through unchanged', (command, text) => {
    expect(filterFor(command).apply(text)).toBe(text);
  });
});

describe('git log keeps the diff, the stat and the names that were asked for', () => {
  const header = [
    'commit 1111111111111111111111111111111111111111',
    'Author: Ada Example <ada@example.com>',
    'Date:   Thu Dec 17 18:02:11 2026 +0100',
    '',
    '    fix: keep the value',
    '',
    '    Body line that goes.',
    '',
  ];

  it('keeps the message body of the default format, with the hash, author and date on the first line', () => {
    expect(filterFor('git log -1').apply(header.join('\n'))).toBe('1111111 Ada Example, Thu Dec 17 18:02:11 2026 +0100\n    fix: keep the value\n\n    Body line that goes.');
  });

  it('keeps the patch of git log -p', () => {
    const text = [
      ...header,
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old value',
      '+new value',
      '',
    ].join('\n');
    const out = filterFor('git log -p -1 -- src/a.ts').apply(text);

    expect(out).toContain('1111111 Ada Example, Thu Dec 17 18:02:11 2026 +0100');
    expect(out).toContain('+new value');
    expect(out).toContain('Body line that goes.');
  });

  it('keeps the stat of git log --stat', () => {
    const text = [...header, ' src/a.ts | 2 +-', ' 1 file changed, 1 insertion(+), 1 deletion(-)', ''].join('\n');
    const out = filterFor('git log --stat -1').apply(text);

    expect(out).toContain(' src/a.ts | 2 +-');
    expect(out).toContain(' 1 file changed');
  });

  it('keeps the message of a second commit that follows a patch', () => {
    const second = [
      'commit 2222222222222222222222222222222222222222',
      'Author: Bob Example <bob@example.com>',
      'Date:   Fri Dec 18 09:00:00 2026 +0100',
      '',
      '    chore: second change',
      '',
      '    Second body line.',
      '',
    ];
    const text = [
      ...header,
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old value',
      '+new value',
      '',
      ...second,
    ].join('\n');
    const out = filterFor('git log -p -2').apply(text);

    expect(out).toContain('1111111 Ada Example, Thu Dec 17 18:02:11 2026 +0100');
    expect(out).toContain('+new value');
    expect(out).toContain('2222222 Bob Example, Fri Dec 18 09:00:00 2026 +0100');
    expect(out).not.toContain('Author: Bob');
    expect(out).toContain('Second body line.');
  });

  it('keeps the file names of git log --name-only', () => {
    const text = [...header, 'src/a.ts', 'src/b.ts', ''].join('\n');
    expect(filterFor('git log --name-only -1').apply(text)).toContain('src/a.ts\nsrc/b.ts');
  });
});

describe('cargo test with 400 lines and 2 failures', () => {
  const cargoTest = () => {
    const passing = Array.from({ length: 98 }, (_, i) => `test tests::pass_${i} ... ok`);
    return [
      '   Compiling core v0.1.0 (/src/core)',
      '    Finished `test` profile [unoptimized + debuginfo] target(s) in 4.12s',
      '     Running unittests src/lib.rs',
      'running 100 tests',
      ...passing,
      'tests::a ... FAILED',
      'tests::b ... FAILED',
      '',
      'failures:',
      '',
      '---- tests::a stdout ----',
      "thread 'tests::a' panicked at src/lib.rs:10:5:",
      'assertion `left == right` failed',
      '',
      '---- tests::b stdout ----',
      "thread 'tests::b' panicked at src/lib.rs:20:5:",
      'assertion `left == right` failed',
      '',
      'failures:',
      '    tests::a',
      '    tests::b',
      '',
      'test result: FAILED. 98 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.12s',
      '',
    ].join('\n');
  };

  it('keeps both failure blocks and the result line, and drops every "... ok" line', () => {
    const out = filterFor('cargo test').apply(cargoTest());

    expect(out).toContain('---- tests::a stdout ----');
    expect(out).toContain('---- tests::b stdout ----');
    expect(out).toContain('test result: FAILED. 98 passed; 2 failed');
    expect(out).not.toContain('... ok');
  });
});

describe('git show of two commits keeps each message', () => {
  it('does not treat the second commit message as context of the first diff', () => {
    const text = [
      'commit 1111111111111111111111111111111111111111',
      'Author: Ada Example <ada@example.com>',
      'Date:   Thu Dec 17 18:02:11 2026 +0100',
      '',
      '    first message',
      '',
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' keep one',
      '-old value',
      '+new value',
      ' keep two',
      'commit 2222222222222222222222222222222222222222',
      'Author: Bob Example <bob@example.com>',
      'Date:   Fri Dec 18 09:00:00 2026 +0100',
      '',
      '    second message',
      '',
      '    second body line',
      '',
    ].join('\n');
    const out = filterFor('git show abc1234 def5678').apply(text);

    expect(out).toContain('    second message');
    expect(out).toContain('    second body line');
    expect(out).not.toContain('context lines omitted');
  });
});

describe('git status lists ignored files, keeps rebase lines and does not group a rename', () => {
  it('labels the ignored entries and keeps the commit lines of a rebase', () => {
    const text = [
      'On branch main',
      'interactive rebase in progress; onto abc1234',
      'Last commands done (1 command done):',
      '   pick abc1234 first change',
      'Changes to be committed:',
      '  (use "git restore --staged <file>..." to unstage)',
      '\trenamed:    src/a.ts -> b.ts',
      'Ignored files:',
      '  (use "git add -f <file>..." to include in what will be committed)',
      '\tdist/',
      '\tnode_modules/',
      '',
    ].join('\n');
    const out = filterFor('git status')?.apply(text) ?? '';

    expect(out).toContain('ignored (2):');
    expect(out).toContain('dist/');
    expect(out).toContain('node_modules/');
    expect(out).toContain('   pick abc1234 first change');
    expect(out).toContain('src/a.ts -> b.ts');
    expect(out).not.toContain('src/:');
    expect(out).not.toContain('(use ');
  });
});

describe('cargo test keeps panic text that starts like a progress line', () => {
  it('keeps a Running line inside a failure block and cuts the progress lines outside it', () => {
    const text = [
      '   Compiling core v0.1.0 (/src/core)',
      'running 1 test',
      'test tests::migrate ... FAILED',
      '',
      'failures:',
      '',
      '---- tests::migrate stdout ----',
      'Running migration 3 failed',
      "thread 'tests::migrate' panicked at src/lib.rs:4:5:",
      '',
      'failures:',
      '    tests::migrate',
      '',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s',
      '',
    ].join('\n');
    const out = filterFor('cargo test')?.apply(text) ?? '';

    expect(out).toContain('Running migration 3 failed');
    expect(out).toContain('thread \'tests::migrate\' panicked');
    expect(out).not.toContain('Compiling core');
  });
});

describe('cargo test cuts only the ok lines of a block and the progress lines outside it', () => {
  const block = [
    '   Compiling core v0.1.0 (/src/core)',
    '    Finished `test` profile [unoptimized + debuginfo] target(s) in 1.00s',
    '     Running unittests src/lib.rs (target/debug/deps/core-1)',
    '',
    'running 5 tests',
    'test tests::a ... ok',
    'checking license server ... ok',
    'migrate users table ... ok',
    '    Updating balance for account 42: -100',
    '    Finished payment of 500 EUR',
    'test tests::b ... ok',
    'test tests::c ... FAILED',
    'test tests::d ... ignored',
    'test src/lib.rs - doc (line 3) ... ok',
    '',
    'test result: FAILED. 2 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.10s',
    '',
  ].join('\n');

  it('keeps the program lines of a block, the FAILED and ignored lines and the running line', () => {
    const out = filterFor('cargo test')?.apply(block) ?? '';
    const lines = out.split('\n');

    for (const line of [
      'running 5 tests',
      'checking license server ... ok',
      'migrate users table ... ok',
      '    Updating balance for account 42: -100',
      '    Finished payment of 500 EUR',
      'test tests::c ... FAILED',
      'test tests::d ... ignored',
    ]) {
      expect(lines).toContain(line);
    }
    expect(out).not.toContain('test tests::a ... ok');
    expect(out).not.toContain('test src/lib.rs - doc (line 3) ... ok');
    expect(out).not.toContain('Compiling core');
    expect(out).not.toContain('Finished `test`');
    expect(out).not.toContain('Running unittests');
  });

  it('gives no filter to a command with --nocapture or --show-output', () => {
    expect(filterFor('cargo test -- --nocapture')).toBeNull();
    expect(filterFor('cargo test -- --show-output')).toBeNull();
    expect(filterFor('cargo test -- --no-capture')).toBeNull();
    expect(filterFor('cargo test -p core -- --nocapture --test-threads=1')).toBeNull();
    expect(filterFor('cargo test')?.id).toBe('cargo');
  });

  it('passes the text unchanged when a block is not closed or a result line has no block', () => {
    const broken = ['running 2 tests', 'test tests::a ... ok', '   Compiling b v1.0.0', ''].join('\n');
    const orphan = ['test tests::a ... ok', 'test result: ok. 1 passed; 0 failed', ''].join('\n');

    expect(filterFor('cargo test')?.apply(broken)).toBe(broken);
    expect(filterFor('cargo test')?.apply(orphan)).toBe(orphan);
  });

  it('cuts a progress line only where the verb ends in column 12', () => {
    const text = [
      '  Compiling b v0.1.0',
      '    Compiling c v0.1.0',
      '   Compiling a v0.1.0',
      '    Finished dev in 1.00s',
      'warning: unused variable',
      '',
    ].join('\n');
    const out = filterFor('cargo build')?.apply(text) ?? '';

    expect(out).toContain('  Compiling b v0.1.0');
    expect(out).toContain('    Compiling c v0.1.0');
    expect(out).not.toContain('Compiling a');
    expect(out).not.toContain('Finished dev');
    expect(out).toContain('warning: unused variable');
  });
});

describe('the error-line guard accepts a cargo progress or passed-test line whose name contains error', () => {
  it('cuts the progress lines of a crate named thiserror and keeps the compiler error', () => {
    const text = [
      ...Array.from({ length: 300 }, (_, i) => `   Compiling thiserror-${i} v1.0.${i} (${'p'.repeat(60)})`),
      'error[E0308]: mismatched types',
      '  --> src/lib.rs:3:9',
      '    Finished dev [unoptimized] target(s) in 3.00s',
      '',
    ].join('\n');
    const out = runCommandFilter('cargo build', text);

    expect(out?.id).toBe('cargo');
    expect(out?.text).toContain('error[E0308]: mismatched types');
    expect(out?.text).not.toContain('Compiling thiserror-');
  });

  it('cuts a passed test named read_errors inside a block, and keeps a failed test and its panic', () => {
    const text = [
      'running 401 tests',
      ...Array.from({ length: 400 }, (_, i) => `test input::input_open_returns_initial_read_errors_${i} ... ok`),
      'test tests::b ... FAILED',
      'failures:',
      '',
      '---- tests::b stdout ----',
      "thread 'tests::b' panicked at src/lib.rs:4:5:",
      '',
      'test result: FAILED. 400 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s',
      '',
    ].join('\n');
    const out = runCommandFilter('cargo test', text);

    expect(out?.id).toBe('cargo');
    expect(out?.text).not.toContain('read_errors_0 ... ok');
    expect(out?.text).toContain('test tests::b ... FAILED');
    expect(out?.text).toContain("thread 'tests::b' panicked");
  });

  it('keeps the four program lines of a cut block, and gives a --no-capture or --nocapture run no cut', () => {
    const program = ['checking license server ... ok', 'migrate users table ... ok', '    Updating balance for account 42: -100', '    Finished payment of 500 EUR'];
    const text = ['running 400 tests', ...Array.from({ length: 400 }, (_, i) => `test tests::${'x'.repeat(40)}_${i} ... ok`), ...program, 'test result: ok. 400 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s', ''].join('\n');

    expect(runCommandFilter('cargo test', text)?.text.split('\n')).toEqual(expect.arrayContaining(program));
    expect(runCommandFilter('cargo test -- --no-capture', text)).toBeNull();
    expect(runCommandFilter('cargo test -- --nocapture', text)).toBeNull();
  });
});

describe('the default set, the refusals and the leading cd', () => {
  it.each([
    'git show HEAD:docs/guide.md',
    'git show --word-diff HEAD',
    'git status --porcelain',
    'git status -sb',
    'git log --format=%H -3',
    'git log --pretty=oneline',
  ])('gives no filter to %s', (command) => {
    expect(filterFor(command)).toBeNull();
  });

  it('takes a leading cd and a trailing 2>&1 off before the choice', () => {
    expect(filterFor('cd /repo && npx vitest run 2>&1')?.id).toBe('js-test');
    expect(filterFor('cd /repo && git status | tail -3')).toBeNull();
  });

  it('runs only the default set when defaultOnly is set', () => {
    const vitest = `${Array.from({ length: 400 }, (_, i) => `✓ src/m-${i}.test.ts (3 tests) ${'x'.repeat(60)}`).join('\n')}\n      Tests  1200 passed (1200)\n`;
    expect(runCommandFilter('npx vitest run', vitest, { defaultOnly: true })).toBeNull();
    expect(runCommandFilter('npx vitest run', vitest)?.id).toBe('js-test');
    const go = `${Array.from({ length: 400 }, (_, i) => `--- PASS: TestCase${i} (0.00s) ${'x'.repeat(60)}`).join('\n')}\nFAIL\texample/pkg\t0.1s\n`;
    expect(runCommandFilter('go test ./...', go, { defaultOnly: true })?.id).toBe('go-test');
  });

  it('leaves a cargo run out of the default set, and cuts it when defaultOnly is not set', () => {
    const cargo = ['running 400 tests', ...Array.from({ length: 400 }, (_, i) => `test tests::${'x'.repeat(40)}_${i} ... ok`), 'test result: ok. 400 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s', ''].join('\n');
    expect(runCommandFilter('cargo test', cargo, { defaultOnly: true })).toBeNull();
    expect(runCommandFilter('cargo test', cargo)?.id).toBe('cargo');
  });

  it('keeps the program output that follows a header line', () => {
    const text = ['=== RUN   TestA', 'shard_test.go:31: retrying', '--- PASS: TestA (0.00s)', ''].join('\n');
    expect(filterFor('go test -v ./...').apply(text)).toBe('=== RUN   TestA\nshard_test.go:31: retrying\n');
  });
});

describe('go test -cover without -v keeps the coverage line of each package', () => {
  it('keeps the ok lines that carry a coverage figure and cuts the ok line of a package without one', () => {
    const text = [
      'ok  \texample.com/a\t0.412s\tcoverage: 80.0% of statements',
      'ok  \texample.com/b\t0.210s\tcoverage: 0.0% of statements',
      'ok  \texample.com/c\t0.100s',
      '',
    ].join('\n');

    expect(filterFor('go test -cover ./...').apply(text)).toBe([
      'ok  \texample.com/a\t0.412s\tcoverage: 80.0% of statements',
      'ok  \texample.com/b\t0.210s\tcoverage: 0.0% of statements',
      '',
    ].join('\n'));
  });
});

describe('find with an action that reads its matches gets no filter', () => {
  it.each([
    'find src -name "*.ts" -exec grep -n import {} +',
    'find . -type f -ls',
    'find . -name x -printf "%p\\n"',
    'find . -name x -print0',
  ])('does not choose a filter for %s', (command) => {
    expect(filterFor(command)).toBeNull();
  });
});

describe('runCommandFilter: the runtime gate', () => {
  it('returns null when a filter leaves nothing, so the model still sees the raw output', () => {
    const passing = `${Array.from({ length: 60 }, (_, i) => `ok      example.com/pkg${i}    0.0${i % 10}s`).join('\n')}\n`;
    expect(runCommandFilter('go test ./...', passing)).toBeNull();
  });

  it('does not filter a result over 4 MiB', () => {
    const big = `${'ok  \tpkg\t0.1s\n'.repeat(350000)}FAIL\tpkg\n`;
    expect(bytes(big)).toBeGreaterThan(4 * 1024 * 1024);
    expect(runCommandFilter('go test ./...', big)).toBeNull();
  });

  it('returns null when the command has no filter', () => {
    expect(runCommandFilter('cat notes.txt', 'x'.repeat(5000))).toBeNull();
  });

  it('returns null when the saving is under 1 KiB and 20%', () => {
    expect(runCommandFilter('git status', 'On branch main\n')).toBeNull();
  });

  it('returns the id and the cut text when the saving passes the gate', () => {
    const text = fixture('git-status.txt').repeat(20);
    const result = runCommandFilter('git status', text);

    expect(result).not.toBeNull();
    expect(result.id).toBe('git-status');
    expect(bytes(result.text)).toBeLessThanOrEqual(bytes(text) * 0.8);
  });
});
