import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { evaluateReadBudget, skeletonMayShow } from '../../scripts/lib/read-budget-preflight.mjs';

type Evaluation = {
  decision: 'warn' | 'block';
  reason: string;
  path: string;
  lineCount: number;
  byteSize: number;
  trigger: 'bytes' | 'lines';
} | null;

describe('read budget preflight: binaries, pages, remedy order, byte budget (issue #4062)', () => {
  let cwd: string;
  let stateDir: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-read-budget-'));
    stateDir = join(cwd, '.state');
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function evaluate(toolInput: Record<string, unknown>, config?: Record<string, unknown>): Evaluation {
    return evaluateReadBudget({
      toolName: 'Read',
      toolInput,
      stateDir,
      env: {},
      loadOmcConfig: () => ({ context: { readBudget: { mode: 'deny', ...(config || {}) } } }),
      cwd,
    }) as Evaluation;
  }

  function writeLines(name: string, lines: number): string {
    const filePath = join(cwd, name);
    writeFileSync(filePath, `${Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n')}\n`);
    return filePath;
  }

  it('keeps the warned map as plain keys: a state file with __proto__, constructor, toString or hasOwnProperty keeps them and records the new warning', () => {
    const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort();
    const big = writeLines('big-plain.ts', 4000);
    const now = Math.floor(Date.now() / 1000);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'read-budget-warnings.json'), `{"warned":{"__proto__":${now},"constructor":${now},"toString":${now},"hasOwnProperty":${now}}}`);
    // mode deny blocks at once and never reads the warned map, so the warn-then-deny mode is the one under test.
    const config = { mode: 'warn-then-deny', maxBytes: 1_000_000, maxLines: 100 };

    expect(evaluate({ file_path: big }, config)?.decision).toBe('warn');
    const saved = JSON.parse(readFileSync(join(stateDir, 'read-budget-warnings.json'), 'utf-8'));
    const keys = Object.keys(saved.warned);
    expect(keys).toHaveLength(5);
    expect(keys).toEqual(expect.arrayContaining(['__proto__', 'constructor', 'toString', 'hasOwnProperty']));
    // The recorded path is read back as a warning already given: the second full read is denied.
    expect(evaluate({ file_path: big }, config)?.decision).toBe('block');
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(protoBefore);
  });

  it('skips a binary by extension instead of decoding it as UTF-8', () => {
    const pngPath = join(cwd, 'screenshot.png');
    // PNG magic + enough bytes to blow past both budgets.
    writeFileSync(pngPath, Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(200_000, 0xff),
    ]));

    expect(evaluate({ file_path: pngPath }, { maxBytes: 1000, maxLines: 1 })).toBeNull();
  });

  it('skips a text-named file that is actually binary via the NUL sniff', () => {
    const disguised = join(cwd, 'payload.txt');
    writeFileSync(disguised, Buffer.concat([
      Buffer.from('header\n'),
      Buffer.alloc(100_000, 0x00),
    ]));

    expect(evaluate({ file_path: disguised }, { maxBytes: 1000, maxLines: 1 })).toBeNull();
  });

  it('still gates a large text file that has no NUL bytes', () => {
    const big = writeLines('big.ts', 4000);

    const result = evaluate({ file_path: big }, { maxBytes: 1_000_000, maxLines: 100 });

    expect(result?.decision).toBe('block');
    expect(result?.trigger).toBe('lines');
    expect(result?.reason).toContain('4000 lines');
  });

  it('treats `pages` as a targeted range so a required PDF page read is not denied', () => {
    // A real PDF byte payload is not needed: `pages` short-circuits before any
    // file measurement, which is exactly the contract under test.
    const pdf = join(cwd, 'spec.pdf');
    writeFileSync(pdf, Buffer.alloc(200_000, 0x41));

    expect(evaluate({ file_path: pdf, pages: [1, 2] }, { maxBytes: 1000 })).toBeNull();
    expect(evaluate({ file_path: pdf, pages: '3-5' }, { maxBytes: 1000 })).toBeNull();
    expect(evaluate({ file_path: pdf, pages: 4 }, { maxBytes: 1000 })).toBeNull();
    expect(evaluate({ file_path: pdf, pages: [] }, { maxBytes: 1000 })).toBeNull(); // PDF is binary anyway
  });

  it('fires on bytes when the line count is under budget', () => {
    // 200 very long lines: far under any line budget, far over the byte budget.
    const dense = join(cwd, 'dense.json');
    writeFileSync(dense, `${Array.from({ length: 200 }, () => 'x'.repeat(500)).join('\n')}\n`);

    const result = evaluate({ file_path: dense }, { maxLines: 1500, maxBytes: 45000 });

    expect(result?.decision).toBe('block');
    expect(result?.trigger).toBe('bytes');
    expect(result?.reason).toContain('bytes (budget 45000)');
    // The byte path never decodes the file, so it must not invent a line count.
    expect(result?.reason).not.toContain('lines (budget');
  });

  it('honours an explicit maxBytes over the default', () => {
    const file = writeLines('medium.ts', 100);

    expect(evaluate({ file_path: file }, { maxBytes: 10, maxLines: 1500 })?.trigger).toBe('bytes');
    expect(evaluate({ file_path: file }, { maxBytes: 10_000_000, maxLines: 1500 })).toBeNull();
  });

  it('honours OMC_READ_BUDGET_MAX_BYTES for one-off runs', () => {
    const file = writeLines('env.ts', 100);

    const result = evaluateReadBudget({
      toolName: 'Read',
      toolInput: { file_path: file },
      stateDir,
      env: { OMC_READ_BUDGET_MAX_BYTES: '10' },
      loadOmcConfig: () => ({ context: { readBudget: { mode: 'deny' } } }),
      cwd,
    }) as Evaluation;

    expect(result?.decision).toBe('block');
    expect(result?.trigger).toBe('bytes');
  });

  it('honours OMC_READ_BUDGET_MAX_LINES for one-off runs', () => {
    const file = writeLines('env-lines-valid.ts', 100);

    const result = evaluateReadBudget({
      toolName: 'Read',
      toolInput: { file_path: file },
      stateDir,
      env: { OMC_READ_BUDGET_MAX_LINES: '50' },
      loadOmcConfig: () => ({ context: { readBudget: { mode: 'deny', maxBytes: 10_000_000 } } }),
      cwd,
    }) as Evaluation;

    expect(result?.decision).toBe('block');
    expect(result?.trigger).toBe('lines');
  });

  it('falls back when OMC_READ_BUDGET_MAX_BYTES has a malformed suffix', () => {
    const file = writeLines('env-bytes.ts', 100);

    const result = evaluateReadBudget({
      toolName: 'Read',
      toolInput: { file_path: file },
      stateDir,
      env: { OMC_READ_BUDGET_MAX_BYTES: '10kb' },
      loadOmcConfig: () => ({ context: { readBudget: { mode: 'deny', maxBytes: 10_000_000 } } }),
      cwd,
    }) as Evaluation;

    expect(result).toBeNull();
  });

  it('falls back when OMC_READ_BUDGET_MAX_LINES has a malformed suffix', () => {
    const file = writeLines('env-lines.ts', 100);

    const result = evaluateReadBudget({
      toolName: 'Read',
      toolInput: { file_path: file },
      stateDir,
      env: { OMC_READ_BUDGET_MAX_LINES: '50junk' },
      loadOmcConfig: () => ({
        context: { readBudget: { mode: 'deny', maxLines: 1_000, maxBytes: 10_000_000 } },
      }),
      cwd,
    }) as Evaluation;

    expect(result).toBeNull();
  });

  it('leads the remedy with a bounded re-read and demotes the structural tools', () => {
    const big = writeLines('ordered.ts', 4000);

    const reason = String(evaluate({ file_path: big }, { maxLines: 100, maxBytes: 1_000_000 })?.reason);

    expect(reason).toContain('`offset`/`limit`');
    expect(reason.indexOf('`offset`/`limit`')).toBeLessThan(reason.indexOf('lsp_document_symbols'));
    expect(reason.indexOf('subagent')).toBeLessThan(reason.indexOf('lsp_document_symbols'));
  });
});

describe('skeletonMayShow: which Read rules stop a skeleton', () => {
  let root: string;
  let env: Record<string, string>;
  let outside: string | null;

  const configDir = () => join(root, 'config');
  const bigFile = () => join(root, 'src', 'big.ts');
  function writeSettings(dir: string, body: unknown): void {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), typeof body === 'string' ? body : JSON.stringify(body));
  }
  const mayShow = (file: string, cwd: string, extra: Record<string, string> = {}) =>
    skeletonMayShow(file, cwd, configDir(), { ...env, ...extra });
  // Real git repositories for the work tree cases; every one is removed after its test.
  const scratch: string[] = [];
  function scratchDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    scratch.push(dir);
    return dir;
  }
  function git(cwd: string, ...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore' });
  }
  // A superproject with one submodule `sub`; returns the submodule checkout.
  function makeSubmodule(): string {
    const source = scratchDir('omc-skeleton-submodule-src-');
    git(source, 'init', '-q');
    git(source, 'commit', '-q', '--allow-empty', '-m', 'init');
    const superproject = scratchDir('omc-skeleton-super-');
    git(superproject, 'init', '-q');
    git(superproject, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(superproject, 'submodule', 'add', '-q', source, 'sub');
    return join(superproject, 'sub');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skeleton-rules-'));
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, 'src'));
    writeFileSync(bigFile(), 'export const a = 1;\n');
    env = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed.json'), CLAUDE_PROJECT_DIR: '' };
    outside = null;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (outside) rmSync(outside, { recursive: true, force: true });
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('gives a skeleton for a file that no rule covers', () => {
    expect(mayShow(bigFile(), root)).toBe(true);
  });

  it('refuses the skeleton when a root settings rule covers the file and the session works in a subdirectory', () => {
    writeSettings(root, { permissions: { deny: ['Read(src/big.ts)'] } });
    expect(mayShow(bigFile(), join(root, 'src'))).toBe(false);
  });

  it('refuses the skeleton for an ask rule of the project settings', () => {
    writeSettings(root, { permissions: { ask: ['Read(big.ts)'] } });
    expect(mayShow(bigFile(), root)).toBe(false);
  });

  it('refuses the skeleton for a rule of the user settings', () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(big.ts)'] } }));
    expect(mayShow(bigFile(), root)).toBe(false);
  });

  it('refuses the skeleton while an organization policy source exists, whatever it holds, and gives it back when none is left', () => {
    mkdirSync(join(configDir(), 'state'), { recursive: true });
    writeFileSync(join(configDir(), 'remote-settings.json'), '{}');
    expect(mayShow(bigFile(), root)).toBe(false);
    rmSync(join(configDir(), 'remote-settings.json'));
    writeFileSync(join(configDir(), 'state', 'hybrid-settings.json'), '{}');
    expect(mayShow(bigFile(), root)).toBe(false);
    rmSync(join(configDir(), 'state'), { recursive: true, force: true });
    writeFileSync(join(root, 'managed.json'), '{}');
    expect(mayShow(bigFile(), root)).toBe(false);
    rmSync(join(root, 'managed.json'));
    expect(mayShow(bigFile(), root, { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(root, 'policy') })).toBe(false);
    expect(mayShow(bigFile(), root)).toBe(true);
  });

  it('refuses the skeleton when a settings file cannot be parsed', () => {
    writeSettings(root, '{ "permissions": ');
    expect(mayShow(bigFile(), root)).toBe(false);
  });

  it('refuses the skeleton for a symbolic link to a file outside the work tree', () => {
    outside = mkdtempSync(join(tmpdir(), 'omc-skeleton-outside-'));
    const target = join(outside, 'target.ts');
    writeFileSync(target, 'export const b = 2;\n');
    symlinkSync(target, join(root, 'link.ts'));
    expect(mayShow(join(root, 'link.ts'), root)).toBe(false);
  });

  it('refuses the skeleton when the working directory is a symbolic link from outside the work tree into a subdirectory of it', () => {
    outside = mkdtempSync(join(tmpdir(), 'omc-skeleton-outside-'));
    symlinkSync(join(root, 'src'), join(outside, 'link'), 'dir');
    writeSettings(root, { permissions: { deny: ['Read(src/big.ts)'] } });
    expect(mayShow(bigFile(), join(outside, 'link'))).toBe(false);
  });

  it('refuses the skeleton when a linked work tree cannot name its main checkout', () => {
    rmSync(join(root, '.git'), { recursive: true, force: true });
    writeFileSync(join(root, '.git'), 'gitdir: /nonexistent-omc-skeleton/.git/worktrees/x\n');
    expect(mayShow(bigFile(), root)).toBe(false);
  });

  it('gives a skeleton for a file of a submodule that no rule covers, and the rules of the submodule itself still refuse it', () => {
    const sub = makeSubmodule();
    mkdirSync(join(sub, 'src'));
    writeFileSync(join(sub, 'src', 'big.ts'), 'export const d = 4;\n');
    expect(mayShow(join(sub, 'src', 'big.ts'), sub)).toBe(true);
    writeSettings(sub, { permissions: { deny: ['Read(src/big.ts)'] } });
    expect(mayShow(join(sub, 'src', 'big.ts'), sub)).toBe(false);
  });

  it('refuses the skeleton in a linked work tree of a submodule, whose shared git directory names no main checkout', () => {
    const sub = makeSubmodule();
    const linked = join(scratchDir('omc-skeleton-submodule-wt-'), 'wt');
    git(sub, 'worktree', 'add', '-q', '-b', 'omc-skeleton', linked);
    mkdirSync(join(linked, 'src'));
    writeFileSync(join(linked, 'src', 'big.ts'), 'export const e = 5;\n');
    expect(mayShow(join(linked, 'src', 'big.ts'), linked)).toBe(false);
  });

  it('refuses the skeleton for a rule of the local settings of the main checkout seen from a linked work tree', () => {
    const repo = scratchDir('omc-skeleton-main-');
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const linked = join(scratchDir('omc-skeleton-linked-'), 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'omc-skeleton', linked);
    mkdirSync(join(linked, 'src'));
    writeFileSync(join(linked, 'src', 'big.ts'), 'export const f = 6;\n');
    expect(mayShow(join(linked, 'src', 'big.ts'), linked)).toBe(true);
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(src/big.ts)'] } }));
    expect(mayShow(join(linked, 'src', 'big.ts'), linked)).toBe(false);
  });

  it('counts the project settings of CLAUDE_PROJECT_DIR when it differs from the working directory', () => {
    const project = join(root, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    writeSettings(project, { permissions: { deny: ['Read(big.ts)'] } });
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'big.ts'), 'export const c = 3;\n');
    expect(mayShow(join(work, 'big.ts'), work)).toBe(true);
    expect(mayShow(join(work, 'big.ts'), work, { CLAUDE_PROJECT_DIR: project })).toBe(false);
  });
});
