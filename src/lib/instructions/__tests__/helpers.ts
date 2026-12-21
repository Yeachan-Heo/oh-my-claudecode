import { spawnSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { clearWorktreeCache } from '../../worktree-paths.js';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory, UserDirective } from '../../../hooks/project-memory/types.js';

export const BOT_EMAIL = 'omc-instructions@users.noreply.github.com';
export const INSTRUCTIONS_BRANCH = 'omc/instructions';

const OWNER_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Owner',
  GIT_AUTHOR_EMAIL: 'owner@example.test',
  GIT_COMMITTER_NAME: 'Owner',
  GIT_COMMITTER_EMAIL: 'owner@example.test',
};

const HUMAN_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Reviewer',
  GIT_AUTHOR_EMAIL: 'reviewer@example.test',
  GIT_COMMITTER_NAME: 'Reviewer',
  GIT_COMMITTER_EMAIL: 'reviewer@example.test',
};

/** A gh double: logs its arguments and answers from JSON files in FAKE_GH_DIR. */
const FAKE_GH = `#!/bin/sh
echo "$*" >> "$FAKE_GH_DIR/calls.log"
case "$1 $2" in
  "pr list")
    case "$*" in
      *"--state closed"*) cat "$FAKE_GH_DIR/closed.json" ;;
      *) cat "$FAKE_GH_DIR/open.json" ;;
    esac ;;
  "pr view")
    if [ -f "$FAKE_GH_DIR/view-$3.json" ]; then cat "$FAKE_GH_DIR/view-$3.json"; else echo '{"comments":[]}'; fi ;;
  "pr create")
    if [ -f "$FAKE_GH_DIR/fail-create" ]; then rm -f "$FAKE_GH_DIR/fail-create"; echo "HTTP 503" >&2; exit 1; fi
    echo "https://example.test/pull/1" ;;
  "pr comment"|"pr edit") ;;
  *) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
`;

export function git(cwd: string, args: string[], env: Record<string, string> = OWNER_ENV): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

export interface Sandbox {
  /** Working repository, its origin is `origin` (a bare repository). */
  root: string;
  origin: string;
  /** Temporary directory that holds everything above. */
  base: string;
  ghDir: string;
  /** Writes a JSON answer file the fake gh reads (for example `open.json`). */
  setGh(file: string, json: string): void;
  /** Makes the next `gh pr create` fail once, like a transient gh error. */
  failNextPrCreate(): void;
  ghCalls(): string[];
  cleanup(): void;
}

/**
 * A repository with a local origin on `main`, a fake `gh` first on PATH, a temporary HOME and the
 * instruction switch on. Restores the process environment in cleanup(). The sandbox lies under `parentDir`: omc
 * ignores a workspace marker inside the temporary directory, so a workspace test needs another parent.
 */
export function createSandbox(parentDir: string = tmpdir()): Sandbox {
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PATH: process.env.PATH,
    OMC_INSTRUCTIONS: process.env.OMC_INSTRUCTIONS,
    OMC_INSTRUCTIONS_BOT: process.env.OMC_INSTRUCTIONS_BOT,
    OMC_STATE_DIR: process.env.OMC_STATE_DIR,
    FAKE_GH_DIR: process.env.FAKE_GH_DIR,
  };
  const base = realpathSync(mkdtempSync(join(parentDir, 'omc-instructions-')));
  const home = join(base, 'home');
  const bin = join(base, 'bin');
  const ghDir = join(base, 'gh');
  const origin = join(base, 'origin.git');
  const root = join(base, 'project');
  for (const dir of [home, bin, ghDir, root]) mkdirSync(dir, { recursive: true });

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_INSTRUCTIONS_BOT;
  process.env.OMC_INSTRUCTIONS = '1';
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
  process.env.FAKE_GH_DIR = ghDir;
  writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  chmodSync(join(bin, 'gh'), 0o755);
  clearWorktreeCache();

  git(base, ['init', '--bare', '--quiet', '-b', 'main', origin]);
  git(root, ['init', '--quiet', '-b', 'main']);
  git(root, ['remote', 'add', 'origin', origin]);
  writeFileSync(join(root, 'AGENTS.md'), '# Project\n\nKeep the build green.\n');
  git(root, ['add', 'AGENTS.md']);
  git(root, ['commit', '--quiet', '-m', 'Initial commit']);
  git(root, ['push', '--quiet', '-u', 'origin', 'main']);

  writeFileSync(join(ghDir, 'open.json'), '[]');
  writeFileSync(join(ghDir, 'closed.json'), '[]');

  return {
    root,
    origin,
    base,
    ghDir,
    setGh(file, json) {
      writeFileSync(join(ghDir, file), json);
    },
    failNextPrCreate() {
      writeFileSync(join(ghDir, 'fail-create'), '');
    },
    ghCalls() {
      const logPath = join(ghDir, 'calls.log');
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, 'utf8').split('\n').filter((line) => line.length > 0);
    },
    cleanup() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clearWorktreeCache();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/**
 * Commit an edit to the instruction file as a person (not the bot) on top of origin's instruction branch, and push
 * it to `refName` on origin. Returns the commit sha.
 */
export function humanEdit(sandbox: Sandbox, transform: (text: string) => string, refName: string, message: string): string {
  const clone = join(sandbox.base, 'human');
  if (!existsSync(clone)) git(sandbox.base, ['clone', '--quiet', sandbox.origin, clone]);
  git(clone, ['fetch', '--quiet', 'origin'], HUMAN_ENV);
  git(clone, ['checkout', '--quiet', '-B', INSTRUCTIONS_BRANCH, `origin/${INSTRUCTIONS_BRANCH}`], HUMAN_ENV);
  const file = join(clone, 'AGENTS.md');
  writeFileSync(file, transform(readFileSync(file, 'utf8')));
  git(clone, ['commit', '--quiet', '-am', message], HUMAN_ENV);
  git(clone, ['push', '--quiet', 'origin', `HEAD:refs/heads/${refName}`], HUMAN_ENV);
  return git(clone, ['rev-parse', 'HEAD']);
}

/** Commit an edit to the instruction file on the bot branch as a person (not the bot). */
export function humanCommit(sandbox: Sandbox, transform: (text: string) => string, message = 'Edit rules'): void {
  humanEdit(sandbox, transform, INSTRUCTIONS_BRANCH, message);
}

/**
 * Runs `run` while a pre-push hook is in effect: the first push of the instruction branch moves origin's branch to
 * `sha` before it is sent, as a person pushing in between would. The hook directory is given through GIT_CONFIG_*
 * so the machine's own core.hooksPath cannot hide it. Only `run` sees the hook.
 */
export async function personPushesFirst<T>(sandbox: Sandbox, sha: string, run: () => Promise<T>): Promise<T> {
  const hooks = join(sandbox.base, 'hooks');
  const marker = join(sandbox.base, 'raced');
  mkdirSync(hooks, { recursive: true });
  const hook = join(hooks, 'pre-push');
  writeFileSync(
    hook,
    `#!/bin/sh
while read local_ref local_sha remote_ref remote_sha; do
  if [ "$remote_ref" = "refs/heads/${INSTRUCTIONS_BRANCH}" ] && [ ! -e "${marker}" ]; then
    touch "${marker}"
    git --git-dir="${sandbox.origin}" update-ref "refs/heads/${INSTRUCTIONS_BRANCH}" "${sha}"
  fi
done
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(hook, 0o755);
  const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
  const previous = keys.map((key) => process.env[key]);
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks });
  try {
    return await run();
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

export function directiveFixture(text: string, id: string): UserDirective {
  return { id, timestamp: 1_000, directive: text, context: 'test', source: 'explicit', priority: 'high' };
}

export function noteFixture(content: string, source: CustomNote['source'] = 'manual'): CustomNote {
  return { timestamp: 1_000, source, category: 'style', content };
}

export function memoryFixture(
  projectRoot: string,
  userDirectives: UserDirective[] = [],
  customNotes: CustomNote[] = [],
): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes,
    directoryMap: {},
    hotPaths: [],
    userDirectives,
  };
}

export async function writeMemory(
  projectRoot: string,
  userDirectives: UserDirective[],
  customNotes: CustomNote[] = [],
): Promise<void> {
  await saveProjectMemory(projectRoot, memoryFixture(projectRoot, userDirectives, customNotes));
}

export function captureLogger(): { logs: string[]; errors: string[]; log: (m?: unknown) => void; error: (m?: unknown) => void } {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    errors,
    log: (message?: unknown) => { logs.push(String(message)); },
    error: (message?: unknown) => { errors.push(String(message)); },
  };
}

export const RULE_PNPM = 'Use pnpm, not npm';
export const RULE_TESTS = 'Run the tests before commit';
export const NOTE_STYLE = 'Prefer small functions';
