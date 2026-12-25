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
 * parsers of scripts/git-guardrails.mjs, and through the git-guardrails script run as a process
 * for its decision. The splits of permission-handler and of the provider guard are not
 * observable: permission-handler rejects multi-command texts before parsing, and the provider
 * guard splits inside reason() after its commit-message preprocessing, which nothing exports;
 * the corpus carries their decisions only.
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
import { bashSubcommands, normalized, psSegmentSubcommands, sameSubcommands } from './shell-views.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lib: any = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'shell-checks.mjs')).href);
const bashPath: string | null = lib.findBashForSyntax();
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const guard: any = require(join(ROOT, 'scripts', 'provider', 'provider-bash-guard.cjs'));

const guardrailSource = readFileSync(join(ROOT, 'scripts', 'git-guardrails.mjs'), 'utf8');

type RecordedCase = {
  id: string;
  source: 'cases-txt' | 'local-quotes-file' | 'review-threads' | 'repo-tests' | 'heredoc-parts' | 'destructive-git' | 'wrappers';
  origin?: string;
  shell: 'bash' | 'powershell';
  command: string;
  expectedSubcommands: string[][];
  decisions: {
    shellChecks?: { win: 'allow' | 'deny'; linux: 'allow' | 'deny' };
    permissionHandler?: { decision: 'allow' | 'deny' | 'none' };
    gitGuardrails?: { exit: number | null; label: string };
    providerBashGuard?: { decision: 'allow' | 'deny' };
  };
  splits: {
    shellChecks: string[][] | null;
    gitGuardrails: string[][] | null;
  };
};

const corpus: { meta: any; cases: RecordedCase[] } = JSON.parse(
  readFileSync(join(ROOT, 'tests', 'fixtures', 'shell-guards', 'corpus.json'), 'utf8'),
);

// The shell field of a cases.txt header (`=== ID | SHELL | ...`), named the way RecordedCase.shell
// names it.
const headerShells = new Map<string, RecordedCase['shell']>([
  ['Bash', 'bash'],
  ['PowerShell', 'powershell'],
]);

// The cases of tests/fixtures/shell-checks/cases.txt, counted from the `=== ` headers the same way
// tests/integration/shell-checks.test.ts counts them. A shell field outside headerShells fails with
// the id of its case.
function casesTxtCases(): Array<{ id: string; shell: RecordedCase['shell']; command: string }> {
  const text = readFileSync(join(ROOT, 'tests', 'fixtures', 'shell-checks', 'cases.txt'), 'utf8').replace(/\r\n/g, '\n');
  return text
    .split(/^(?==== )/m)
    .filter((block) => block.startsWith('=== '))
    .map((block) => {
      const newline = block.indexOf('\n');
      const [id, shell] = block.slice(4, newline).split(' | ').map((field) => field.trim());
      const recorded = headerShells.get(shell);
      if (!recorded) throw new Error(`${id}: unknown shell "${shell}" in the cases.txt header`);
      return { id, shell: recorded, command: block.slice(newline + 1).replace(/\n$/, '') };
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

// scripts/git-guardrails.mjs does not export its splitter, so the split is observed
// through its three parser functions executed in a fresh context.
function guardrailSplit(source: string, command: string): string[][] {
  const code = [
    blockOf(source, 'const', 'substitutedWords'),
    blockOf(source, 'function', 'backtickEnd'),
    blockOf(source, 'function', 'commandSubstitutionEnd'),
    blockOf(source, 'function', 'appendAll'),
    blockOf(source, 'function', 'shellCommands'),
    'result = { shellCommands };',
  ].join('\n');
  const context: any = { result: null };
  vm.runInNewContext(code, context);
  return context.result.shellCommands(command);
}

let gitDir = '';
let previousConfigDir: string | undefined;

beforeAll(() => {
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  gitDir = mkdtempSync(join(tmpdir(), 'shell-guards-corpus-'));
  mkdirSync(join(gitDir, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: gitDir, stdio: 'ignore' });
  // processPermissionRequest reads the global Claude settings from CLAUDE_CONFIG_DIR (~/.claude when it is unset).
  // A permissions.ask rule there turns an allow into none, so the replay reads an empty directory of its own.
  const configDir = join(gitDir, 'claude-config');
  mkdirSync(configDir);
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterAll(() => {
  if (gitDir) {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    rmSync(gitDir, { recursive: true, force: true });
  }
});

function permDecision(command: string): 'allow' | 'deny' | 'none' {
  const input = {
    tool_name: 'Bash',
    tool_input: { command },
    cwd: gitDir,
  } as unknown as PermissionRequestInput;
  const behavior = processPermissionRequest(input).hookSpecificOutput?.decision?.behavior;
  return behavior === 'allow' ? 'allow' : behavior === 'deny' ? 'deny' : 'none';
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
// observed for the shell of the case (permission-handler and the provider guard are never
// observable and the corpus carries their decisions only).
function observedSplits(c: RecordedCase): RecordedCase['splits'] {
  if (c.shell === 'powershell') {
    return {
      shellChecks: psSegmentSubcommands(lib.tokenizePowerShell(c.command)),
      gitGuardrails: null,
    };
  }
  return {
    shellChecks: bashSubcommands(lib, c.command),
    gitGuardrails: guardrailSplit(guardrailSource, c.command),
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

    // The command text and the shell of every cases.txt case match the corpus as well, so an edited
    // command or a changed shell field that keeps its id cannot leave the corpus replaying the
    // stale command or shell. No whitespace is trimmed: it can be shell-significant (a space after
    // a here-document delimiter), and casesTxtCases() already removes the block's terminal newline.
    const headerCases = new Map(headers.map((h) => [h.id, h]));
    for (const c of fromCasesTxt) {
      const header = headerCases.get(c.id)!;
      expect(c.command, `${c.id} command`).toBe(header.command);
      expect(c.shell, `${c.id} shell`).toBe(header.shell);
    }

    // The decision and split shape of the corpus: which guards are recorded for which shell, and
    // the not-observable note for permission-handler.
    for (const c of corpus.cases) {
      const keys = Object.keys(c.decisions).sort();
      if (c.shell === 'bash') {
        expect(keys, c.id).toEqual(['gitGuardrails', 'permissionHandler', 'providerBashGuard', 'shellChecks']);
        expect(c.splits.gitGuardrails, c.id).not.toBeNull();
      } else {
        expect(keys, c.id).toEqual(['shellChecks']);
        expect(c.splits.shellChecks, c.id).not.toBeNull();
      }
      expect(c.splits.gitGuardrails === null || c.shell === 'bash', c.id).toBe(true);
      expect(Array.isArray(c.expectedSubcommands), c.id).toBe(true);
      expect(normalized(c.expectedSubcommands).length, c.id).toBeGreaterThan(0);
    }
    expect(String(corpus.meta.splitDivergence.permissionHandler)).toContain('not observable');

    // The origin of every repo-tests case names the file and line of the test it was taken from, and
    // that line holds the command, so a moved test cannot leave a stale reference behind.
    for (const c of corpus.cases.filter((x) => x.source === 'repo-tests')) {
      const match = /^(\S+):(\d+)( \(.*\))?$/.exec(c.origin ?? '');
      expect(match, `${c.id} origin`).not.toBeNull();
      const line = readFileSync(join(ROOT, match![1]), 'utf8').split('\n')[Number(match![2]) - 1] ?? '';
      expect(line, `${c.id} origin line`).toContain(`'${c.command}'`);
    }
  });

  // The guards that do not need a bash executable: the powershell checks; for the bash cases the
  // shellChecks split (pure tokenizer), the permission-handler, git-guardrails and provider-guard
  // decisions and the git-guardrails split (its parser runs in a fresh vm context). A host without
  // bash runs this test too; only the shellChecks decisions of the bash cases need bash (the
  // replay below).
  it.each(corpus.cases.map((c) => [c.id, c] as const))('%s: bash-independent decisions and splits match the recording', (_id, c) => {
    if (c.shell === 'powershell') {
      expect(
        {
          win: lib.checkPowerShellCommand(c.command, { platform: 'win32' }).decision,
          linux: lib.checkPowerShellCommand(c.command, { platform: 'linux' }).decision,
        },
        `${c.id} shellChecks decision`,
      ).toEqual(c.decisions.shellChecks);
      expect(psSegmentSubcommands(lib.tokenizePowerShell(c.command)), `${c.id} shellChecks split`).toEqual(c.splits.shellChecks);
      return;
    }
    expect(permDecision(c.command), `${c.id} permissionHandler decision`).toEqual(c.decisions.permissionHandler?.decision);
    expect(gitGuardrailsDecision(c.command), `${c.id} gitGuardrails decision`).toEqual(c.decisions.gitGuardrails);
    expect(providerDecision(c.command), `${c.id} providerBashGuard decision`).toEqual(c.decisions.providerBashGuard?.decision);
    expect(guardrailSplit(guardrailSource, c.command), `${c.id} gitGuardrails split`).toEqual(c.splits.gitGuardrails);
    expect(bashSubcommands(lib, c.command), `${c.id} shellChecks split`).toEqual(c.splits.shellChecks);
  });

  it('records the split divergence of every observable guard', () => {
    const counts: Record<string, Record<string, number>> = {
      shellChecks: { bash: 0, powershell: 0 },
      gitGuardrails: { bash: 0 },
    };
    for (const c of corpus.cases) {
      const key = c.shell === 'powershell' ? 'powershell' : 'bash';
      const observed = observedSplits(c);
      for (const name of ['shellChecks', 'gitGuardrails'] as const) {
        if (observed[name] === null) continue;
        if (!sameSubcommands(observed[name], c.expectedSubcommands)) counts[name][key] += 1;
      }
    }
    const { permissionHandler: _note, ...recorded } = corpus.meta.splitDivergence;
    expect(counts).toEqual(recorded);
  });

  describe.skipIf(!bashPath)('bash shellChecks replay', () => {
    it.each(corpus.cases.filter((c) => c.shell === 'bash').map((c) => [c.id, c] as const))('%s: shellChecks decisions match the recording', (_id, c) => {
      expect(
        {
          win: lib.checkBashCommand(c.command, { platform: 'win32', bashPath, timeoutMs: 15000, cwd: gitDir }).decision,
          linux: lib.checkBashCommand(c.command, { platform: 'linux', bashPath, timeoutMs: 15000, cwd: gitDir }).decision,
        },
        `${c.id} shellChecks decision`,
      ).toEqual(c.decisions.shellChecks);
    });
  });
});
