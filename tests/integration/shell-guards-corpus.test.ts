/**
 * Shell guards corpus (tests/fixtures/shell-guards/corpus.json): one set of commands carrying the
 * authored expected subcommand split, the recorded decision of every shell guard, and the split
 * each guard actually produces on this revision.
 *
 * The test re-runs every corpus case through the guards of the current sources and compares with
 * the recorded values, so any behavior change of a guard (a decision or a split) turns the test
 * red before the common-parser work of the follow-up changes lands. Every case of
 * tests/fixtures/shell-checks/cases.txt is part of the corpus except the one that names private
 * host paths: the number of cases counted from the `=== ` headers is compared with the corpus
 * share, so no case can silently drop out.
 *
 * Splits are observed without changing the sources: through the exports of shell-checks.mjs,
 * through source excerpts located by their declared name (never by a line number) for the private
 * parsers of hooks/jev-compaction.mjs, scripts/git-guardrails.mjs and
 * scripts/provider/provider-bash-guard.cjs, and through the git-guardrails script run as a
 * process for its decision. permission-handler rejects multi-command texts before parsing, so its
 * split is not observable and the corpus carries its decision only.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { processPermissionRequest } from '../../src/hooks/permission-handler/index.js';
import type { PermissionRequestInput } from '../../src/hooks/permission-handler/index.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lib: any = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'shell-checks.mjs')).href);
const bashPath: string | null = lib.findBashForSyntax();
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const guard: any = require(join(ROOT, 'scripts', 'provider', 'provider-bash-guard.cjs'));

const guardrailSource = readFileSync(join(ROOT, 'scripts', 'git-guardrails.mjs'), 'utf8');
const jevSource = readFileSync(join(ROOT, 'hooks', 'jev-compaction.mjs'), 'utf8');
const providerExprs = providerSplitExprs(readFileSync(join(ROOT, 'scripts', 'provider', 'provider-bash-guard.cjs'), 'utf8'));

type RecordedCase = {
  id: string;
  source: 'cases-txt' | 'local-quotes-file' | 'review-threads';
  shell: 'bash' | 'powershell';
  command: string;
  expectedSubcommands: string[][];
  decisions: {
    shellChecks?: { win: 'allow' | 'deny'; linux: 'allow' | 'deny' };
    permissionHandler?: { decision: 'allow' | 'none' };
    gitGuardrails?: { exit: number | null; label: string };
    providerBashGuard?: { decision: 'allow' | 'deny' };
  };
  splits: {
    shellChecks: string[][] | null;
    gitGuardrails: string[][] | null;
    providerBashGuard: string[][] | null;
    jevCompaction: string[][];
  };
  compactionSplit: Array<{ words: string[]; redirects: string[]; before: string; after: string }>;
};

const corpus: { meta: any; cases: RecordedCase[] } = JSON.parse(
  readFileSync(join(ROOT, 'tests', 'fixtures', 'shell-guards', 'corpus.json'), 'utf8'),
);

// The cases of tests/fixtures/shell-checks/cases.txt, counted from the `=== ` headers the same way
// tests/integration/shell-checks.test.ts counts them.
function casesTxtCases(): Array<{ id: string; command: string }> {
  const text = readFileSync(join(ROOT, 'tests', 'fixtures', 'shell-checks', 'cases.txt'), 'utf8').replace(/\r\n/g, '\n');
  return text
    .split(/^(?==== )/m)
    .filter((block) => block.startsWith('=== '))
    .map((block) => {
      const newline = block.indexOf('\n');
      const id = block.slice(4, newline).split(' | ')[0].trim();
      return { id, command: block.slice(newline + 1).replace(/\n$/, '') };
    });
}

// The source text of `const NAME = ...;` (up to the line that ends the statement at the start of a
// line) or `function NAME(...) {...}`, the way src/__tests__/jev-routing.test.mjs does it.
function blockOf(source: string, kind: 'const' | 'function', name: string): string {
  const start = source.indexOf(`${kind} ${name}`);
  if (start < 0) throw new Error(`${kind} ${name} not found`);
  if (kind === 'function') {
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i++) {
      if (source[i] === '{') depth++;
      if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error(`unbalanced function ${name}`);
  }
  const end = source.indexOf(';\n', start);
  if (end <= start) throw new Error(`end of ${name} not found`);
  const closing = source.slice(start).search(/\n\};\n/);
  if (source.slice(start, start + 200).includes('= {') && closing > 0) return source.slice(start, start + closing + 3);
  return source.slice(start, end + 1);
}

// hooks/jev-compaction.mjs: the blocks shellCommands needs, extracted by name and run in a fresh context.
const JEV_BLOCKS: Array<['const' | 'function', string]> = [
  ['const', 'SHELL_PREFIXES'],
  ['const', 'OPTION_PREFIXES'],
  ['const', 'ASSIGNMENT'],
  ['const', 'CONSTRUCT_OPEN'],
  ['const', 'ANSI_C_ESCAPES'],
  ['const', 'lineEndsAt'],
  ['const', 'BLANKS_TO_LINE_END'],
  ['const', 'unescaped'],
  ['function', 'commandWord'],
  ['function', 'ansiCEscape'],
  ['function', 'heredocAt'],
  ['function', 'closingParentheses'],
  ['function', 'shellCommands'],
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function jevShellCommands(source: string, command: string, powershell: boolean): any[] {
  const code = [...JEV_BLOCKS.map(([kind, name]) => blockOf(source, kind, name)), 'result = { shellCommands };'].join('\n');
  const context: any = { result: null };
  vm.runInNewContext(code, context);
  return context.result.shellCommands(command, powershell);
}

// scripts/git-guardrails.mjs has no exports and runs main() on import, so the split is observed
// through its three parser functions executed in a fresh context.
function guardrailSplit(source: string, command: string): string[][] {
  const code = [
    blockOf(source, 'function', 'backtickEnd'),
    blockOf(source, 'function', 'commandSubstitutionEnd'),
    blockOf(source, 'function', 'shellCommands'),
    'result = { shellCommands };',
  ].join('\n');
  const context: any = { result: null };
  vm.runInNewContext(code, context);
  return context.result.shellCommands(command);
}

// A `/.../flags` literal that starts right after `needle` in the source, read by walking to the
// first unescaped slash (the literals of provider-bash-guard.cjs hold no unescaped slash).
function literalAfter(source: string, needle: string, from = 0): { literal: string; next: number } {
  const at = source.indexOf(needle, from);
  if (at < 0) throw new Error(`${needle} not found`);
  const open = source.indexOf('/', at + needle.length);
  if (open < 0) throw new Error(`no regex literal after ${needle}`);
  let end = -1;
  for (let i = open + 1; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue; }
    if (source[i] === '/') { end = i; break; }
  }
  if (end < 0) throw new Error(`unterminated regex literal after ${needle}`);
  let flags = '';
  for (let i = end + 1; i < source.length && /[a-z]/.test(source[i]); i++) flags += source[i];
  return { literal: source.slice(open, end + 1 + flags.length), next: end + 1 + flags.length };
}

// scripts/provider/provider-bash-guard.cjs: the quote-strip and the segment split of reason(),
// extracted from the function body located by its name.
function providerSplitExprs(source: string): { strip: RegExp; split: RegExp } {
  const body = blockOf(source, 'function', 'reason');
  const strip = literalAfter(body, '.replace(');
  const split = literalAfter(body, '.split(', strip.next);
  const compile = (literal: string) => new Function(`return ${literal};`)() as RegExp;
  return { strip: compile(strip.literal), split: compile(split.literal) };
}

function providerSplit(exprs: { strip: RegExp; split: RegExp }, command: string): string[][] {
  const text = String(command).replace(exprs.strip, '');
  return text
    .split(exprs.split)
    .map((segment) => segment.trim().split(/\s+/).filter((word) => word.length > 0))
    .filter((words) => words.length > 0);
}

// Subcommand view over the token list of shell-checks.mjs: op tokens are the boundaries,
// redirections and comments carry no subcommand.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function bashTokenSubcommands(tokens: any[]): string[][] {
  const subs: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (token.type === 'word') current.push(lib.wordValue(token));
    else if (token.type === 'op') {
      if (current.length) subs.push(current);
      current = [];
    }
  }
  if (current.length) subs.push(current);
  return subs;
}

// Subcommand view over the segment list of tokenizePowerShell: code segments split on the operator
// characters, quoted spans join as single words, comments carry nothing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function psSegmentSubcommands(segments: any[]): string[][] {
  const subs: string[][] = [];
  let current: string[] = [];
  for (const segment of segments) {
    if (segment.kind === 'code') {
      const pieces: string[] = segment.text.split(/[;|&()\n]+/);
      pieces.forEach((piece, index) => {
        for (const word of piece.trim().split(/\s+/)) if (word) current.push(word);
        if (index < pieces.length - 1 && current.length) {
          subs.push(current);
          current = [];
        }
      });
    } else if (segment.kind === 'single' || segment.kind === 'double') {
      current.push(segment.text.slice(1, -1));
    } else if (segment.kind === 'here-single' || segment.kind === 'here-double') {
      current.push(segment.text.slice(2, -2));
    }
  }
  if (current.length) subs.push(current);
  return subs;
}

// Comparison view: trimmed words, empty words and empty subcommands dropped.
function normalized(subcommands: string[][] | null): string[][] {
  return (subcommands ?? [])
    .map((words) => words.map((word) => String(word).trim()).filter((word) => word.length > 0))
    .filter((words) => words.length > 0);
}

function sameSubcommands(a: string[][] | null, b: string[][] | null): boolean {
  return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}

let gitDir = '';

beforeAll(() => {
  gitDir = mkdtempSync(join(tmpdir(), 'shell-guards-corpus-'));
  mkdirSync(join(gitDir, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: gitDir, stdio: 'ignore' });
});

afterAll(() => {
  if (gitDir) rmSync(gitDir, { recursive: true, force: true });
});

function permDecision(command: string): 'allow' | 'none' {
  const input = {
    tool_name: 'Bash',
    tool_input: { command },
    cwd: gitDir,
  } as unknown as PermissionRequestInput;
  const out = processPermissionRequest(input);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (out as any)?.hookSpecificOutput?.decision?.behavior === 'allow' ? 'allow' : 'none';
}

function gitGuardrailsDecision(command: string): { exit: number | null; label: string } {
  const run = spawnSync(process.execPath, [join(ROOT, 'scripts', 'git-guardrails.mjs')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: gitDir }),
    env: { PATH: process.env.PATH ?? '', OMC_GIT_GUARDRAILS: '1' },
    cwd: gitDir,
    encoding: 'utf8',
  });
  const match = /Git guardrail: blocked "([^"]+)"/.exec(run.stderr ?? '');
  return { exit: run.status, label: match ? match[1] : '' };
}

function providerDecision(command: string): 'allow' | 'deny' {
  const response = guard.guardResponse({ tool_name: 'Bash', tool_input: { command } }, { OMC_PROVIDER: 'acme' });
  return response?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow';
}

// The split of every observable guard on this checkout; the nulls are the guards that cannot be
// observed for the shell of the case (permission-handler is never observable and the corpus
// carries its decision only).
function observedSplits(c: RecordedCase): RecordedCase['splits'] {
  if (c.shell === 'powershell') {
    return {
      shellChecks: psSegmentSubcommands(lib.tokenizePowerShell(c.command)),
      gitGuardrails: null,
      providerBashGuard: null,
      jevCompaction: jevShellCommands(jevSource, c.command, true).map((cmd: any) => cmd.words),
    };
  }
  return {
    shellChecks: bashTokenSubcommands(lib.tokenizeBash(c.command).tokens),
    gitGuardrails: guardrailSplit(guardrailSource, c.command),
    providerBashGuard: providerSplit(providerExprs, c.command),
    jevCompaction: jevShellCommands(jevSource, c.command, false).map((cmd: any) => cmd.words),
  };
}

function liveDecisions(c: RecordedCase): RecordedCase['decisions'] {
  if (c.shell === 'powershell') {
    return {
      shellChecks: {
        win: lib.checkPowerShellCommand(c.command, { platform: 'win32' }).decision,
        linux: lib.checkPowerShellCommand(c.command, { platform: 'linux' }).decision,
      },
    };
  }
  return {
    shellChecks: {
      win: lib.checkBashCommand(c.command, { platform: 'win32', bashPath, timeoutMs: 15000, cwd: gitDir }).decision,
      linux: lib.checkBashCommand(c.command, { platform: 'linux', bashPath, timeoutMs: 15000, cwd: gitDir }).decision,
    },
    permissionHandler: { decision: permDecision(c.command) },
    gitGuardrails: gitGuardrailsDecision(c.command),
    providerBashGuard: { decision: providerDecision(c.command) },
  };
}

describe('shell guards corpus', () => {
  it('fixture contract and cases.txt coverage', () => {
    const bySource: Record<string, number> = {};
    for (const c of corpus.cases) bySource[c.source] = (bySource[c.source] ?? 0) + 1;
    const { total: _total, ...recordedSourceCounts } = corpus.meta.caseCounts;
    expect(bySource).toEqual(recordedSourceCounts);
    expect(corpus.meta.caseCounts.total).toBe(corpus.cases.length);
    expect(new Set(corpus.cases.map((c) => c.id)).size).toBe(corpus.cases.length);

    // Every case of cases.txt is in the corpus, counted from the `=== ` headers, so no case is
    // lost. The ids named here stay in cases.txt but are left out of the corpus because they
    // carry private host paths; the exclusion is explicit so nothing else can silently drop out.
    const leftOutPrivateCases = new Set(['C03']);
    const fromCasesTxt = corpus.cases.filter((c) => c.source === 'cases-txt');
    const headers = casesTxtCases().filter((h) => !leftOutPrivateCases.has(h.id));
    expect(fromCasesTxt.length).toBe(headers.length);
    expect(new Set(fromCasesTxt.map((c) => c.id))).toEqual(new Set(headers.map((c) => c.id)));

    // The command text of every cases.txt case matches the corpus as well, so an edited command
    // that keeps its id cannot leave the corpus replaying the stale command. Only trailing
    // whitespace is ignored: a cases.txt block runs to the next `=== ` header and the corpus
    // stores the bare command.
    const headerCommands = new Map(headers.map((h) => [h.id, h.command]));
    for (const c of fromCasesTxt) {
      expect(c.command.trimEnd(), `${c.id} command`).toBe(headerCommands.get(c.id)!.trimEnd());
    }

    // The decision and split shape of the corpus: which guards are recorded for which shell, and
    // the not-observable note for permission-handler.
    for (const c of corpus.cases) {
      const keys = Object.keys(c.decisions).sort();
      if (c.shell === 'bash') {
        expect(keys, c.id).toEqual(['gitGuardrails', 'permissionHandler', 'providerBashGuard', 'shellChecks']);
        expect(c.splits.gitGuardrails, c.id).not.toBeNull();
        expect(c.splits.providerBashGuard, c.id).not.toBeNull();
      } else {
        expect(keys, c.id).toEqual(['shellChecks']);
        expect(c.splits.shellChecks, c.id).not.toBeNull();
        expect(c.splits.jevCompaction, c.id).not.toBeNull();
      }
      expect(c.splits.gitGuardrails === null || c.shell === 'bash', c.id).toBe(true);
      expect(c.splits.providerBashGuard === null || c.shell === 'bash', c.id).toBe(true);
      expect(c.compactionSplit.length, c.id).toBe(c.splits.jevCompaction.length);
      expect(Array.isArray(c.expectedSubcommands), c.id).toBe(true);
      expect(normalized(c.expectedSubcommands).length, c.id).toBeGreaterThan(0);
    }
    expect(String(corpus.meta.splitDivergence.permissionHandler)).toContain('not observable');
  });

  describe.skipIf(!bashPath)('every case replays on this checkout', () => {
    it.each(corpus.cases.map((c) => [c.id, c] as const))('%s: decisions and splits match the recording', (_id, c) => {
      expect(liveDecisions(c), `${c.id} decisions`).toEqual(c.decisions);
      expect(observedSplits(c), `${c.id} splits`).toEqual(c.splits);
      const live = jevShellCommands(jevSource, c.command, c.shell === 'powershell').map((cmd: any) => ({
        words: cmd.words,
        redirects: cmd.redirects,
        before: cmd.before,
        after: cmd.after,
      }));
      expect(live, `${c.id} compactionSplit`).toEqual(c.compactionSplit);
    });

    it('records the split divergence of every observable guard', () => {
      const counts: Record<string, Record<string, number>> = {
        shellChecks: { bash: 0, powershell: 0 },
        gitGuardrails: { bash: 0 },
        providerBashGuard: { bash: 0 },
        jevCompaction: { bash: 0, powershell: 0 },
      };
      for (const c of corpus.cases) {
        const key = c.shell === 'powershell' ? 'powershell' : 'bash';
        const observed = observedSplits(c);
        for (const name of ['shellChecks', 'gitGuardrails', 'providerBashGuard', 'jevCompaction'] as const) {
          if (observed[name] === null) continue;
          if (!sameSubcommands(observed[name], c.expectedSubcommands)) counts[name][key] += 1;
        }
      }
      const { permissionHandler: _note, ...recorded } = corpus.meta.splitDivergence;
      expect(counts).toEqual(recorded);
    });
  });
});
