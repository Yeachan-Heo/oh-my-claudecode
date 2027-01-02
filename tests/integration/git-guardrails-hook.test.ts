import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveSessionStatePathsForHook } from '../../scripts/lib/state-root.mjs';

const root = process.cwd();
const script = join(root, 'scripts', 'git-guardrails.mjs');
const runner = join(root, 'scripts', 'run.cjs');
const modeStateDirs: string[] = [];

afterAll(() => {
  for (const dir of modeStateDirs)
    rmSync(dir, { recursive: true, force: true });
});

// State resolution falls back to the home .omc root outside a Git worktree,
// so each fixture is a Git repository and the hook reads only fixture state.
function gitInit(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
}

function freshGitDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-guardrails-'));
  modeStateDirs.push(dir);
  gitInit(dir);
  return dir;
}

async function dirWithActiveMode(
  mode: string,
  active: boolean,
  sessionId = 'guardrail-test',
  sessionScoped = false,
): Promise<string> {
  const dir = freshGitDir();
  const { writePath } = await resolveSessionStatePathsForHook(
    dir,
    mode,
    sessionScoped ? sessionId : undefined,
  );
  mkdirSync(dirname(writePath), { recursive: true });
  writeFileSync(
    writePath,
    JSON.stringify({ active, session_id: sessionId }, null, 2),
  );
  return dir;
}

interface RunResult {
  code: number | null;
  stderr: string;
  stdout: string;
}

function childEnvironment(env: Record<string, string>): NodeJS.ProcessEnv {
  const childEnv = { ...process.env, ...env };
  if (!Object.hasOwn(env, 'OMC_GIT_GUARDRAILS'))
    delete childEnv.OMC_GIT_GUARDRAILS;
  return childEnv;
}

function runHookInput(
  input: string,
  env: Record<string, string>,
  cwd = root,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script], {
      cwd,
      env: childEnvironment(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr, stdout }));
    child.stdin.write(input);
    child.stdin.end();
  });
}

function runHook(
  command: string,
  env: Record<string, string>,
  cwd = root,
  sessionId?: string,
): Promise<RunResult> {
  return runHookInput(
    JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command },
      cwd,
      ...(sessionId ? { session_id: sessionId } : {}),
    }),
    env,
    cwd,
  );
}

function payloadWithoutCommand() {
  return JSON.stringify({ tool_name: 'Bash', tool_input: {} });
}

describe('git-guardrails hook', () => {
  const enabled = { OMC_GIT_GUARDRAILS: '1' };

  const destructive: Array<[string, string]> = [
    ['git push origin main', 'git push'],
    ['command git push origin main', 'git push'],
    ['sudo git push origin main', 'git push'],
    ['env GIT_CONFIG_NOSYSTEM=1 git push origin main', 'git push'],
    ['exec git push origin main', 'git push'],
    ['nohup git push origin main', 'git push'],
    ['time git push origin main', 'git push'],
    ["sh -c 'git push origin main'", 'git push'],
    ['bash -c "git push origin main"', 'git push'],
    ['if true; then git push origin main; fi', 'git push'],
    ['echo "$(git push origin main)"', 'git push'],
    ['echo "`git push origin main`"', 'git push'],
    ['git push --force-with-lease', 'git push'],
    ['npm test && git push', 'git push'],
    ['git status\ngit push origin main', 'git push'],
    ['git -C /tmp push origin main', 'git push'],
    ['git -c user.name=agent push origin main', 'git push'],
    ['git -C /tmp -c user.name=agent push origin main', 'git push'],
    ['git push -- --dry-run', 'git push'],
    ['git push -o --dry-run origin main', 'git push'],
    ['git reset --hard HEAD~1', 'git reset --hard'],
    ['git reset --har HEAD~1', 'git reset --hard'],
    ['git reset --ha HEAD~1', 'git reset --hard'],
    ['git -C /tmp -c user.name=agent reset --hard HEAD~1', 'git reset --hard'],
    ['git reset -q --hard HEAD~1', 'git reset --hard'],
    ['git clean -fd', 'git clean -f'],
    ['git clean -fdx', 'git clean -f'],
    ['git clean --force', 'git clean -f'],
    ['git clean --for', 'git clean -f'],
    ['git clean --f', 'git clean -f'],
    ['git clean --ex x -f', 'git clean -f'],
    ['git clean --dr --no-dry-run -f', 'git clean -f'],
    ['git clean --dry-run --no-dry-run -f', 'git clean -f'],
    ['git clean -n --no-dry-run -f', 'git clean -f'],
    ['git clean --no-dr -f', 'git clean -f'],
    ['git -c core.quotePath=false clean -f', 'git clean -f'],
    ['git branch -D feature/x', 'git branch -D'],
    // `--s` names --set-upstream, --set-upstream-to, --show-current and --sort, so it is ambiguous: the -D after it still counts.
    ['git branch -d --s -D x', 'git branch -D'],
    ['git branch -d --force feature/x', 'git branch -D'],
    ['git branch -fd feature/x', 'git branch -D'],
    ['git branch --force --delete feature/x', 'git branch -D'],
    ['git branch --delete --force feature/x', 'git branch -D'],
    ['git branch --delete --forc topic', 'git branch -D'],
    ['git branch --del --force topic', 'git branch -D'],
    ['git -C /tmp -c user.name=agent branch -D feature/x', 'git branch -D'],
    ['git checkout .', 'git checkout . (working-tree discard)'],
    ['git checkout -- .', 'git checkout . (working-tree discard)'],
    ['git status && git checkout .', 'git checkout . (working-tree discard)'],
    [
      'git status; git checkout -- .; echo done',
      'git checkout . (working-tree discard)',
    ],
    [
      'git -C /tmp -c user.name=agent checkout .',
      'git checkout . (working-tree discard)',
    ],
    ['git restore .', 'git restore . (working-tree discard)'],
    ['git status && git restore .', 'git restore . (working-tree discard)'],
    [
      'git status; git restore .; echo done',
      'git restore . (working-tree discard)',
    ],
    ['git status\ngit restore .', 'git restore . (working-tree discard)'],
    [
      'git -C /tmp -c user.name=agent restore .',
      'git restore . (working-tree discard)',
    ],
    // Git global options other than -C and -c, before the subcommand.
    ['git --no-pager push origin main', 'git push'],
    ['git -P push origin main', 'git push'],
    ['git --git-dir=.git push origin main', 'git push'],
    ['git --git-dir .git push origin main', 'git push'],
    ['git --config-env user.name=USER push', 'git push'],
    ['git --namespace ns push origin main', 'git push'],
    ['git --attr-source HEAD push origin main', 'git push'],
    ['git --shallow-file shallow push origin main', 'git push'],
    [
      'git --git-dir .git --work-tree . reset --hard HEAD~1',
      'git reset --hard',
    ],
    ['git --work-tree=. clean -fd', 'git clean -f'],
    ['git --no-optional-locks branch -D feature/x', 'git branch -D'],
    [
      'git --literal-pathspecs checkout .',
      'git checkout . (working-tree discard)',
    ],
    ['git --no-pager restore .', 'git restore . (working-tree discard)'],
    // Whole-tree pathspecs that name the same tree as `.`: `./`, `./.`, `:/`, `:/.` and `*`, with or without `--`.
    ['git checkout ./', 'git checkout . (working-tree discard)'],
    ['git checkout ./.', 'git checkout . (working-tree discard)'],
    ['git checkout :/', 'git checkout . (working-tree discard)'],
    ['git checkout :/.', 'git checkout . (working-tree discard)'],
    ['git checkout -- ./', 'git checkout . (working-tree discard)'],
    ['git checkout -- ./.', 'git checkout . (working-tree discard)'],
    ['git checkout -- :/', 'git checkout . (working-tree discard)'],
    ['git checkout -- :/.', 'git checkout . (working-tree discard)'],
    ["git checkout '*'", 'git checkout . (working-tree discard)'],
    ["git checkout -- '*'", 'git checkout . (working-tree discard)'],
    ['git -C /tmp -c user.name=agent checkout ./', 'git checkout . (working-tree discard)'],
    ['git restore ./', 'git restore . (working-tree discard)'],
    ['git restore ./.', 'git restore . (working-tree discard)'],
    ['git restore :/', 'git restore . (working-tree discard)'],
    ['git restore -- ./', 'git restore . (working-tree discard)'],
    ['git restore -- :/.', 'git restore . (working-tree discard)'],
    ["git restore -- '*'", 'git restore . (working-tree discard)'],
    // Whole-tree spellings beyond the six above: the root magic in long form, repeated slashes and dots, a star glob, the
    // parent of a subdirectory, a tree-ish before the pathspec, a glued redirection, a shell text, and exclude magic (git
    // checks out every path but the excluded ones, so it is refused whatever else is named).
    ['git checkout ./*', 'git checkout . (working-tree discard)'],
    ['git checkout -- ./*', 'git checkout . (working-tree discard)'],
    ['git checkout :/*', 'git checkout . (working-tree discard)'],
    ['git checkout -- :/*', 'git checkout . (working-tree discard)'],
    ['git checkout :(top)', 'git checkout . (working-tree discard)'],
    ['git checkout -- :(top)', 'git checkout . (working-tree discard)'],
    ['git checkout -- :(top).', 'git checkout . (working-tree discard)'],
    ['git checkout -- :(top)/', 'git checkout . (working-tree discard)'],
    ["git checkout -- ':(top)*'", 'git checkout . (working-tree discard)'],
    ['git checkout -- .//', 'git checkout . (working-tree discard)'],
    ['git checkout -- ././/', 'git checkout . (working-tree discard)'],
    ['git checkout -- ././', 'git checkout . (working-tree discard)'],
    ["git checkout -- '**'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':(glob)**'", 'git checkout . (working-tree discard)'],
    ['git checkout *', 'git checkout . (working-tree discard)'],
    ['git checkout ..', 'git checkout . (working-tree discard)'],
    ['git checkout -- ../', 'git checkout . (working-tree discard)'],
    ['git checkout -- src/..', 'git checkout . (working-tree discard)'],
    ['git checkout -- src/../', 'git checkout . (working-tree discard)'],
    ['git checkout HEAD ./', 'git checkout . (working-tree discard)'],
    ['git checkout>/dev/null ./', 'git checkout . (working-tree discard)'],
    ["bash -c 'git checkout ./'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':!foo'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':^foo'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':(exclude)foo'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':/!foo'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':!foo' ':!bar'", 'git checkout . (working-tree discard)'],
    ["git checkout HEAD ':!foo'", 'git checkout . (working-tree discard)'],
    ['git restore ./*', 'git restore . (working-tree discard)'],
    ["git restore -- ':(top)'", 'git restore . (working-tree discard)'],
    ["git restore -- '**'", 'git restore . (working-tree discard)'],
    ['git restore ..', 'git restore . (working-tree discard)'],
    ['git restore --source=HEAD :/', 'git restore . (working-tree discard)'],
    ['git restore --source=HEAD -- :/.', 'git restore . (working-tree discard)'],
    ['git restore -s HEAD ./', 'git restore . (working-tree discard)'],
    ['git restore --staged :/', 'git restore . (working-tree discard)'],
    ['git restore --worktree ./', 'git restore . (working-tree discard)'],
    ["git restore --source=HEAD -- ':!foo'", 'git restore . (working-tree discard)'],
    ['git restore>/dev/null --source=HEAD :/', 'git restore . (working-tree discard)'],
    ["bash -c 'git restore :/'", 'git restore . (working-tree discard)'],
    // Whole-tree spellings added in review: the magic `:/:` (a trailing colon ends the short magic), stars and question marks with a star,
    // `[!/]*`, and `**/*` under glob magic.
    ["git checkout ':/:'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':/:'", 'git checkout . (working-tree discard)'],
    ["git checkout -- '?*'", 'git checkout . (working-tree discard)'],
    ["git checkout -- '*?'", 'git checkout . (working-tree discard)'],
    ["git checkout -- '[!/]*'", 'git checkout . (working-tree discard)'],
    // The same segment spelled with a caret (git reads ^ in a bracket as !): the whole tree too.
    ["git checkout -- '[^/]*'", 'git checkout . (working-tree discard)'],
    ["git restore '[^/]*'", 'git restore . (working-tree discard)'],
    ["git checkout -- './[!/]*'", 'git checkout . (working-tree discard)'],
    ["git checkout -- ':(glob)**/*'", 'git checkout . (working-tree discard)'],
    ["git restore -- ':(glob)**/*'", 'git restore . (working-tree discard)'],
    ["git restore '?*'", 'git restore . (working-tree discard)'],
    ['git checkout . $(git rev-parse HEAD)', 'git checkout . (working-tree discard)'],
    ['git restore . $(git diff --name-only)', 'git restore . (working-tree discard)'],
    // A substitution glued to an option or a path keeps the word the splitter reads: the option or the whole-tree path is still there.
    ['git reset --hard$(true)', 'git reset --hard'],
    ['git restore "$(pwd)/."', 'git restore . (working-tree discard)'],
    // Hook bypass: commit and push with --no-verify (or -n on commit, also in a cluster). A push with the flag is blocked by its own label.
    ['git commit --no-verify -m "msg"', 'git commit --no-verify'],
    ['git commit -m "msg" --no-verify', 'git commit --no-verify'],
    ['git commit -n -m msg', 'git commit --no-verify'],
    ['git commit -nm msg', 'git commit --no-verify'],
    ['git commit -an -m msg', 'git commit --no-verify'],
    ['git commit --amend --no-v --no-edit', 'git commit --no-verify'],
    ['git -C /tmp -c user.name=agent commit -n -m msg', 'git commit --no-verify'],
    ["sh -c 'git commit --no-verify -m msg'", 'git commit --no-verify'],
    ['echo --no-verify | xargs git commit -m msg', 'git commit --no-verify'],
    // The value of -F and --message is the next word, so -n after them is still a flag. -u takes only an attached value, so -n after -um is a flag too.
    ['git commit -F msg.txt -n', 'git commit --no-verify'],
    ['git commit --message x --no-verify', 'git commit --no-verify'],
    ['git commit -um -n', 'git commit --no-verify'],
    // The flag after the value of -c, -t or a long value option is still a flag.
    ['git commit -c HEAD -n', 'git commit --no-verify'],
    ['git commit -t msg.txt -n', 'git commit --no-verify'],
    ['git commit --author x --no-verify', 'git commit --no-verify'],
    // Hook bypass by config: a -c, --config-env or GIT_CONFIG_* setting that names core.hooksPath skips the hooks, whatever the subcommand is.
    ['git -c core.hooksPath=/dev/null commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['git -c user.name=x -c core.hooksPath=/dev/null status', 'git hook bypass by config (core.hooksPath)'],
    ['git -c Core.HooksPath=/dev/null push origin feature', 'git hook bypass by config (core.hooksPath)'],
    ['git --config-env core.hooksPath=HOOKS commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['git --config-env=core.hooksPath=HOOKS status', 'git hook bypass by config (core.hooksPath)'],
    ['HOOKS=/dev/null git --config-env core.hooksPath=HOOKS commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null; git status', 'git hook bypass by config (core.hooksPath)'],
    ['GIT_CONFIG_PARAMETERS="\'core.hooksPath=/dev/null\'" git commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['GIT_CONFIG_PARAMETERS="\'core.hookspath\'=\'/dev/null\'" git status', 'git hook bypass by config (core.hooksPath)'],
    // An append (NAME+=v) to a config name: the value in effect is not known, so the setting is refused, whatever it appends. The two steps of a value the
    // text sets, then appends to, are refused too: the append is not composed with the value before it.
    ['GIT_CONFIG_KEY_0+=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_CONFIG_COUNT=1 git commit -m x', 'git hook bypass by config (core.hooksPath)'],
    ['export GIT_CONFIG_KEY_0+=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_CONFIG_COUNT=1; git commit -m x', 'git hook bypass by config (core.hooksPath)'],
    ['GIT_CONFIG_PARAMETERS+="\'core.hooksPath\'=\'/dev/null\'" git commit -m x', 'git hook bypass by config (core.hooksPath)'],
    ['GIT_CONFIG_KEY_0=core.; GIT_CONFIG_KEY_0+=hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_CONFIG_COUNT=1 git commit -m x', 'git hook bypass by config (core.hooksPath)'],
    ['export GIT_CONFIG_KEY_0=core.; export GIT_CONFIG_KEY_0+=hooksPath; git commit -m x', 'git hook bypass by config (core.hooksPath)'],
    ['git -c "core.$X=/dev/null" commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['git -c "$K=/dev/null" commit -m msg', 'git hook bypass by config (core.hooksPath)'],
    ['git -c alias.s=\'status\' -c core.hooksPath=/dev/null s', 'git hook bypass by config (core.hooksPath)'],
    // Merge with its hooks skipped: --no-verify, or an unambiguous prefix of it, after any option that takes no value.
    ['git merge --no-verify feature', 'git merge --no-verify'],
    ['git merge feature --no-verify', 'git merge --no-verify'],
    ['git merge -m "msg" --no-verify feature', 'git merge --no-verify'],
    ['git merge -s ours --no-verify feature', 'git merge --no-verify'],
    ['git merge -Xours --no-verify feature', 'git merge --no-verify'],
    ['git merge --no-v feature', 'git merge --no-verify'],
    ['git -c alias.h=\'merge --no-verify\' h feature', 'git merge --no-verify'],
    // Pull, rebase and am with the flag. Their -n is --no-stat (pull, rebase) or the flag (am), and a value option takes the word after it.
    ['git pull --no-verify origin main', 'git pull --no-verify'],
    ['git pull origin main --no-v', 'git pull --no-verify'],
    ['git pull -s ours --no-verify origin main', 'git pull --no-verify'],
    ['git pull --depth 1 --no-verify origin main', 'git pull --no-verify'],
    ['git rebase --no-verify main', 'git rebase --no-verify'],
    ['git rebase --onto main --no-verify feature', 'git rebase --no-verify'],
    ['git am -n patch.mbox', 'git am --no-verify'],
    ['git am -p1 -n patch.mbox', 'git am --no-verify'],
    ['git am --no-verify patch.mbox', 'git am --no-verify'],
    // The same bypass under xargs, and an ANSI-C word that does not decode in the flag's place: refused, as in commit.
    ['echo --no-verify | xargs git merge feature', 'git merge --no-verify'],
    ["git merge $'--no-verif\\u0079' feature", 'git merge with an ambiguous ANSI-C word to inspect'],
    ["git pull $'--no-verif\\u0079' origin main", 'git pull with an ambiguous ANSI-C word to inspect'],
    ["git am $'-\\u006e' patch.mbox", 'git am with an ambiguous ANSI-C word to inspect'],
    // A hook bypass by config does not hide a destructive command after it in the same line.
    ['git -c core.hooksPath=/dev/null status && git reset --hard', 'git reset --hard'],
    // A hook-bypass commit does not hide a destructive command later in the same line: the second detector reads the commit, the search goes on.
    ['git commit -n -m x && git reset --hard', 'git reset --hard'],
    // A commit option word that does not decode may be the flag: refused with its own label, as the flag itself is.
    ["git commit $'--no-verif\\u0079' -m x", 'git commit with an ambiguous ANSI-C word to inspect'],
    ["git commit $'-\\u006e' -m x", 'git commit with an ambiguous ANSI-C word to inspect'],
    ['git push --no-verify origin main', 'git push'],
    ['git push origin main --no-verify', 'git push'],
    // Allowed before the shared parser was added to the guard: a redirection glued to the subcommand or to an option, a
    // redirection before the command word, between the command word and the subcommand, or before the -c flag, and an
    // ANSI-C word. Bash runs each of them as the destructive command.
    ['git push>/dev/null', 'git push'],
    ['git reset --hard>/dev/null', 'git reset --hard'],
    ['>/dev/null git push', 'git push'],
    ['2>&1 git push', 'git push'],
    ['git >x push', 'git push'],
    ['bash >out -c "git push"', 'git push'],
    ["git $'push' origin main", 'git push'],
    // Allowed before the second detector, blocked now, one entry per class. The splitter cuts at & and | inside a
    // redirection, takes $"..." and $'...' inside a word for a literal $, ends a quote at \' inside $'...', does not
    // read a here-document body or an escaped backtick, cuts at the parentheses of a process substitution, and takes a
    // brace group or a descriptor variable for a command word.
    ['git reset 2>&1 --hard', 'git reset --hard'],
    ['git reset >|x --hard', 'git reset --hard'],
    ['git $"push" origin main', 'git push'],
    ["git pu$'sh' origin main", 'git push'],
    ["$'git' push origin main", 'git push'],
    ["bash -c $'git push'", 'git push'],
    ["echo $'\\''; git push", 'git push'],
    ["cat <<EOF\ndon't\nEOF\ngit push origin main", 'git push'],
    ['echo `echo \\`git push\\``', 'git push'],
    ['git clean <(true) -fd', 'git clean -f'],
    ['{ git push; }', 'git push'],
    ['time { git push; }', 'git push'],
    // A function whose body is a brace group, called: bash runs git push. The last three rows are blocked as well,
    // though bash does not run git there (a definition alone; `{` as an argument of command; `{` as a command word after
    // an assignment), and they stay pinned as blocks.
    ['f() { git push; }; f', 'git push'],
    ['f() { git push; }', 'git push'],
    ['command { git push; }', 'git push'],
    ['A=1 { git push; }', 'git push'],
    // An assignment or `!` after `{` is skipped as before the command word: bash runs git push (or git reset --hard) there.
    ['{ A=1 git push origin main; }', 'git push'],
    ["{ GIT_SSH_COMMAND='ssh -i k' git push origin main; }", 'git push'],
    ['{ ! git push; }', 'git push'],
    ['{ { A=1 git push; }; }', 'git push'],
    ['time { A=1 git reset --hard; }', 'git reset --hard'],
    // The repetition of skipPrefix: a keyword and an assignment alternate before the command word. Each row needs the second pass.
    ['{ ! A=1 git push; }', 'git push'],
    ['! A=1 git push', 'git push'],
    ['if A=1 git push; then :; fi', 'git push'],
    // An assignment before `!` is skipped as a prefix too: an over-block, kept as a block (no allow replaces it).
    ['A=1 ! git push', 'git push'],
    // `!` after a brace group, `if` and `while` after a brace group, and `!` after time: bash runs the command word after them.
    ['{ ! git reset --hard; }', 'git reset --hard'],
    ['{ if git push --force; then :; fi; }', 'git push'],
    ['{ while git clean -fd; do break; done; }', 'git clean -f'],
    ['time ! git push --force', 'git push'],
    // An append (NAME+=v) and a subscripted (NAME[i]=v) assignment are prefixes too, as the first word and after `{`: bash runs the
    // command word after them. `env` reads NAME+=v and NAME[i]=v as operands that set a variable, so git push runs after them.
    ['A+=1 git push', 'git push'],
    ['{ A+=1 git push; }', 'git push'],
    ['A[1]=x git push', 'git push'],
    ['{ A[1]=x git push; }', 'git push'],
    // A word longer than 512 characters is an assignment prefix as well when it is NAME=v or NAME+=v: bash runs the command word after it.
    [`X=${'a'.repeat(600)} git push --force origin main`, 'git push'],
    [`X+=${'a'.repeat(600)} git reset --hard`, 'git reset --hard'],
    // A subscript with a nested or an escaped ']' is still an assignment prefix: bash runs git push after it.
    ['A[x[1]]=7 git push', 'git push'],
    ['{ A[1\\]]=x git push; }', 'git push'],
    ['env A+=1 git push', 'git push'],
    // A brace group as the command of shell -c text and of an if body: bash runs git push. A quoted `{` and a brace
    // group under a wrapper (sudo, env, exec, nohup) name a command that fails, so git does not run; they are pinned
    // as blocks.
    ["bash -c '{ git push; }'", 'git push'],
    ['if x; then { git push; }; fi', 'git push'],
    ['"{" git push', 'git push'],
    ['sudo { git push; }', 'git push'],
    ['env { git push; }', 'git push'],
    ['exec { git push; }', 'git push'],
    ['nohup { git push; }', 'git push'],
    ['{fd}>x git push', 'git push'],
    ['git {fd}>x push', 'git push'],
    // An ANSI-C word in the command or subcommand position is decoded as bash decodes it: \x70 is p, so each of these runs git push.
    ["git $'\\x70ush' origin main", 'git push'],
    ["$'git' push", 'git push'],
    ["g$'i't push", 'git push'],
    ["git $'p'ush", 'git push'],
    // Decoded flags of a destructive subcommand are read as they are: \x2d\x2d is --, so this is git reset --hard.
    ["git reset $'\\x2d\\x2dhard'", 'git reset --hard'],
    // A word whose escapes do not decode may be the command, the subcommand or a flag of a destructive subcommand: the guard cannot tell, so it refuses it.
    ["git $'pu\\tsh' origin main", 'ambiguous ANSI-C word to inspect'],
    ["git reset $'--hard\\0x'", 'ambiguous ANSI-C word to inspect'],
    ["bash -c $'git\\tpush'", 'ambiguous ANSI-C word to inspect'],
    // Wrappers read through the shared table (scripts/lib/shell-wrappers.mjs): each is skipped with its options, its operands and its
    // value-taking options, so the git form behind it is refused with the label of that form.
    ['timeout 5 git push --force', 'git push'],
    ['timeout -s KILL 5 git push --force', 'git push'],
    ['nice -n 5 git reset --hard HEAD', 'git reset --hard'],
    ['stdbuf -o0 git push -f', 'git push'],
    ['setsid git clean -fdx', 'git clean -f'],
    ['ionice -c 3 git clean -fd', 'git clean -f'],
    ['chrt -f 10 git push -f', 'git push'],
    ['taskset 0x1 git reset --hard', 'git reset --hard'],
    ['flock -w 3 /tmp/lock git push -f', 'git push'],
    ['flock /tmp/lock -c "git push -f"', 'git push'],
    ['doas -u root git push -f', 'git push'],
    ['command git reset --hard', 'git reset --hard'],
    ['builtin git push -f', 'git push'],
    ['exec git reset --hard', 'git reset --hard'],
    ['nohup git push -f', 'git push'],
    ['busybox git push -f', 'git push'],
    ['env -S "git push -f"', 'git push'],
    ['watch -n 1 git push -f', 'git push'],
    // The wrapper family: sudo's shell options, su with its operands, long options with a value, and the wrappers whose operands name a command
    // (their words are read where they stand). One refusal for each entry; the contrasts are in the allowed list.
    ['sudo -s git push', 'git push'],
    ['sudo -i git reset --hard', 'git reset --hard'],
    ['sudo --login git clean -fd', 'git clean -f'],
    ['sudo --shell "git push -f"', 'git push'],
    ['su - user -c "git push"', 'git push'],
    ['su user -c "git reset --hard"', 'git reset --hard'],
    ['strace -o /tmp/log git push', 'git push'],
    ['strace --output=/tmp/log sh -c "git push"', 'git push'],
    ['ltrace -o /tmp/log git clean -fd', 'git clean -f'],
    ['unshare --root /tmp git push -f', 'git push'],
    ['chroot /tmp git push', 'git push'],
    ['nsenter -t 1 -m git push', 'git push'],
    ['runuser -u root -- git push', 'git push'],
    ['pkexec git push', 'git push'],
    ['systemd-run --user git push', 'git push'],
    ['firejail --quiet git push', 'git push'],
    ['bwrap --ro-bind / / git push', 'git push'],
    ['setpriv --reuid 1000 git push', 'git push'],
    ['prlimit --nofile=10 git push', 'git push'],
    ['numactl -N 0 git push', 'git push'],
    ['fakeroot git push', 'git push'],
    ['unbuffer git push', 'git push'],
    ['caffeinate -i git push', 'git push'],
    ['gtimeout 5 git push', 'git push'],
    ['gnice -n 5 git push', 'git push'],
    ['gxargs git push', 'git push'],
    ['arch -x86_64 git push', 'git push'],
    ['sg docker -c "git push"', 'git push'],
    // parallel with a git word in any of its words (the command, a value, an option, a file name): refused whatever the command is. A value can be the
    // subcommand or an option, an option can change which word is a value or a replacement, and a column split makes a word of a part of a value.
    ['parallel git -C ::: . ::: push', 'git in parallel arguments to inspect'],
    ['parallel git ::: push ::: --force', 'git in parallel arguments to inspect'],
    ['parallel git ::: push :::+ --force', 'git in parallel arguments to inspect'],
    ['parallel git ::: reset ::: --hard', 'git in parallel arguments to inspect'],
    ["parallel sh -c ::: 'git push -f'", 'git in parallel arguments to inspect'],
    ['parallel git -C :::: plik', 'git in parallel arguments to inspect'],
    ['parallel git ::: status :::: plik', 'git in parallel arguments to inspect'],
    ['parallel -N2 git ::: status ::: -s', 'git in parallel arguments to inspect'],
    ['parallel git ::: $HOME', 'git in parallel arguments to inspect'],
    ['parallel git ::: {push,-f}', 'git in parallel arguments to inspect'],
    ['parallel git ::: "status" ::: "$X"', 'git in parallel arguments to inspect'],
    ['parallel git reset {} ::: --hard', 'git in parallel arguments to inspect'],
    ['parallel git add {} ::: f', 'git in parallel arguments to inspect'],
    ['xargs git -C', 'command from xargs input to inspect'],
    ['parallel -I@ git @ ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel -I@ git push @ ::: a', 'git in parallel arguments to inspect'],
    ['parallel -I@ git @ push -f ::: x', 'git in parallel arguments to inspect'],
    ['parallel -vm git ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel -l2 git ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel -l 0.5 git ::: push', 'git in parallel arguments to inspect'],
    ['parallel -C : git ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel --colsep : git ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel -ka plik git ::: status', 'git in parallel arguments to inspect'],
    ['parallel --arg-file plik git ::: status', 'git in parallel arguments to inspect'],
    ['parallel -kI@ git @ -f ::: push', 'git in parallel arguments to inspect'],
    ['parallel --er @ git @ ::: x', 'git in parallel arguments to inspect'],
    ['parallel --parens git ::: push', 'git in parallel arguments to inspect'],
    ['parallel --arg-sep ,, git ,, push', 'git in parallel arguments to inspect'],
    ['parallel --argsep ,, git ,, push', 'git in parallel arguments to inspect'],
    ['parallel --arg-file-sep ,, git ,, push', 'git in parallel arguments to inspect'],
    ['parallel --argfilesep ,, git ,, push', 'git in parallel arguments to inspect'],
    ['parallel -Z x git ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel --unknown-option git ::: reset --hard', 'git in parallel arguments to inspect'],
    ['parallel -j 50% git push -f ::: a', 'git in parallel arguments to inspect'],
    ['parallel -S host git push -f ::: x', 'git in parallel arguments to inspect'],
    ['parallel echo git push ::: x', 'git in parallel arguments to inspect'],
    ['parallel echo ::: git push', 'git in parallel arguments to inspect'],
    ['parallel echo git ::: x', 'git in parallel arguments to inspect'],
    ['parallel echo ::: github git', 'git in parallel arguments to inspect'],
    ['parallel ::: \'git push -f\'', 'git in parallel arguments to inspect'],
    // A replacement string the command defines is replaced by a value: a command word with the string in it is read as its value, so it is refused.
    ['parallel -i@ @ -f ::: push', 'command from input to inspect'],
    ['parallel -i@ g@ push -f ::: it', 'command from input to inspect'],
    ['parallel --er @ echo @ ::: x', 'command from input to inspect'],
    ['parallel -i @ echo ok ::: a', 'command from input to inspect'],
    // An unknown source with a command word that is the input (-a FILE before the command), or a replacement as the command, or a wrapper: the input runs.
    ['parallel -a plik gzip ::: x', 'command from input to inspect'],
    ['parallel --arg-sep ,, echo ,, hi', 'command from input to inspect'],
    ['parallel {} ::: push', 'command from input to inspect'],
    ['parallel nice ::: sh ::: script', 'command from input to inspect'],
    ['parallel -S host {} ::: sh ::: script', 'command from input to inspect'],
    // Replacement definitions spelled as getopt reads them: a unique prefix and any letter case of a long name, and a value that is the next word.
    ['parallel --rep=@ echo @ ::: x', 'command from input to inspect'],
    ['parallel --REPLACE=@ g@ push -f ::: it', 'command from input to inspect'],
    ['parallel --replace @ echo @ ::: x', 'command from input to inspect'],
    ['parallel --basenamer @ echo @ ::: x', 'command from input to inspect'],
    // A separator changed by an option that is a prefix or a case of --arg-sep: the first word is an option, so the input is not known.
    ['parallel --arg-s @@ echo @@ ::: x', 'command from input to inspect'],
    ['parallel --ARG-SEP @@ echo @@ ::: x', 'command from input to inspect'],
    // PARALLEL= (before parallel) and a profile (-J, --profile) set options the guard does not read.
    ["PARALLEL='-i@' parallel g@ push -f ::: it", 'command from input to inspect'],
    ['parallel -J prof echo ::: a', 'command from input to inspect'],
    ['parallel -l 0.5 {} ::: x', 'command from input to inspect'],
    // sem is parallel --semaphore: the command after its options is read like the command of parallel.
    ['sem git push -f', 'git in parallel arguments to inspect'],
    ['find . -exec git push {} \\;', 'git push'],
    ['find . -execdir git push {} \\;', 'git push'],
    ['find . -ok git push {} \\;', 'git push'],
    ['find . -okdir git push {} \\;', 'git push'],
    ["fish -c 'git push'", 'git push'],
    ["csh -c 'git push'", 'git push'],
    ["tcsh -c 'git push'", 'git push'],
    ["mksh -c 'git push'", 'git push'],
    ["rbash -c 'git push'", 'git push'],
    ["yash -c 'git push'", 'git push'],
    ['bash --rcfile /dev/null -c "git push"', 'git push'],
    ['bash --init-file x -c "git reset --hard"', 'git reset --hard'],
    // Every hit of a scanned wrapper is read, not only the first: the git status before the shell is not destructive, the push after it is.
    ['strace git status sh -c "git push"', 'git push'],
    ['strace sh -c "git push" git', 'git push'],
    // script keeps its table: its -c text is read after its options.
    ['script -qc "git push -f" /dev/null', 'git push'],
    // xargs: the words of its input are arguments of the command, so a destructive form under xargs is refused whatever its words.
    ['xargs git branch -D', 'git branch -D'],
    ['xargs -n1 git clean -fd', 'git clean -f'],
    ['xargs -I{} git reset --hard {}', 'git reset --hard'],
    ['xargs git reset', 'git reset --hard'],
    // xargs: a replace string of its own (-I@, -I%) in the command word or the subcommand is the input, so the command is not known.
    ['xargs -I@ git @', 'command from xargs input to inspect'],
    ['xargs -I% git %', 'command from xargs input to inspect'],
    ['xargs -I@ env @', 'command from xargs input to inspect'],
    // xargs: the input is the command when no command follows the wrappers; a shell text or a scanned wrapper takes the input in its words.
    ['xargs env', 'command from xargs input to inspect'],
    ['xargs timeout 5', 'command from xargs input to inspect'],
    ['xargs sudo -s', 'command from xargs input to inspect'],
    ['xargs eval echo', 'command from xargs input to inspect'],
    ['xargs strace', 'command from xargs input to inspect'],
    ["xargs sh -c 'eval \"$@\"' _", 'command from input to inspect'],
    ["xargs -I@ sh -c 'git reset --hard @'", 'command from input to inspect'],
    ['xargs sh -c', 'command from input to inspect'],
    // xargs or parallel with a shell that has no -c: the input is its script or the files it names, so what runs is not known (also with options).
    ['xargs bash', 'command from input to inspect'],
    ['xargs sh', 'command from input to inspect'],
    ['xargs -n1 sh', 'command from input to inspect'],
    ['xargs bash -x', 'command from input to inspect'],
    ['xargs bash -o pipefail', 'command from input to inspect'],
    ["xargs bash -- -c 'git push -f'", 'command from input to inspect'],
    ["xargs bash - -c 'git push -f'", 'command from input to inspect'],
    // The input can be the script after a -c whose separator has nothing after it, so a missing script is refused under xargs.
    ['xargs bash -c --', 'command from input to inspect'],
    ['xargs bash -c -', 'command from input to inspect'],
    ['xargs -- sh', 'command from input to inspect'],
    ['xargs env bash', 'command from input to inspect'],
    ['xargs zsh', 'command from input to inspect'],
    ['xargs fish -x', 'command from input to inspect'],
    ['parallel sh ::: x', 'command from input to inspect'],
    // parallel with a shell whose -c option is consumed as a value by an earlier option (--rcfile, --init-file, -o, -O)
    // runs the input as its script file, so the input is not known: refused.
    ['parallel bash --rcfile -c ::: ./script.sh', 'command from input to inspect'],
    ['parallel bash --init-file -c ::: ./script.sh', 'command from input to inspect'],
    ['parallel bash -o -c ::: ./script.sh', 'command from input to inspect'],
    ['parallel bash +O -c ::: ./script.sh', 'command from input to inspect'],
    // A shell read both ways: getopt reads -oc as -o with the value c, so no -c text, and the input is the script file.
    ['parallel ksh -oc ::: ./script.sh', 'command from input to inspect'],
    ['parallel zsh -oc ::: ./script.sh', 'command from input to inspect'],
    ['parallel nice bash --rcfile -c ::: ./script.sh', 'command from input to inspect'],
    // The branches the review found without a test: the subcommands of xargs, the replace options, the values of the wrappers' options, the
    // shells with a value option, coproc, and parallel with an option that takes a value or with no command before its input.
    ['xargs git checkout', 'git checkout . (working-tree discard)'],
    ['xargs git restore', 'git restore . (working-tree discard)'],
    ['xargs -i {} git push', 'command from xargs input to inspect'],
    ['xargs -i@ git @ --hard', 'command from xargs input to inspect'],
    ['xargs --replace git {}', 'command from xargs input to inspect'],
    ['xargs --replace=X git X', 'command from xargs input to inspect'],
    ['xargs -I X git X', 'command from xargs input to inspect'],
    ['xargs --rep=@ git @', 'command from xargs input to inspect'],
    ['xargs --r=X git X push', 'command from xargs input to inspect'],
    ['sudo -u x git push', 'git push'],
    ['timeout 5 nice -n 5 sudo -u x git push -f', 'git push'],
    ['taskset -c 0 git reset --hard', 'git reset --hard'],
    ['chrt -r 1 git push -f', 'git push'],
    ["env --split-string='git push -f'", 'git push'],
    ['flock -w 1 /tmp/lock -c "git push -f"', 'git push'],
    ['strace --output /tmp/log git push', 'git push'],
    ['unshare --setgroups deny -r git push -f', 'git push'],
    ['sh -o pipefail -c "git push -f"', 'git push'],
    ['coproc git push -f', 'git push'],
    ['parallel --delay 0.5 git push ::: x', 'git in parallel arguments to inspect'],
    // An option the guard does not list: the word that holds git still refuses the call.
    ['parallel --unlisted 50% git push -f ::: a', 'git in parallel arguments to inspect'],
    ["dash -c 'git push'", 'git push'],
    ["ash -c 'git push'", 'git push'],
    ["ksh -c 'git push'", 'git push'],
    ["zsh -c 'git push'", 'git push'],
    // parallel replaces {} inside the script of a shell too, so a script that holds it is the input: refused.
    ["parallel sh -c '{}' ::: 'git push -f'", 'git in parallel arguments to inspect'],
    // no command before the input: parallel --version reads as the input being the command, refused (a known over-refusal, see PR-OPIS).
    ['parallel --version', 'command from input to inspect'],
    ['parallel -a plik', 'command from input to inspect'],
    ['parallel --arg-file plik', 'command from input to inspect'],
    ["su root --command='git push -f'", 'git push'],
    ['su root --command "git reset --hard"', 'git reset --hard'],
    ["su -c'git push -f' root", 'git push'],
    ["sg docker -c'git push -f'", 'git push'],
    ["fish --command 'git push'", 'git push'],
    ["fish --command='git push'", 'git push'],
    ['fish -C init.fish -c "git push"', 'git push'],
    // fish runs its -C text before the script, in the next word, in the same word, or after =. Its value options (-d, -D, -o, -p, -f) take a value that is
    // not text, so the word after them is not the command: the git form behind -C or -c is read. Clusters such as -iC and -lc read -C and -c too.
    ["fish -C 'git push -f'", 'git push'],
    ["fish -C'git push -f'", 'git push'],
    ["fish --init-command='git push -f'", 'git push'],
    ["fish --init-command 'git push -f'", 'git push'],
    ["fish -iC 'git push -f'", 'git push'],
    ["fish -lc 'git push -f'", 'git push'],
    ["fish -C 'echo ok' -c 'git push -f'", 'git push'],
    ["fish -C 'git push -f' -c 'echo ok'", 'git push'],
    ["fish -d 1 -c 'git push -f'", 'git push'],
    ["fish -D 1 -c 'git push -f'", 'git push'],
    ["fish --debug-stack-frames 1 -c 'git push -f'", 'git push'],
    // fish options that take a value, short and long: the word after a value option is not the command, so the git form behind -c is read.
    ["fish --features foo -c 'git push -f'", 'git push'],
    ["fish --profile /tmp/p -c 'git push -f'", 'git push'],
    ["fish --profile-startup /tmp/p -c 'git push -f'", 'git push'],
    ["fish --debug x -c 'git push -f'", 'git push'],
    ["fish --debug-output /tmp/o -c 'git push -f'", 'git push'],
    ["fish -p /tmp/p -c 'git push -f'", 'git push'],
    ["fish -f foo -c 'git push -f'", 'git push'],
    // fish parses its options after -c too and runs every -c and -C text: a text after a script is read.
    ["fish -c 'echo ok' -C 'git push -f'", 'git push'],
    ["fish -c 'echo ok' --init-command='git push -f'", 'git push'],
    ["fish -c 'echo ok' -c 'git push -f'", 'git push'],
    // fish's long --command: the options after it go on as well, so a -C or --init-command after the script is read.
    ["fish --command 'echo ok' -C 'git push -f'", 'git push'],
    ["fish --command='echo ok' --init-command='git push -f'", 'git push'],
    // csh and tcsh: a -D whose value ends in c is still a -D, and the -c after it is read.
    ["tcsh -Dc -c 'git push -f'", 'git push'],
    // zsh and yash: -o takes the rest of its word, so the -c after -oerrexit is read.
    ["zsh -oerrexit -c 'git push -f'", 'git push'],
    ["yash -oerrexit -c 'git push -f'", 'git push'],
    // ash reads -o in both forms (the -c after -oerrexit is read); bash +o takes pipefail as its value, and the -c after it is read.
    ["ash -oerrexit -c 'git push -f'", 'git push'],
    ["bash +o pipefail -c 'git push -f'", 'git push'],
    // bash and dash: -o and -O take the next word even when more letters follow in their word, and the letters after them are still read. ksh, mksh,
    // zsh, yash and ash may take either form, so both are read. The clusters -eo, -co and -cl are read the same way.
    ["bash -oc pipefail 'git push -f'", 'git push'],
    ["bash -Oc extglob 'git push -f'", 'git push'],
    ["dash -oc pipefail 'git push -f'", 'git push'],
    ["ksh -oc pipefail 'git push -f'", 'git push'],
    ["ksh -oX -c 'git push -f'", 'git push'],
    ["mksh -oc pipefail 'git push -f'", 'git push'],
    ["bash -eo pipefail -c 'git push -f'", 'git push'],
    ["bash -co pipefail 'git push -f'", 'git push'],
    // The options after -c end with --, or are read as options: the script is the first word that is no option. bash, dash, sh and ksh take it.
    ["bash -c -- 'git push -f'", 'git push'],
    ["sh -c -- 'git reset --hard'", 'git reset --hard'],
    ["bash -c - 'git push -f'", 'git push'],
    ["bash -c -e - 'git push -f'", 'git push'],
    ["bash -c -e 'git push -f'", 'git push'],
    ["bash -c -x 'git push -f'", 'git push'],
    ["bash -c -o pipefail 'git push -f'", 'git push'],
    ["ksh -c -- 'git push -f'", 'git push'],
    // csh and tcsh: -D takes the rest of its word, and the -c after it is read.
    ["tcsh -DFOO -c 'git push -f'", 'git push'],
    ["csh -Dfoo -c 'git push -f'", 'git push'],
    ["tcsh -DDEMO -c 'git reset --hard'", 'git reset --hard'],
    // sh -c'...' has the text in the rest of its word. dash rejects that form, so the refusal is conservative: no shell runs it as written.
    ["sh -c'git push -f'", 'git push'],
    // Controls: each of these is refused on d6d092d48 as well, so it guards the readings against a regression, not a new refusal. They are: fish -o
    // /tmp/log -c (the value of -o is skipped and the -c after it is read), bash -cl (the cluster holds a c), fish -lc (the same regex), fish -C 'echo ok'
    // -c (the -c after the -C value), ksh -oX -c, tcsh -DFOO -c, csh -Dfoo -c, tcsh -DDEMO -c (the -c after a -D word), zsh -oerrexit -c and yash
    // -oerrexit -c (the -c after an -o word). Their own lines are in the blocks above and below.
    ["fish -o /tmp/log -c 'git push -f'", 'git push'],
    ["bash -cl 'git push -f'", 'git push'],
    // eval, sh -c and bash -c: the literal text is read by the same parser, options of the shell included.
    ["eval 'git push --force'", 'git push'],
    ['eval "git reset --hard"', 'git reset --hard'],
    // trap: its first operand is a shell text that runs when the shell exits or a signal arrives.
    ["trap 'git reset --hard' EXIT", 'git reset --hard'],
    ["trap -- 'cd /tmp; git push' INT TERM", 'git push'],
    ["trap 'export HOME=/tmp/h' DEBUG; git x", 'git alias to inspect'],
    ['sh -c "git push -f"', 'git push'],
    ["bash -c 'git reset --hard'", 'git reset --hard'],
    ['bash -o pipefail -c "git push -f"', 'git push'],
    ['bash -lc "git clean -fd"', 'git clean -f'],
    // A function body is read as a command when the definition is read: the body is checked, not only a call of it.
    ['function f { git push -f; }; f', 'git push'],
    ['f() { git reset --hard; }; f', 'git reset --hard'],
    ['function f() { git clean -fd; }; f', 'git clean -f'],
    // Blocked today and kept blocked: no allow may replace a block. Some of these blocks come from the splitter's
    // over-splitting (ANSI-C and double-quote escapes, ${...}, a no-break space, a carriage return), which bash does not
    // run as git. Keeping them is deliberate, and removing any of them is a decision for the owner.
    ['bash <<EOF\ngit push origin main\nEOF', 'git push'],
    // A here-document that a shell runs is a script: a hook-bypass commit in its body keeps the commit label, for each shell shape.
    ["bash <<'EOF'\ngit commit --no-verify -m x\nEOF", 'git commit --no-verify'],
    ["bash <<'EOF'\ngit commit -n -m x\nEOF", 'git commit --no-verify'],
    ['bash <<EOF\ngit commit --no-verify -m x\nEOF', 'git commit --no-verify'],
    ['bash <<EOF\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['sh <<EOF\ngit commit --no-verify -m x\nEOF', 'git commit --no-verify'],
    ['sh <<EOF\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['cat <<EOF | bash\ngit commit --no-verify -m x\nEOF', 'git commit --no-verify'],
    ['cat <<EOF | bash\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    // A shell heredoc inside a $(...) or a backtick text is a script as well.
    ['echo $(bash <<EOF\ngit commit --no-verify -m x\nEOF\n)', 'git commit --no-verify'],
    ['echo `bash <<EOF\ngit commit -n -m x\nEOF\n`', 'git commit --no-verify'],
    // A here-document that a shell reads as its script, read as bash reads it: a <<- body without its leading tabs (so the nested here-document closes),
    // a newline or a comment after | (the pipeline goes on), a group ( ) or { } as one member of a pipeline, a shell that reads stdin with -s or -,
    // a substitution in an unquoted body that holds a shell here-document, and an escaped \$ in an unquoted body (the shell runs what it makes).
    ['bash <<-EOF\n\tcat <<END | bash\n\tgit commit -n -m x\n\tEND\nEOF', 'git commit --no-verify'],
    ['bash <<-EOF\n\tgit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['cat <<EOF |\ngit commit -n -m x\nEOF\nbash', 'git commit --no-verify'],
    ['(cat <<EOF) | bash\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['{ cat <<EOF; } | bash\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['{ bash; } <<EOF\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['bash -s <<EOF\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['bash - <<EOF\ngit commit -n -m x\nEOF', 'git commit --no-verify'],
    ['cat <<A\n$(bash <<B\ngit commit -n -m x\nB\n)\nA', 'git commit --no-verify'],
    ['bash <<EOF\necho "\\$(git commit -n -m x)"\nEOF', 'git commit --no-verify'],
    ['cat <<EOF\n$(git push origin main)\nEOF', 'git push'],
    ['echo $(( $(git push origin main) ))', 'git push'],
    ['(( $(git push origin main) ))', 'git push'],
    ["echo $'a\\'; git push'", 'git push'],
    ['git "pu\\sh" origin main', 'git push'],
    ['echo ${x:-a; git push; }', 'git push'],
    ['git\u00a0push origin main', 'git push'],
    ['git push\r', 'git push'],
    // Unquoted here-document bodies: bash expands $(...), `...`, $((...)), $[...] and ${...} in them, and an apostrophe in
    // the body is data. The splitter reads the apostrophe as an opening quote and misses the substitution after it; the
    // second detector reads the expansions of the body. The quoted bodies with the same text are pinned as allows below.
    ["cat <<EOF\nit's $(git push origin main)\nEOF", 'git push'],
    ["cat <<-EOF\n\tit's $(git push origin main)\n\tEOF", 'git push'],
    ["cat <<EOF\nit's `git push origin main`\nEOF", 'git push'],
    ["echo `cat <<EOF\nit's $(git push origin main)\nEOF\n`", 'git push'],
    ["cat <<EOF\ndon't $(( $(git push origin main) ))\nEOF", 'git push'],
    ["cat <<EOF\ndon't $[ $(git push origin main) ]\nEOF", 'git push'],
    ["cat <<EOF\ndon't ${x:-$(git push origin main)}\nEOF", 'git push'],
    // An array assignment runs the substitutions of its words; the apostrophe in the body keeps the splitter in quote mode.
    ["cat <<EOF\ndon't\nEOF\na=($(git push origin main))", 'git push'],
    // A here-string: the substitution is a word of the redirection, which the second detector already reads.
    ["cat <<EOF\ndon't\nEOF\nbash <<< \"$(git push origin main)\"", 'git push'],
    // Already blocked before this change; pinned because they are the assignment and redirection gaps of the brief.
    ["cat <<EOF\ndon't\nEOF\nx=$(git push origin main)", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho x > $(git push origin main)", 'git push'],
    // A here-document inside a command substitution, and a here-document inside a here-document body: the inner text is read.
    ['echo "$(cat <<EOF\nit\'s $(git push origin main)\nEOF\n)"', 'git push'],
    ["cat <<B\nit's $(cat <<EOF\nx\nEOF\n)\nB\necho $(git push origin main)", 'git push'],
    ["cat <<-EOF\n\tit's $(cat <<-B\n\t\tit's $(git push origin main)\n\t\tB\n\t)\n\tEOF", 'git push'],
    ["echo $(cat <<-EOF\n\tit's $(git push origin main)\n\tEOF\n)", 'git push'],
    // A newline inside a substitution reads no body of a here-document opened on the line before it: the push in the substitution is a command.
    // The apostrophe of the outer body blinds the splitter, so only the tokenizer finds it.
    ["cat <<A\nit's\nA\ncat <<EOF $(echo a\ngit push origin main)\nx\nEOF\n", 'git push'],
    // UNTERMINATED: a here-document that a substitution opens and never reads has no body. The closing EOF line matters: read after the
    // outer newline (the old reading) it is a terminated body, so this row is allowed without the fix.
    ['x=$(cat <<EOF)\nfoo\nEOF\n', 'unterminated here-document to inspect'],
    // The apostrophe is data inside ${...} and $[...] in a here-document body and in a double-quoted string.
    ["cat <<EOF\n${x:-it's $(git push origin main)}\nEOF", 'git push'],
    ["cat <<EOF\n${x:-'$(git push origin main)'}\nEOF", 'git push'],
    // An ANSI-C delimiter is read as bash reads it: E\x4fF is EOF, so the command after the closing line runs. The apostrophe in the body
    // keeps the splitter in quote mode, so only the second detector reads that command.
    ["cat <<$'E\\x4fF'\nit's $(echo hi)\nEOF\ngit push origin main", 'git push'],
    // A delimiter with an escape that does not decode is refused, and so is a quoted body with no closing line: the rest of its text is unknown.
    ["cat <<$'E\\q'\nhi\nE\\q\ngit status", 'ambiguous here-document delimiter to inspect'],
    ["cat <<'EOF'\nit's $(git push origin main)", 'unterminated here-document to inspect'],
    // An unquoted body whose backslash-newline bash joins into the closing line: the body ends on another line for bash, so the text is refused.
    ["cat <<EOF\nEO\\\nF\necho done", 'ambiguous here-document delimiter to inspect'],
    ["cat <<EOF\nab\\\nEOF\necho done", 'ambiguous here-document delimiter to inspect'],
    // A delimiter with a backslash-newline is ambiguous: bash joins it into the word, and the quoting it gets is not decided here. The body
    // holds an apostrophe, which blinds the splitter, so the delimiter refusal is what blocks the substitution in it.
    ["cat <<EO\\\nF\ndon't\n$(git push origin main)\nEOF", 'ambiguous here-document delimiter to inspect'],
    // Inside $( ) 'EO\' and 'F)' join into 'EOF)' for bash, which closes the $( ) there. This guard reads the raw 'F)' and the joined 'EOF)': the readings differ, so the text is refused.
    ["x=$(cat <<EOF\nEO\\\nF)\necho done", 'ambiguous here-document delimiter to inspect'],
    // 'ab\' and 'EOF)' close the body on the raw line only: bash joins them into 'abEOF)' and reads on, so the text is refused.
    ["x=$(cat <<EOF\nab\\\nEOF)\necho done", 'ambiguous here-document delimiter to inspect'],
    // The text of the review's HIGH: 'ab\' and 'EOF)' close the body on the raw line only, and the apostrophe blinds the splitter, so the
    // delimiter refusal is the only one that blocks the push in the body.
    ["x=$(cat <<EOF\nab\\\nEOF)\ndon't\n$(git push origin main)\nEOF\n)", 'ambiguous here-document delimiter to inspect'],
    // A redirection operator that a backslash-newline splits is '<<' for bash: its body holds an apostrophe, which blinds the splitter.
    ["cat <\\\n<EOF\ndon't\n$(git push origin main)\nEOF", 'ambiguous here-document delimiter to inspect'],
    ["cat <<\\\n-EOF\ndon't\n$(git push origin main)\nEOF", 'ambiguous here-document delimiter to inspect'],
    // A redirection operator that a backslash-newline splits: '>' and '|' are the clobber '>|' for bash, and '<' and '(' a process substitution.
    ["echo x >\\\n|out", 'ambiguous here-document delimiter to inspect'],
    ["cat <\\\n(echo a)", 'ambiguous here-document delimiter to inspect'],
    // A backslash-newline between '<<' and its delimiter: bash reads EOF as the delimiter, so the unquoted body runs $(git push origin main).
    ["cat <<\\\n EOF\n\nit's $(git push origin main)\nEOF", 'ambiguous here-document delimiter to inspect'],
    // A delimiter with a backslash-newline is refused after <<-, in quotes, in $( ), in a backtick text and in the body of another here-document.
    ["cat <<-EO\\\nF\necho done", 'ambiguous here-document delimiter to inspect'],
    ["cat <<'EO\\\nF'\necho done", 'ambiguous here-document delimiter to inspect'],
    ['cat <<"EO\\\nF"\necho done', 'ambiguous here-document delimiter to inspect'],
    ["x=$(cat <<EO\\\nF\necho done)", 'ambiguous here-document delimiter to inspect'],
    ["echo `cat <<EO\\\nF\necho done`", 'ambiguous here-document delimiter to inspect'],
    ["cat <<EOF\ndon't $(cat <<EO\\\nF)\n$(git push origin main)\nEOF", 'ambiguous here-document delimiter to inspect'],
    // A here-document with no closing line is refused at any depth: in a backtick text, and in the body of another here-document.
    ["echo `cat <<'EOF'\nhi\n`", 'unterminated here-document to inspect'],
    ["cat <<EOF\n$(cat <<'X'\nhi\n)\nEOF", 'unterminated here-document to inspect'],
    ['echo `cat <<A\n\\`cat <<\'B\'\nhi\n\\`\nA\n`', 'unterminated here-document to inspect'],
    // The apostrophe is in a here-document body, so the splitter is blind after it: only the second detector finds these.
    ["cat <<EOF\ndon't\nEOF\necho \"${x:-it's $(git push origin main)}\"", 'git push'],
    ["cat <<EOF\ndon't $[ \"]\" $(git push origin main) ]\nEOF", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho $(( \"1\" + $(git push origin main) ))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho $[ \"1\" + $(git push origin main) ]", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho $[ $(echo ']'; git push origin main) ]", 'git push'],
    // A process substitution in an array assignment runs its command: the group's words are read, not only the substitutions.
    ["cat <<EOF\ndon't\nEOF\na=(<(git push origin main))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(>(git push origin main))", 'git push'],
    // A process substitution glued to a word of the group is read too: the '<(' follows 'x', 'k=' or '$x', not a blank or '('.
    ["cat <<EOF\ndon't\nEOF\na=(x<(git push origin main))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(k=<(git push origin main))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=($x<(git push origin main))", 'git push'],
    // A '#' that starts a word of an array assignment is a comment to the end of the line, so its text is not read. A '#' inside a word
    // (after 'x', after an escaped blank or a carriage return, which bash does not take as a blank) is a character, and so is a '#' in an
    // extglob group: the substitution after it runs.
    ['a=(x#$(git push origin main))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(x#$(git push origin main))", 'git push'],
    ['a=(x\\ #$(git push origin main))', 'git push'],
    ['a=(x\r# $(git push origin main)\n y)', 'git push'],
    ['a=(# c\n $(git push origin main))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(# c\n $(git push origin main))", 'git push'],
    ['echo @(# $(git push origin main))', 'git push'],
    // A '#' inside a parenthesis nested in an array assignment is a character, as in an extglob group: the comment rule holds at
    // the group's own level only, so the substitution after the '#' runs. The same holds for each extglob operator, plain or after a heredoc.
    ['a=(@( # $(git push origin main)\n x))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(@( # $(git push origin main)\n x))", 'git push'],
    // Two levels: after the inner group closes, the '#' is still inside the outer extglob group, so it is a character.
    ['a=(@(@(x) # $(git push origin main)\n y))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(@(@(x) # $(git push origin main)\n y))", 'git push'],
    ['a=(?( # $(git push origin main)\n x))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(?( # $(git push origin main)\n x))", 'git push'],
    ['a=(*( # $(git push origin main)\n x))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(*( # $(git push origin main)\n x))", 'git push'],
    ['a=(+( # $(git push origin main)\n x))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(+( # $(git push origin main)\n x))", 'git push'],
    ['a=(!( # $(git push origin main)\n x))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(!( # $(git push origin main)\n x))", 'git push'],
    // A '(' in a comment of an array assignment is not counted, so the group closes where bash closes it and the substitution after the comment is read.
    ['a=(# (\n$(git push origin main))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(# (\n$(git push origin main))", 'git push'],
    // A backslash-newline does not change where a word starts: after 'x ' the '#' is a comment, after 'x' it is a character.
    ['a=(x \\\n# (\n$(git push origin main))', 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(x \\\n# (\n$(git push origin main))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\na=(x\\ #$(git push origin main))", 'git push'],
    // A group that does not close still gives its substitutions: bash rejects this text, and the guard reads it rather than skip it.
    ["cat <<EOF\ndon't\nEOF\na=(x $(git push origin main)", 'git push'],
    // A nest deeper than the tokenizer limit is refused: the guard cannot read its end. The label names the reason.
    [`cat <<EOF\ndon't\nEOF\necho ${'$('.repeat(65)}git push origin main${')'.repeat(65)}`, 'nest too deep to inspect'],
    // The omc commands that roll back or undo the work: a checkpoint rollback with --force, and undo (a reset of HEAD).
    ['omc checkpoint rollback abc123 --force', 'omc checkpoint rollback --force'],
    ['npx omc undo --yes', 'omc undo'],
    ['omc-cli checkpoint rollback abc123 --force', 'omc checkpoint rollback --force'],
    ['npx -y -p oh-my-claude-sisyphus omc checkpoint rollback abc123 --force', 'omc checkpoint rollback --force'],
    ['npx --package=oh-my-claude-sisyphus omc undo', 'omc undo'],
    ['npx -p oh-my-claude-sisyphus omc undo', 'omc undo'],
    ['npx --registry https://registry.example.invalid -p oh-my-claude-sisyphus omc undo', 'omc undo'],
    ['npx --prefix ./tools omc undo', 'omc undo'],
    ['bunx omc undo', 'omc undo'],
    ['npm exec -p oh-my-claude-sisyphus -- omc undo', 'omc undo'],
    ['pnpm dlx -p oh-my-claude-sisyphus omc checkpoint rollback abc123 --force', 'omc checkpoint rollback --force'],
    // The graph approval that denies a run and rolls back with --force: the same rollback as checkpoint rollback --force.
    ['omc graph approvals decide r1 a1 denied --rollback abc123 --force', 'omc checkpoint rollback --force'],
    ['omc graph approvals decide r1 a1 denied --force --rollback=abc123', 'omc checkpoint rollback --force'],
    // The plugin-only forms: the bridge script and the bin script run as node or bun, with or without node options.
    ['node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs checkpoint rollback abc123 --force', 'omc checkpoint rollback --force'],
    ['node ${CLAUDE_PLUGIN_ROOT}/bin/oh-my-claudecode.js undo', 'omc undo'],
    ['node --no-warnings bridge/cli.cjs undo', 'omc undo'],
    ['node --require ./preload.cjs bridge/cli.cjs undo', 'omc undo'],
    ['bun bridge/cli.cjs undo', 'omc undo'],
    ['bun run bridge/cli.cjs undo', 'omc undo'],
    ['cd repo && node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs undo', 'omc undo'],
    ['sudo node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs undo', 'omc undo'],
    ["bash -c 'node \"$CLAUDE_PLUGIN_ROOT\"/bridge/cli.cjs undo'", 'omc undo'],
    ['sudo omc undo', 'omc undo'],
    ["bash -c 'omc undo'", 'omc undo'],
    ['npx -c "omc checkpoint rollback abc123 --force"', 'omc checkpoint rollback --force'],
    ['xargs omc checkpoint rollback abc123', 'omc checkpoint rollback --force'],
    // A git alias defined on the command line (-c alias.NAME=VALUE, --config-env, GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n) runs its value
    // in place of the subcommand. The alias name is read without case, and an alias chain is followed.
    ['git -c alias.r="reset --hard" r', 'git reset --hard'],
    ['git -c alias.r=\'reset --hard\' r', 'git reset --hard'],
    ['git -c alias.p=\'push --force\' p', 'git push'],
    ['git -c alias.c=\'clean -fd\' c', 'git clean -f'],
    ['git -c alias.R=\'reset --hard\' r', 'git reset --hard'],
    ['git -c alias.a=r -c alias.r=\'reset --hard\' a', 'git reset --hard'],
    ['git -c alias.r=\'reset --hard\' r HEAD~1', 'git reset --hard'],
    ['git -c alias.b=\'branch -D\' b feature/x', 'git branch -D'],
    ['git -c alias.r=\'reset --hard\' -C /tmp r', 'git reset --hard'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\' git r', 'git reset --hard'],
    // A value longer than 512 characters is read as the NAME=value word it is: the blanks after reset --hard split no further word, so the alias is reset --hard.
    [`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0='reset --hard${' '.repeat(600)}' git r`, 'git reset --hard'],
    ['env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\' git r', 'git reset --hard'],
    ['ZV=\'reset --hard\' git --config-env alias.r=ZV r', 'git reset --hard'],
    ['ZV=\'reset --hard\' git --config-env=alias.r=ZV r', 'git reset --hard'],
    ['export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\'; git r', 'git reset --hard'],
    ['git -c alias.x=\'!git reset --hard\' x', 'git reset --hard'],
    ['git -c alias.co=\'!git checkout\' co .', 'git checkout . (working-tree discard)'],
    // A '!' alias runs git, which reads the aliases of the same command: the alias r is defined for the text too.
    ['git -c alias.r="reset --hard" -c alias.b=\'!git r\' b', 'git reset --hard'],
    ['sh -c "git -c alias.r=\'reset --hard\' r"', 'git reset --hard'],
    ['find . -exec git -c alias.r=\'reset --hard\' r \\;', 'git reset --hard'],
    // An alias whose value the guard cannot read: a value with a $ (the shell that runs git may expand it, and the guard cannot tell a quoted
    // one), or a --config-env variable the command does not set.
    ['git -c alias.q=\'!git checkout "$@"\' q .', 'git alias to inspect'],
    ['git --config-env=alias.r=NOPE r', 'git alias to inspect'],
    ['git -c alias.r=\'reset $HOME\' r', 'git alias to inspect'],
    // An alias name or setting the guard cannot read: a name a shell may expand (a $ or a backtick), a -c setting without '=', a GIT_CONFIG_KEY_n with
    // no GIT_CONFIG_VALUE_n in the text, a GIT_CONFIG_PARAMETERS the guard cannot split. The subcommand is not a builtin, so it may be such an alias.
    ['N=r; git -c "alias.$N=reset --hard" r', 'git alias to inspect'],
    ['git -c "alias.$(echo r)=reset --hard" r', 'git alias to inspect'],
    ['S=\'alias.r=reset --hard\'; git -c "$S" r', 'git alias to inspect'],
    ['N=r GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.$N GIT_CONFIG_VALUE_0=\'reset --hard\' git r', 'git alias to inspect'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r git r', 'git alias to inspect'],
    ['git -c alias.r r', 'git alias to inspect'],
    ['GIT_CONFIG_PARAMETERS=bogus git r', 'git alias to inspect'],
    // An alias defined twice, a chain that does not end, and a value git does not split: each is refused, not read as one of its values.
    ['git -c alias.r=\'log\' -c alias.r=\'reset --hard\' r', 'git alias to inspect'],
    ['git -c alias.a=b -c alias.b=a a', 'git alias to inspect'],
    ['git -c alias.r=\'reset "--hard\' r', 'git alias to inspect'],
    ['git -c alias.r= r', 'git alias to inspect'],
    ['git --config-env=alias.$N=ZV r', 'git alias to inspect'],
    // A text that writes the config a git command reads: an alias or an include written by git config, an include set by -c, or a config file or
    // home that the text sets. The alias is not in the command line, so the subcommand is refused as an unknown alias.
    ['git config alias.nuke \'reset --hard\' && git nuke', 'git alias to inspect'],
    ['git config --add alias.nuke \'reset --hard\'; git nuke', 'git alias to inspect'],
    ['git -c include.path=/tmp/a.cfg nuke', 'git alias to inspect'],
    ['GIT_CONFIG_GLOBAL=/tmp/a.cfg git nuke', 'git alias to inspect'],
    ['HOME=/tmp/h git nuke', 'git alias to inspect'],
    ['export XDG_CONFIG_HOME=/tmp/x; git nuke', 'git alias to inspect'],
    // GIT_CONFIG_PARAMETERS is git's own list of the -c settings: single-quoted key=value entries.
    ['GIT_CONFIG_PARAMETERS="\'alias.r=reset --hard\'" git r', 'git reset --hard'],
    ['export GIT_CONFIG_PARAMETERS="\'alias.r=reset --hard\'"; git r', 'git reset --hard'],
    // An alias that an earlier export or assignment defines reaches the git command that find or a shell runs.
    ['export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\'; find . -exec git r \\;', 'git reset --hard'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\' find . -exec sh -c \'git r\' \\;', 'git reset --hard'],
    ['export GIT_CONFIG_PARAMETERS="\'alias.r=reset --hard\'"; find . -exec git r \\;', 'git reset --hard'],
    // A text read under one set of assignments is read again under another: the second reading runs the alias.
    ['sh -c \'git r\'; sh -c "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\' sh -c \'git r\'"', 'git reset --hard'],
    // A config source set by the git command itself (a location or an include in its prefix, or an include option) makes its non-builtin subcommand an
    // unknown alias. A config read, or a location set for another command, does not (see the allowed list).
    // The alias of a '!' text is read with the assignments of the command that runs the text: the assigned alias r reaches the git r in the text.
    // The export of the text repeats GIT_CONFIG_KEY_0, so r has more than one value and is refused as unknown.
    ['HOME=/tmp/h find . -exec git -c alias.b=\'!git nuke\' b \\;', 'git alias to inspect'],
    ['GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\' find . -exec git -c alias.b=\'!git r\' b \\;', 'git alias to inspect'],
    // A config write in a shell text marks the git commands after it: the alias it writes is not read, so they are refused as unknown.
    ['sh -c "git config alias.x \'reset --hard\'"; git x', 'git alias to inspect'],
    ['bash -c "git config alias.x \'reset --hard\'"; git x', 'git alias to inspect'],
    ['eval "git config alias.x \'reset --hard\'"; git x', 'git alias to inspect'],
    ['GIT_CONFIG_GLOBAL=/dev/null git lfs pull', 'git alias to inspect'],
    // An alias that expands to a commit with -n is the hook bypass, whatever the alias is called.
    ['git -c alias.c=\'commit -n\' c -m x', 'git commit --no-verify'],
    // GIT_CONFIG_PARAMETERS as git writes the key and the value apart.
    ['GIT_CONFIG_PARAMETERS="\'alias.r\'=\'reset --hard\'" git r', 'git reset --hard'],
    // An eval text runs in this shell, also behind command, builtin, time or a { } group: a config location it sets reaches the git command after it.
    ['eval "export HOME=/tmp/h"; git x', 'git alias to inspect'],
    ['command eval "export HOME=/tmp/h"; git x', 'git alias to inspect'],
    ['builtin eval "export HOME=/tmp/h"; git x', 'git alias to inspect'],
    ['time eval "export HOME=/tmp/h"; git x', 'git alias to inspect'],
    ['{ eval "export HOME=/tmp/h"; }; git x', 'git alias to inspect'],
    // Every word after git config is read: a key a shell may expand is refused, whatever the words after it are.
    ['sh -c \'git config "$NAME" push\'; git lfs pull', 'git alias to inspect'],
    // An option that takes a word of its own puts the key after it: every word is read, so the unreadable key after -f FILE is refused.
    ['git config --file /tmp/c.cfg "$KEY" push; git lfs pull', 'git alias to inspect'],
    // The set subcommand puts the key after it, and -t takes a word of its own: the key is read after them, so the alias write is refused.
    ['git config set alias.x \'reset --hard\'; git x', 'git alias to inspect'],
    ['git config set --global alias.co \'!git push -f\'; git co', 'git alias to inspect'],
    ['git config -t path alias.x \'reset --hard\'; git x', 'git alias to inspect'],
    // A value the guard cannot read is read as a key too: git config user.name "$NAME" in a shell text may write an alias, so the next unknown git
    // subcommand is refused. This is the known cost of that cautious rule; the workaround is a separate command.
    ['sh -c \'git config user.name "$NAME"\'; git lfs pull', 'git alias to inspect'],
    ['sh -c \'git config set user.name "$NAME"\'; git lfs pull', 'git alias to inspect'],
    ['git config set -f /tmp/c.cfg "$KEY" push; git lfs pull', 'git alias to inspect'],
    ['git config rename-section foo "$DST"; git x', 'git alias to inspect'],
  ];

  it.each(destructive)('blocks %s', async (command, label) => {
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`blocked "${label}"`);
    expect(result.stderr).toContain('You do not have authority');
  });

  it('refuses a hook-bypass commit with a message to run it without the flag, not a claim that it destroys state', async () => {
    const result = await runHook('git commit -n -m x', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git commit --no-verify"');
    expect(result.stderr).toContain('Run the commit without --no-verify or -n');
    expect(result.stderr).not.toContain('destroys or publishes');
  });

  it('refuses a hook bypass by config with a message to run the command without the setting', async () => {
    const result = await runHook('git -c core.hooksPath=/dev/null status', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git hook bypass by config (core.hooksPath)"');
    expect(result.stderr).toContain('Run the command without a core.hooksPath setting');
    expect(result.stderr).not.toContain('destroys or publishes');
  });

  it('refuses a merge with --no-verify with a message to run the merge without the flag', async () => {
    const result = await runHook('git merge --no-verify feature', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git merge --no-verify"');
    expect(result.stderr).toContain('Run the merge without --no-verify');
  });

  it('refuses a pull with --no-verify with a message to run the pull without the flag', async () => {
    const result = await runHook('git pull --no-verify origin main', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git pull --no-verify"');
    expect(result.stderr).toContain('Run the pull without --no-verify');
  });

  it('refuses a -c word that a variable names, with a message that its name can be written out literally', async () => {
    const result = await runHook('git -c "$OPT" status', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('written out literally');
  });

  // Forty substitutions nested in unquoted here-document bodies, each with an assignment of its own: the innermost git commit -n is read, and the guard answers
  // within the hook's time limit (hooks/hooks.json: 20 s for git-guardrails.mjs). The commit label is decided by the second detector, which reads the whole text
  // once: parsedSubcommands collects the substitutions of every unquoted body from that one parse, so git commit -n is found in the loop over the subcommands,
  // before scriptBodies reads any body again. The depth is under the tokenizer's nesting limit (MAX_NESTING, 64).
  it('reads forty nested substitutions in unquoted here-documents within the hook time limit', async () => {
    let text = 'git commit -n -m x';
    for (let level = 39; level >= 0; level -= 1) {
      text = `cat <<E${level}\n$(V${level}=${level} ${text}\n)\nE${level}`;
    }
    const started = Date.now();
    const result = await runHook(text, enabled);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git commit --no-verify"');
  }, 30_000);

  // The shape whose reads grow with the depth: an apostrophe in an earlier quoted here-document hides the assignments of the nest from the first detector, and
  // each level is a here-document with an assignment, whose substitution opens the next level. A body is read once per set of inherited variables, and the sets
  // differ by the path that reaches it, so the reads grow with the depth. The budget of the pass ends the walk: the command is refused within the time limit.
  it('refuses a nest of here-documents whose reads grow with depth within the hook time limit', async () => {
    let text = 'echo ok';
    for (let level = 40; level >= 1; level -= 1) {
      text = `bash <<E${level}\na_${level}=1\n: $(${text}\n)\nE${level}`;
    }
    const started = Date.now();
    const result = await runHook(`cat <<'Q'\n'\nQ\n${text}`, enabled);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "shell text too large to inspect"');
  }, 30_000);

  // The variables a text inherits are charged to the budget with each body that reads them. The assignment of about 100 kB before the here-document nest is
  // inherited by all thirty bodies, so the budget ends the walk after about twenty of them. The nest holds no git command and no alias, so the charge is the
  // only reason for the refusal.
  it('charges the variables inherited by a nest of here-documents to the budget', async () => {
    let text = 'echo ok';
    for (let level = 30; level >= 1; level -= 1) {
      text = `bash <<E${level}\n: $(${text}\n)\nE${level}`;
    }
    const started = Date.now();
    const result = await runHook(`V=${'a'.repeat(100_000)}\ncat <<'Q'\n'\nQ\n${text}`, enabled);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "shell text too large to inspect"');
  }, 30_000);

  // Each level runs the alias with one more word, so the text changes at every level: only the depth limit or the scan budget ends the chain.
  it('refuses an alias chain that grows at every level', async () => {
    const result = await runHook('git -c alias.a=\'!git a z\' a', enabled);
    expect(result.code).toBe(2);
  });

  it('refuses a commit under xargs with a message to run it as its own command, not through xargs', async () => {
    const result = await runHook('echo --no-verify | xargs git commit -m msg', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git commit --no-verify"');
    expect(result.stderr).toContain('Run the commit without --no-verify or -n');
    expect(result.stderr).toContain('Run it as its own command, not through xargs');
  });

  // The body of a here-document that a shell runs is read with the variables of the text, so an alias the text exports is read in it.
  it('refuses a commit that an exported alias runs in a here-document a shell reads', async () => {
    const command = "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ci GIT_CONFIG_VALUE_0='commit -n'\nbash <<EOF\ngit ci -m x\nEOF";
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git commit --no-verify"');
  });

  // The config location the shell sets for itself reaches the commands of its body, as it reaches the commands of a bash -c text.
  it('refuses a non-builtin subcommand in a here-document of a shell that sets its own config location', async () => {
    const result = await runHook('HOME=/tmp/h bash <<EOF\ngit ci -m x\nEOF', enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git alias to inspect"');
  });

  const allowed = [
    // The contrasts of the wrappers above: the wrapper is skipped and the command behind it is not destructive, or it is not git.
    // Git config on the command line that defines no destructive alias, or an alias the command does not run.
    'git -c user.name=x commit',
    // A wrapper that is not in this shell (sudo) runs eval in a child process, so its assignment does not reach git x.
    'sudo eval "export HOME=/tmp/h"; git x',
    'git reset --soft HEAD~1',
    'git -c alias.l=\'log --oneline\' l',
    'git -c alias.r=\'reset --hard\' status',
    'git -c alias.l=\'!git log --oneline\' l',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\' git status',
    'git -c alias.r=\'reset --hard\' -c alias.s=\'status --short\' s',
    // The contrasts of the unreadable settings: a builtin runs in place of an alias, and a setting that defines no alias is read.
    'git -c "alias.$N=reset --hard" status',
    'git -c color.ui status',
    'GIT_CONFIG_PARAMETERS=bogus git status',
    // A destructive builtin runs in place of an alias of its name, so an unreadable setting before it does not refuse it: each builtin is read.
    'git -c "alias.$N=x" push --dry-run',
    'git -c "alias.$N=x" reset --soft HEAD~1',
    'git -c "alias.$N=x" clean -n',
    'git -c "alias.$N=x" branch -d x',
    'git -c "alias.$N=x" checkout -b x',
    'git -c "alias.$N=x" restore ./file',
    // A config write of an alias or an include, and a home that a builtin runs under, are not refused for a builtin subcommand.
    'git config alias.r \'reset --hard\' && git status',
    'git -c include.path=/tmp/a.cfg status',
    'HOME=/tmp/h git status',
    'GIT_CONFIG_PARAMETERS="\'user.name=x\'" git commit',
    'GIT_CONFIG_PARAMETERS="\'alias.l=log --oneline\'" git l',
    'GIT_CONFIG_PARAMETERS="\'alias.r=reset --hard\'" git status',
    // A config read, a location or an include set for another command, a builtin or a dashed command that git ships (submodule) run in place of an alias.
    'git config --get alias.co && git co main',
    'ls src/include.ts && git lfs ls-files',
    'docker run -e HOME=/root img true; git st',
    'HOME=/tmp/ci git submodule update --init',
    'git lfs pull',
    'git -c user.name=x lfs pull',
    'GIT_CONFIG_PARAMETERS="\'user.name\'=\'x\'" git lfs pull',
    'git -c alias.log=\'reset --hard\' log',
    // Config settings that are not core.hooksPath pass, as -c, --config-env and GIT_CONFIG_* settings; a name the guard cannot read is refused only where
    // its readable start may be core.hooksPath, so alias.$N passes.
    'git -c user.name=agent commit -m msg',
    'git -c user.email=agent@example.invalid -c user.name=agent merge feature',
    'git --config-env=user.name=GIT_USER commit -m msg',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=agent git commit -m msg',
    'GIT_CONFIG_PARAMETERS="\'user.name=agent\'" git commit -m msg',
    'git -c core.hooksPathX=/dev/null status',
    'git -c "alias.$N=x" commit -m msg',
    // A merge that names no --no-verify, or whose --no-verify is the value of an option (-m "--no-verify" is a message), or is -n (--no-stat), passes.
    'git merge feature',
    'git merge --no-ff feature',
    'git merge -n feature',
    'git merge -m "--no-verify" feature',
    'git merge --no-verify-signatures feature',
    // Pull, rebase and am without the flag: -n is --no-stat in pull and rebase, a value option takes the word after it, and a message is a message.
    'git pull origin main',
    'git pull -n origin main',
    'git pull -s ours origin main',
    'git pull --depth 1 origin main',
    'git rebase -n main',
    'git rebase --onto main feature',
    'git rebase --exec "make test" main',
    'git am patch.mbox',
    'git am -p1 patch.mbox',
    'git am --directory=src patch.mbox',
    "git merge --message=$'\\u0078' feature",
    "git merge -m$'\\u0078' feature",
    // Config names in a here-document line or in a grep argument are text: they assign nothing, so the git command after them passes.
    "cat > notes.md <<'EOF'\nGIT_CONFIG_KEY_0=core.hooksPath\nGIT_CONFIG_VALUE_0=/dev/null\nEOF\ngit add notes.md",
    "cat > notes.md <<EOF\nGIT_CONFIG_KEY_0=core.hooksPath\nEOF\ngit status",
    'grep -rn GIT_CONFIG_KEY_0=core.hooksPath docs; git status',
    'grep GIT_CONFIG_PARAMETERS=core.hooksPath notes.md && git status',
    // The contrasts of the earlier assignments: the alias they define is not destructive, or the git command does not run it.
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.l GIT_CONFIG_VALUE_0=\'log --oneline\'; find . -exec git l \\;',
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0=\'reset --hard\'; find . -exec git status \\;',
    'sh -c \'git l\'; sh -c "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.l GIT_CONFIG_VALUE_0=\'log --oneline\' sh -c \'git l\'"',
    'sh -c \'export HOME=/tmp/h; npm ci\'; git lfs pull',
    'timeout 5 git status',
    'nice git log',
    'stdbuf -o0 git status',
    'xargs echo',
    'xargs echo git push',
    // The contrasts of the wrapper family: the wrapper is skipped or scanned, and what runs behind it is not git, or not destructive.
    'timeout 5 npm test',
    'nice make',
    'xargs rm',
    'xargs timeout 5 npm test',
    'xargs -I@ echo @',
    // a shell under xargs with its own -c text: the text is read, and it does not name the input, so it is not refused for the input.
    "xargs bash -c 'echo ok'",
    'sudo apt install',
    'sudo -s echo ok',
    'su user -c "echo ok"',
    'find . -name x -print',
    'strace -o /tmp/log ls',
    // The contrasts of the branches above: a replace string in an argument, a value option, a shell with its text read; what runs is not git.
    'parallel echo {} ::: a',
    'parallel -j4 echo {} ::: x',
    // Options of parallel that define nothing: a number after -P, a long option of its manual. The command is the plain program after them.
    'parallel -P4 gzip {} ::: f',
    'parallel --will-cite echo {} ::: a',
    'parallel --bar gzip {} ::: f',
    'parallel gzip {} ::: f',
    'parallel -I@ echo ok ::: a',
    'parallel -Z gzip ::: f',
    // Sources the guard reads, with a plain program: each job is the program with a value, and none is destructive.
    'parallel echo ::: 1 2 3 4 5 6 7 8 ::: a b c d e f g h',
    'parallel echo ::: A B ::: C D',
    'parallel -j4 make ::: a b',
    // A glob in the source of a program that is not git: the values are not read, and the command is not git.
    'parallel gzip ::: *.log',
    // An unknown source after a plain program: the input is its arguments, and the program is not git or a shell.
    'parallel gzip -a plik',
    'sem gzip f',
    "parallel sh -c ::: 'echo ok'",
    // parallel with a shell whose --rcfile or --init-file has a value: the -c script option is properly read.
    "parallel bash --rcfile /dev/null -c 'echo {}' ::: a",
    "parallel bash --init-file /dev/null -c 'echo {}' ::: a",
    'xargs --rep=@ echo @',
    'xargs -I X echo X',
    'xargs --replace echo {}',
    "su root --command='echo ok'",
    "fish --command 'echo ok'",
    // The contrasts of the fish and POSIX forms above: the text is read and it is not git.
    "fish -C 'echo ok'",
    "fish --init-command='echo ok'",
    "fish -C'echo ok'",
    "fish -d 1 -c 'echo ok'",
    "bash -cl 'echo ok'",
    // The options after -c end with --, or are read as options: the script after them is echo ok.
    "bash -c -- 'echo ok'",
    "bash -c -e 'echo ok'",
    // Without xargs a separator with no script after the -c runs no text, so the plain shell is allowed where xargs is refused.
    'bash -c --',
    'bash -c -',
    // A shell with its own script (-c TEXT, or a script file) reads no here-document body: the body is data for the command it names. A pipeline
    // or a group with no shell reads its body as data too, and an indented <<- body is read without its tabs, so its nested here-document closes.
    "bash -c 'cat > a.cpp' <<'EOF'\nstd::cout << x;\nEOF",
    'bash build.sh <<EOF\nstd::cout << x;\nEOF',
    "cat > \"$(sh -c 'echo f')\" <<EOF\nstd::cout << x;\nEOF",
    "bash -c 'python3 -' <<'PY'\nprint(1 << 20)\nPY",
    '(cat <<EOF) | wc -l\ngit commit -n -m x\nEOF',
    'cat <<EOF |\ngit commit -n -m x\nEOF\nwc -l',
    'bash <<-EOF\n\tcat > n.txt <<END\n\thello\n\tEND\nEOF',
    // A separator before any -c ends the options: the next word is a script file named -c, and the git text is its positional parameter.
    "bash -- -c 'git push -f'",
    "bash - -c 'git push -f'",
    // After -- the next word is the script even when it is an option word: the -c after it is a positional parameter, not a script.
    "bash -c -- --login -c 'git push -f'",
    // A bare - ends the options too: the script is the function definition, and the -c after it is a positional parameter.
    "bash -c - '-(){ :; }; -' -c 'git push -f'",
    "fish -iC 'echo ok'",
    "fish -C 'echo ok' -c 'ls'",
    "fish -D 1 -c 'echo ok'",
    // The value of --features and of --rcfile is -c, so the git form after it is a file name, not a command. Removing the value skip for these
    // options turns each into a refusal, so these lines hold the skip in place.
    "fish --features -c 'git push -f'",
    "bash --rcfile -c 'git push -f'",
    "bash -C 'git push -f'",
    "fish -c 'echo ok' -C 'echo ok'",
    "fish --command 'echo ok' -C 'echo ok'",
    // Deliberate narrowing of the earlier reading, which read the word after -oc as the script: bash and dash reject -oc with an invalid
    // option name, so the text after it does not run. Other shells are not pinned here (see PR-OPIS).
    "bash -oc 'git push -f'",
    "dash -oc 'git push -f'",
    "zsh -oerrexit -c 'ls'",
    "yash -oerrexit -c 'ls'",
    "xargs zsh -oerrexit -c 'echo ok'",
    "bash -oc pipefail 'echo ok'",
    "ksh -oc pipefail 'echo ok'",
    "zsh -o pipefail -c 'ls'",
    "sh -o pipefail -c 'make'",
    "bash -lc 'ls'",
    // tcsh -Dc: -D takes c as its value, so the word after it is a file name. The earlier reading read the -c as a script (narrowing, see PR-OPIS).
    "tcsh -Dc 'git push -f'",
    "bash -c 'echo \"$1\"'",
    "fish -c 'echo ok'",
    "eval 'echo ok'",
    // trap with one operand resets that signal, and -p prints: neither runs a text.
    "trap 'git push'",
    "trap -p 'git push' EXIT",
    'trap - EXIT',
    'trap "kill $pid" EXIT; git status',
    'command -v git',
    'function f { echo ok; }; f',
    'git status',
    '{ A=1 git status; }',
    'time ! git status',
    '{ if A=1 git status; then :; fi; }',
    // The append and subscripted forms of an assignment before the command word, as the contrast of the blocked rows above.
    'A+=1 git status',
    '{ A+=1 git status; }',
    'A[1]=x git status',
    'env A+=1 git status',
    // An append to a name no git config reads passes: PATH and an array append are not config settings, so ls and git status run.
    'PATH+=:/x ls',
    'ARGS+=(a); ls',
    // The same long word before a command that is not destructive: the assignment is skipped, and git status runs.
    `X=${'a'.repeat(600)} git status`,
    'git add -A && git commit -m "fix: safe work"',
    // A --no-verify or -n that is the value of -m or -F, or text in a quoted argument, is not the flag (the false positive that closed #1772).
    'git commit -m "--no-verify"',
    "git commit -m '-n'",
    'git commit -am "--no-verify"',
    'git commit -m -n',
    'git commit -mn',
    'git commit -m "docs: explain --no-verify"',
    'git commit --no-edit -m msg -- -n',
    'git commit --amend --no-edit',
    'git log -n 5',
    'git log -n 5 --oneline',
    'git commit -m msg',
    // The commit message is data: an ANSI-C value attached to -m, -am or --message= is not an option word, and a glued redirection is not a flag.
    "git commit -m$'a\\tb'",
    "git commit -am$'a\\n\\nb'",
    "git commit --message=$'x\\u2014y'",
    'git commit -q>/dev/null -m x',
    // The value of -F, --message and -C is the next word, and -S takes only an attached value: none of these words is the flag.
    'git commit -F -n',
    'git commit --message --no-verify',
    'git commit -C -n',
    'git commit -Sn',
    // The value of -c, -t and the long value options is the next word, whatever it is: a flag-looking value is not the flag.
    'git commit -c --no-verify',
    'git commit -t --no-verify',
    'git commit --file --no-verify',
    'git commit --author --no-verify',
    'git commit --date --no-verify',
    'git commit --template --no-verify',
    'git commit --cleanup --no-verify',
    'git commit --reuse-message --no-verify',
    'git commit --reedit-message --no-verify',
    'git commit --squash --no-verify',
    'git commit --fixup --no-verify',
    'git commit --trailer --no-verify',
    'git commit --pathspec-from-file --no-verify',
    'echo git commit --no-verify',
    "printf '%s\\n' 'git commit -n'",
    'echo git push',
    'echo "git push"',
    "echo 'git push'",
    "echo '$(git push)'",
    'echo "\\$(git push)"',
    'echo "\\`git push\\`"',
    'echo "$(printf \'git push\')"',
    "printf '%s\\n' 'git reset --hard'",
    'echo git push\ngit status',
    'git status\necho "push is ready"',
    'git push --dry-run origin main',
    'cat <<EOF\na\\\nb\nEOF\necho done',
    'echo a \\\n> out.txt', 'echo a >\\\nout.txt', 'echo a \\\n| wc -l',
    'git push -n origin main',
    'git pushd',
    'git reset --soft HEAD~1',
    'git reset --so HEAD~1',
    'git reset --soft HEAD~1\necho --hard',
    'git reset -- --hard',
    'git clean -n',
    'git clean -nf',
    'git clean --dr -f',
    'git clean --ex -f',
    'git clean --exclude=x -n',
    'git clean --no-dry-run --dr -f',
    'git clean -fn',
    'git clean -n\necho -f',
    'git clean -n -- -f',
    'git clean -- -f',
    'git clean -e -f',
    'git branch -d merged-branch',
    'git branch --del merged-branch',
    'git branch --f --delete merged-branch',
    'git branch -- --delete --force',
    'git branch --format -D',
    'git branch --form -D',
    'git branch --so -D',
    'git branch --sort=-D',
    'git checkout .github/workflows/ci.yml',
    'git checkout ./path',
    'git checkout -- ./path',
    'git restore src/foo.ts',
    'git restore ./file',
    'git restore -- ./file',
    // Near-misses of the whole-tree pathspecs: a single path under the tree, a root-relative path, and a commit that carries -c.
    'git checkout ./src/file.ts',
    'git checkout -- path',
    'git checkout :/src/file.ts',
    'git restore ./src/file.ts',
    'git restore -- :/src/file.ts',
    // Near-misses that name less than the tree: a glob with a name in it, a glob under a directory, a star over one level, a `..`
    // that stays in the tree, a dot-file, and a value option whose value is not a pathspec.
    "git checkout '*.ts'",
    "git checkout -- '**/*.ts'",
    'git checkout ./src/*',
    "git checkout -- '*/*'",
    "git checkout -- ':/src/*'",
    "git checkout -- ':(top)src/file.ts'",
    'git checkout -- ./.gitignore',
    'git checkout -- src/../README.md',
    'git checkout -- ../src',
    'git checkout HEAD src/file.ts',
    'git restore --source HEAD src/file.ts',
    'git restore -s HEAD ./src/file.ts',
    "bash -c 'git checkout ./src/file.ts'",
    // Substitutions: the guard cannot read what they print, so the empty word they leave names nothing, before `--` in checkout, after `--`, and in restore.
    'git checkout $(git merge-base HEAD main)',
    'git checkout "$(git describe --tags --abbrev=0)"',
    'git checkout -b fix/x $(git rev-parse HEAD)',
    'git checkout $(git symbolic-ref --short HEAD)',
    'git checkout main $(true)',
    'git checkout -- $(git diff --name-only)',
    'git checkout -- "$(git diff --name-only)"',
    'git restore $(git diff --name-only)',
    'git restore "$(git diff --name-only)"',
    // Exclude magic next to a positive pathspec after `--` narrows that pathspec; it does not name the tree.
    "git checkout -- src ':!src/gen'",
    "git checkout main -- src ':(exclude)src/x'",
    // Pathspecs that name less than the tree: a star or a question mark inside a name, and `**/*` without glob magic.
    "git checkout -- '*.ts'",
    'git checkout -- src/*',
    "git checkout -- '?.md'",
    "git checkout -- '**/*'",
    'git -c user.name=x commit',
    'git --no-pager log --oneline -5',
    'git --no-pager push --dry-run origin main',
    'git --git-dir push status',
    'git checkout main >.',
    "git commit -m 'git push later'",
    "echo $'git push'",
    'ls -la',
    // Incomplete input: an open double quote and an open ANSI-C word. Neither detector may throw.
    'git status "',
    "git $'x",
    // Decoded words that are not git's command or subcommand, and an escape in a commit message, which is not a destructive argument.
    "git $'status'",
    "echo $'\\x70ush'",
    "git commit -m $'fix\\n\\nbody'",
    // An undecodable escape in the value of -m is not read as an option word.
    "git commit -m $'a\\qb'",
    // Regressions of the second detector: a descriptor redirection on a command that is not git, and a dry run in a group.
    'echo {fd}>x git push',
    '{ git push --dry-run; }',
    // The same texts with a quoted here-document word: bash does not expand a quoted body, so nothing runs. These are the
    // controls of the blocks above.
    "cat <<'EOF'\nit's $(git push origin main)\nEOF",
    "cat <<\"EOF\"\nit's $(git push origin main)\nEOF",
    "cat <<\\EOF\nit's $(git push origin main)\nEOF",
    "cat <<-'EOF'\n\tit's $(git push origin main)\n\tEOF",
    "cat <<'EOF'\nit's `git push origin main`\nEOF",
    "echo `cat <<'EOF'\nit's $(git push origin main)\nEOF\n`",
    "cat <<'EOF'\ndon't $(( $(git push origin main) ))\nEOF",
    // The usual form of a commit message: a quoted here-document inside a command substitution inside double quotes.
    "git commit -m \"$(cat <<'EOF'\nit's $(git push origin main)\nEOF\n)\"",
    // A quoted here-document body with an apostrophe and a quoted -n or --no-verify is data, not the flag.
    "git commit -m \"$(cat <<'EOF'\nfix: the hook's \"head -n 5\" check\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nfix: don't run \"git log -n 5\" twice\nEOF\n)\"",
    "echo \"$(cat <<'EOF'\nit's $(echo hi)\nEOF\n)\"",
    // A here-document that no shell runs is data for cat or git: a hook-bypass text or an apostrophe in its body is not the flag.
    'cat > msg.txt <<EOF\ngit commit --no-verify -m x\nEOF',
    "cat > msg.txt <<'EOF'\ngit commit -n -m x\nEOF",
    'cat > msg.txt <<EOF\ndon\'t use --no-verify\nEOF',
    "git commit -F - <<'EOF'\nfix: don't run git commit -n\nEOF",
    // The same shape with other quoted delimiters, and with a parenthesis or '#' in the body of a substitution in an array assignment: the body is data.
    `git commit -m "$(cat <<"EOF"\nit's $(git push origin main)\nEOF\n)"`,
    `a=("$(cat <<\\EOF\n# it's $(git push origin main)\nEOF\n)")`,
    `a=("$(cat <<'EOF'\n# (it's) $(git push origin main)\nEOF\n)")`,
    // A quoted delimiter written in pieces is quoted too: bash removes the quotes of the delimiter word.
    `cat <<E"O"F\nit's $(git push origin main)\nEOF`,
    "cat <<$'EOF'\nit's $(git push origin main)\nEOF",
    // The same with an ANSI-C escape in the delimiter: E\x4fF is EOF. The body is data, and a command after the closing line is read as a command.
    "cat <<$'E\\x4fF'\nit's $(git push origin main)\nEOF",
    "cat <<$'E\\x4fF'\nit's $(echo hi)\nEOF\necho ok",
    // The apostrophe in ${...} of a quoted body is data too: nothing is expanded there.
    "cat <<'EOF'\n${x:-it's $(git push origin main)}\nEOF",
    "cat <<\"EOF\"\n${x:-'$(git push origin main)'}\nEOF",
    // A process substitution in an array assignment is read as a command: only a destructive one is blocked there. The
    // apostrophe keeps the splitter in quote mode, as in the blocks above, so the second detector decides these.
    "cat <<EOF\ndon't\nEOF\na=(<(git status))",
    "cat <<EOF\ndon't\nEOF\na=(x<(git status))",
    "cat <<EOF\ndon't\nEOF\na=(x<(git push --dry-run))",
    // A '#' that starts a word of an array assignment (after the '(' or after a blank, the '+=' form included) is a comment: bash runs
    // nothing in it. The apostrophe keeps the splitter in quote mode, so the rows after a here-document are decided by the second detector.
    'a=(# $(git push origin main)\n true)',
    "cat <<EOF\ndon't\nEOF\na=(# $(git push origin main)\n true)",
    "cat <<EOF\ndon't\nEOF\na=(x #$(git push origin main)\n true)",
    "cat <<EOF\ndon't\nEOF\na+=(# $(git push origin main)\n true)",
    // A ')' after the comment mark of an array assignment closes nothing: the comment runs to the end of the line, and the group ends on the next line.
    'a=(# ) $(git push origin main)\n)',
    "cat <<EOF\ndon't\nEOF\na=(# ) $(git push origin main)\n)",
    // A '#' after the closing parenthesis of an extglob group in an array assignment is a comment again: the group's own level is back.
    'a=(@(x) # $(git push origin main)\n y)',
    "cat <<EOF\ndon't\nEOF\na=(@(x) # $(git push origin main)\n y)",
    // Both nested groups closed: the '#' is at the level of the array again, so it starts a comment.
    'a=(@(@(x)) # $(git push origin main)\n y)',
    "cat <<EOF\ndon't\nEOF\na=(@(@(x)) # $(git push origin main)\n y)",
    // The control of the ambiguity rule below: an arithmetic expansion without an apostrophe reads the same way both ways.
    'echo $[ 1 + 2 ]',
    // Plain arithmetic: the two readings of the end agree, so these pass as they did before the end was read twice.
    'echo $((1+2))',
    '((i++))',
    'for ((i=0;i<3;i++)); do :; done',
    'echo $[x+1]',
    '(cd x && ls)',
    '( (ls) )',
    // A backslash-newline after an expression, outside the text read for its end, is not part of the expression: the command passes.
    'echo $((1+2)) \\\n ls',
    // A ')' inside a backtick text of an expression is text in both readings: the expression ends at the last '))' and nothing is ambiguous.
    "echo $(( `echo ')'` ))",
    // An apostrophe inside a substitution in double quotes is text of the substitution: both readings end at the same '))'.
    "echo $(( $(echo \"it's\" | wc -c) ))",
    // The same text in double quotes, in a here-document body and in an arithmetic expansion starts no substitution, so bash runs none of it;
    // the ordinary expansions of ${...} and $[...] pass as well.
    'echo "${x:-<(git push origin main)}"',
    'echo "${x:-<(sort a)}"',
    "cat <<EOF\ndon't ${x:-<(git push origin main)}\nEOF",
    'echo $[1<(2)]',
    'echo $(( ${x:-<(2)} ))',
    'echo ${x:-default}',
    'echo $[1+2]',
    // A $'...' in a parameter operand with no substitution and no structure character reads the same in both readings of its apostrophe.
    "cat <<EOF\n${l%$'\\r'} ${x:-$'\\n'}\nEOF",
    'echo "${l%$\'\\r\'} $(echo a)"',
    // Unquoted, a $'...' in an operand is an ANSI-C word, as in a command; a quoted here-document body is data.
    "echo ${x:-$'a$b'}",
    "echo $(( $'()' ))",
    "cat <<'EOF'\n${x:-$'$(git push origin main)'}\nEOF",
    "cat <<\"EOF\"\n${x:-$'$(git push origin main)'}\nEOF",
    // Outside a here-document and quotes, an ANSI-C word is an argument as before.
    "echo $'a\\nb'",
    // The omc commands that only list, or roll back a path without --force (the dirty-tree refusal of the command stays): not blocked.
    'omc checkpoint list',
    'omc checkpoint rollback abc123',
    'npx omc checkpoint list',
    'npx -y -p oh-my-claude-sisyphus omc checkpoint rollback abc123',
    'echo omc undo',
    // The graph approvals without --force: a rollback without --force refuses a dirty tree itself; a denial without rollback changes no tree.
    'omc graph approvals decide r1 a1 denied',
    'omc graph approvals decide r1 a1 denied --rollback abc123',
    'omc graph approvals list',
    // The node scripts that are not omc, and the npm commands that are not exec.
    'node bridge/cli.cjs checkpoint list',
    'node scripts/build.mjs undo',
    'bunx prettier --check .',
    'npm install -p oh-my-claude-sisyphus',
  ];

  it.each(allowed)('allows %s', async (command) => {
    const result = await runHook(command, enabled);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('allows a long tail of -c options without recursing', async () => {
    const command = `bash ${'-c '.repeat(3000)}'echo ok'`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('allows a long tail of -c clusters without exceeding the argument limit', async () => {
    const command = `bash ${Array(130000).fill('-cc').join(' ')} 'echo ok'`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });
  it('blocks a push behind a long tail of -c clusters', async () => {
    const command = `bash ${Array(130000).fill('-cc').join(' ')} 'git push origin main'`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git push"');
  });


  it('bounds the script text accumulated by a long option scan', async () => {
    const huge = `bash ${Array(15).fill(`-${'c'.repeat(8500)}`).join(' ')} 'echo ok'`;
    const result = await runHook(huge, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('shell text too large to inspect');
    const withPush = await runHook(`${huge}; git push -f`, enabled);
    expect(withPush.code).toBe(2);
    expect(withPush.stderr).toContain('blocked "git push"');
    const splitterOnly = await runHook(huge.replace(' ', '\u00a0'), enabled);
    expect(splitterOnly.code).toBe(2);
    expect(splitterOnly.stderr).toContain('blocked "shell text too large to inspect"');
  });

  it('bounds generated commands from a semicolon-heavy -c option scan', async () => {
    const command = `bash -c '-${'c;'.repeat(3000)}' || :; g$'it' push -f`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "');
  });

  it('bounds the candidate count independently of text size', async () => {
    const command = `bash ${Array(150000).fill('-cc').join(' ')} 'echo ok'`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "shell text too large to inspect"');
  });

  it('charges raw suffix length before resolving positional parameters', async () => {
    const command = `bash -c '-${'c'.repeat(100000)}${'x'.repeat(2000000)}$@' unused || :; g$'it' push -f`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "');
  });

  it('shares the expansion budget across the entire command', async () => {
    const command = `${`bash -c '-${'c;'.repeat(1400)}' || :; `.repeat(12)}g$'it' push -f`;
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "');
  });

  it('bounds the scan work of expanded option suffixes under the hook deadline', async () => {
    const command = `bash -c '-${'c'.repeat(20)}; find ${'git '.repeat(24000)}' || :; g$'it' push -f`;
    const child = spawn('node', [runner, script], {
      cwd: root,
      env: childEnvironment(enabled),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const startedAt = performance.now();
    const exit = new Promise<{ code: number | null; elapsedMs: number }>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, elapsedMs: performance.now() - startedAt }));
    });
    child.stdin.write(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: root }));
    child.stdin.end();
    const result = await exit;
    expect(result.code).toBe(2);
    expect(stderr).toContain('blocked "');
    expect(result.elapsedMs).toBeLessThan(10000);
  }, 40000);

  // A single quote is data in $[...], $((...)) and ((...)): bash expands the substitution between two quotes there. The unquoted
  // here-document bodies below are expanded, so their substitutions run.
  it.each([
    ["echo $[ '$(git push origin main)' ]", 'git push'],
    ["echo $(( '$(git push origin main)' ))", 'git push'],
    ["(( '$(git push origin main)' ))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho $[ '$(git push origin main)' ]", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho $(( '$(git push origin main)' ))", 'git push'],
    ["cat <<EOF\ndon't\nEOF\n(( '$(git push origin main)' ))", 'git push'],
    ['git commit -m "$(cat <<EOF\nit\'s $(git push origin main)\nEOF\n)"', 'git push'],
    ['a=("$(cat <<EOF\n# (it\'s) $(git push origin main)\nEOF\n)")', 'git push'],
    // A push after a $( or a backtick that the splitter cannot close: the splitter takes nothing after it, the second detector reads it.
    ["echo \"$(cat <<'EOF'\nit's\nEOF\n)\" \"$(git push origin main)\"", 'git push'],
    ["echo \"$(cat <<'EOF'\nit's\nEOF\n)\" \"`git push origin main`\"", 'git push'],
    ["echo \"$(cat <<'EOF'\nfoo (\nEOF\n) $(git push origin main)\"", 'git push'],
    ["echo \"$(echo hi # it's\n) $(git push origin main)\"", 'git push'],
    ["echo \"$(echo $'it\\'s') $(git push origin main)\"", 'git push'],
    // A substitution in a $[...] nested in another one, in double quotes or in ${...}: the apostrophe is data there, so it is read.
    // An unclosed $[...] has no end, so it is refused as ambiguous.
    ["echo $[ $[ '$(git push origin main)' ] ]", 'git push'],
    ['echo "$[ \'$(git push origin main)\' ]"', 'git push'],
    ["echo ${x:$[ '$(git push origin main)' ]}", 'git push'],
    ["echo $[ '$(git push origin main)'", 'ambiguous arithmetic end to inspect'],
    // An apostrophe in $[...] that gives the two readings of the end different ends: bash may close the expression at either ']',
    // so the guard refuses the command as ambiguous. After a here-document's apostrophe the splitter is blind, so the second detector decides.
    ["echo $[ ']' ]; git push origin main", 'git push'],
    ["echo $[ '[' ]; git push origin main", 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho $[ ']' ]; git push origin main", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\ndon't\nEOF\necho $[ '[' ]; git push origin main", 'ambiguous arithmetic end to inspect'],
    // The same for $((...)) and (( )): the apostrophe is a quote in one reading of the end and data in the other.
    ["cat <<EOF\ndon't\nEOF\necho $(( ')' )); git push origin main", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\ndon't\nEOF\n(( ')' )); git push origin main", 'ambiguous arithmetic end to inspect'],
    // The ambiguity inside backticks reaches the guard: the backtick text is read by its own tokenizer, and its error counts.
    ["echo `cat <<EOF\ndon't\nEOF\necho $[ ']' ]; git push origin main`", 'ambiguous arithmetic end to inspect'],
    // An unclosed $[ or an apostrophe that gives the two readings of the end different ends: bash reads no end or two, so refused (no push here).
    ['echo $[ 1 + 2', 'ambiguous arithmetic end to inspect'],
    ["echo $[ '[' ]", 'ambiguous arithmetic end to inspect'],
    ["echo $(( ')' ))", 'ambiguous arithmetic end to inspect'],
    ["(( ')' ))", 'ambiguous arithmetic end to inspect'],
    // The scan of $((...)) and (( )) stops at 2000 characters before the end of the text: refused, not read as two subshells.
    ["echo $(( '$(git push origin main)' " + ' '.repeat(2100) + '))', 'ambiguous arithmetic end to inspect'],
    ["(( '$(git push origin main)' " + ' '.repeat(2100) + '))', 'ambiguous arithmetic end to inspect'],
    // Double quotes are read in both readings of the end: the substitution in them is the expression's text and runs.
    ['echo $(( "a))b \'$(git push origin main)\' c" ))', 'git push'],
    ['(( "a))b \'$(git push origin main)\' c" ))', 'git push'],
    // A backslash-newline inside the opener: bash joins it into $[ and reads an expression, this lexer does not, so the text is refused where it is found.
    ["echo $\\\n[ 1 + 2 ]", 'ambiguous arithmetic end to inspect'],
    // An expression or a command that reaches the end of the text before its end has no end in either reading, so it is refused.
    ['echo $((1+2)', 'ambiguous arithmetic end to inspect'],
    ['((x', 'ambiguous arithmetic end to inspect'],
    // A backslash-newline between $ and an apostrophe: bash joins them and reads an ANSI-C word, so the substitution after it runs.
    ["echo $\x5c\n'\x5c'\x5c'' $(git push origin main) \x5c'", 'ambiguous arithmetic end to inspect'],
    // The same with a backslash-newline inside the openers of $(( and ((, as for $[ above.
    ['echo $\x5c\n(( 1 ))', 'ambiguous arithmetic end to inspect'],
    ['(\x5c\n( 1 ))', 'ambiguous arithmetic end to inspect'],
    // A ')' inside a backtick text of an expression, and a backslash-escaped ')', are read the same in both readings: the substitution after them runs.
    ["echo $(( `echo ')'` $(git push origin main) ))", 'git push'],
    ["echo $(( a\x5c)) $(git push origin main) ))", 'git push'],
    // A backslash-newline between the two ')' that close $(( or (( is joined by bash into '))': the expression ends after the quoted text and the
    // substitution in it runs. This lexer does not join it, so the text is refused where the end is read (the same for (( ).
    ["echo $(( '$(git push origin main)' )\\\n)", 'ambiguous arithmetic end to inspect'],
    ["(( '$(git push origin main)' )\\\n)", 'ambiguous arithmetic end to inspect'],
    // Over-block, no push here: a backslash-newline inside an expression is refused by the same rule (bash runs nothing in this text).
    ['echo $((1+\\\n2))', 'ambiguous arithmetic end to inspect'],
    // A backslash-newline between $ and ( is joined by bash into a command substitution, and the command in it runs. The splitter does
    // not read a substitution inside double quotes, so the tokenizer reads the joined one (the example of the review thread).
    ['echo "$\\\n(git push origin main)"', 'git push'],
    // The next two are controls: the splitter blocks them as well, so they do not show the tokenizer's reading.
    ['echo "$\\\n{x:-$(git push origin main)}"', 'git push'],
    ['cat <<EOF\n$\\\n(git push origin main)\nEOF', 'git push'],
    // A backslash-newline between $ and a double quote is joined into $" by bash, so the quote after it does not close the string: refused where it is found.
    ['echo "x$\\\n"y"; git push origin main', 'ambiguous arithmetic end to inspect'],
    // A backslash-newline between $ and a double quote outside quotes: bash reads $" there, and the text holds no command. A cost, not a push.
    ['echo $\\\n"x"', 'ambiguous arithmetic end to inspect'],
    // A backslash-newline between < and ( in an extglob group: bash reads a process substitution there. The text holds no command, so this is a cost.
    ['echo @(<\\\n(x))', 'ambiguous arithmetic end to inspect'],
    // An unquoted ${...} holds a process substitution that bash runs. The splitter finds the command after its '(' unless an apostrophe in a
    // here-document body hides the rest of the line from it; then the tokenizer refuses the '<(' or '>(', joined by a backslash-newline or not.
    ['echo ${x:-<(git push origin main)}', 'git push'],
    ['echo ${x:->(git push origin main)}', 'git push'],
    ["cat <<EOF\ndon't\nEOF\necho ${x:-<(git push origin main)}", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\ndon't\nEOF\necho ${x:->(git push origin main)}", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\ndon't\nEOF\necho ${x:-<\\\n(git push origin main)}", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\ndon't\nEOF\necho ${x:-${y:-<(git push origin main)}}", 'ambiguous arithmetic end to inspect'],
    ['echo ${x:-<(sort a)}', 'ambiguous arithmetic end to inspect'],
    // A $'...' in a parameter operand of a here-document body or of $[...] is data for bash where its apostrophe is not a quote, so a
    // substitution in it runs. The splitter reads that apostrophe as a quote and finds nothing, so the second detector refuses the text
    // as ambiguous, with the arithmetic label that the other $' openers use. The first row is the example of the review.
    ["cat <<EOF\n${x:-$'$(git push origin main)'}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x:-$'`git push origin main`'}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x:=$'$(git push origin main)'}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x#$'$(git push origin main)'}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x/$'$(git push origin main)'/y}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x:-${y:-$'$(git push origin main)'}}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n$[ $'$(git push origin main)' ]\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n$(( $'$(git push origin main)' ))\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x:+$'$(git push origin main)'}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x:?$'$(git push origin main)'}\nEOF", 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x%$'$(git push origin main)'}\nEOF", 'ambiguous arithmetic end to inspect'],
    // A '}' inside the ANSI-C word ends the expansion when the apostrophe is data, not in the ANSI-C reading: the two readings differ, so the text is refused.
    ['echo "${x:-$\'}\'}"', 'ambiguous arithmetic end to inspect'],
    ["cat <<EOF\n${x:-$'}'}\nEOF", 'ambiguous arithmetic end to inspect'],
    // In double quotes a plain apostrophe is text: the substitution between two of them runs, and the splitter finds it.
    ['echo "${x:-\'$(git push origin main)\'}"', 'git push'],
    // The text of a back quote is read the same way: a refusal of its ANSI-C word reaches the outer text. The splitter finds no push in it.
    ["cat <<EOF\n`echo \"${x:-$'}'}\"`\nEOF", 'ambiguous arithmetic end to inspect'],
    // The splitter reads the push in the back quote text first, so its label is shown. The parser test pins the refusal of the same text.
    ["cat <<EOF\n`echo \"${x:-$'$(git push origin main)'}\"`\nEOF", 'git push'],
    // Unquoted, the ANSI-C word of an arithmetic expansion or of (( )) is text, so the substitution in it runs: no refusal, the push is a subcommand.
    ["echo $(( $'$(git push origin main)' ))", 'git push'],
    ["(( $'$(git push origin main)' ))", 'git push'],
    // Over-block, no push here: a structure character in such a word refuses the text too.
    ['echo "${x:-$\'a$b\'}"', 'ambiguous arithmetic end to inspect'],
  ])('blocks %s', async (command, label) => {
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`blocked "${label}"`);
    expect(result.stderr).toContain('You do not have authority');
  });

  // The splitter may find the push inside a double-quoted substitution before the second detector reads the text: either label is a block.
  it.each([
    'echo "${x:-$\'$(git push origin main)\'}"',
    'echo "$(( $\'()\' ))"',
  ])('blocks %s whichever detector finds it first', async (command) => {
    const result = await runHook(command, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/blocked "(git push|ambiguous arithmetic end to inspect)"/);
  });

  // The (( ... )) and $((...)) scans of one command share one budget: the expression that runs past it is refused, not read as two subshells.
  it('refuses a command whose (( ... )) scans run past the budget of the text', async () => {
    const expression = `$((${' '.repeat(1990)}1)) `;
    const result = await runHook(`echo ${expression.repeat(60)}`, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "ambiguous arithmetic end to inspect"');
  });

  // Nested backticks with (( ) and $[ openers: the texts share the budget of the command, so the nest is read in linear time and refused as ambiguous.
  it('refuses nested backticks with (( and $[ openers as ambiguous', async () => {
    const escape = (s: string) => s.replace(/[\x5c`]/g, '\x5c$&');
    let text = 'echo done';
    for (let level = 0; level < 6; level++) text = '(( $[ '.repeat(8) + '`' + escape(text) + '`';
    const result = await runHook(text, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "ambiguous arithmetic end to inspect"');
  });

  // A text nested past the tokenizer limit is refused whatever it holds: the guard cannot read its end, so it cannot tell.
  it('refuses a substitution nest deeper than the tokenizer limit even when it holds no git command', async () => {
    const result = await runHook(`echo ${'$('.repeat(70)}true${')'.repeat(70)}`, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "nest too deep to inspect"');
  });

  // The splitter reads a nest of any depth, so a git command in it is found first and keeps its own label.
  it('blocks a substitution nest deeper than the tokenizer limit that holds git push with the splitter label', async () => {
    const result = await runHook(`echo ${'$('.repeat(70)}git push${')'.repeat(70)}`, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git push"');
  });

  // The apostrophe of a here-document body hides the rest of the line from the splitter, so only the second detector can see
  // the nest. It must refuse it too, with the same label, instead of letting it through.
  it('refuses a too-deep nest behind an apostrophe in an unquoted here-document body', async () => {
    const result = await runHook(`cat <<EOF\ndon't\nEOF\necho ${'$('.repeat(65)}git push origin main${')'.repeat(65)}`, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "nest too deep to inspect"');
  });

  // The array group takes no nesting level: 64 substitutions in it are read, so the text after it is read too and passes; 65 pass the
  // tokenizer limit and are refused whatever follows (the splitter finds no git command in either text).
  it('reads the text after 64 nested substitutions in an array assignment', async () => {
    const result = await runHook(`a=(${'$('.repeat(64)}x${')'.repeat(64)}); echo done`, enabled);
    expect(result.code).toBe(0);
  });

  it('refuses the text after 65 nested substitutions in an array assignment, past the tokenizer limit', async () => {
    const result = await runHook(`a=(${'$('.repeat(65)}x${')'.repeat(65)}); echo done`, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "nest too deep to inspect"');
  });

  // A shell heredoc at depth 60, under the tokenizer limit: its body is read at that depth and refused with the commit label. The walk
  // enters each nested list once, so the depth costs no more than the text does and the test finishes within its timeout.
  it('refuses a shell heredoc nested 60 substitutions deep with the commit label', async () => {
    const result = await runHook(`echo ${'$('.repeat(60)}bash <<EOF\ngit commit --no-verify -m x\nEOF\n${')'.repeat(60)}`, enabled);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('blocked "git commit --no-verify"');
  });

  it('registers the guard script as the PreToolUse hook of Bash, PowerShell, Monitor and the sandbox tools, with a twenty-second timeout', () => {
    const manifest = JSON.parse(
      readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8'),
    ) as {
      hooks: {
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string; args?: string[]; timeout: number }>;
        }>;
      };
    };
    const guardEntries = manifest.hooks.PreToolUse.filter(({ hooks }) =>
      hooks.some(({ args }) => args?.includes('${CLAUDE_PLUGIN_ROOT}/scripts/git-guardrails.mjs')),
    );

    expect(guardEntries.map(({ matcher }) => matcher)).toEqual([
      'Bash|Monitor|mcp__plugin_oh-my-claudecode_t__sandbox_run|mcp__plugin_oh-my-claudecode_t__sandbox_batch|mcp__t__sandbox_run|mcp__t__sandbox_batch',
      'PowerShell',
    ]);
    for (const entry of guardEntries) {
      expect(entry.hooks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'command',
            command: 'node',
            args: expect.arrayContaining(['${CLAUDE_PLUGIN_ROOT}/scripts/git-guardrails.mjs']),
            timeout: 20,
          }),
        ]),
      );
    }
  });

  it.each([
    ['$result = git reset --hard HEAD', 2],
    ['$résultat = git reset --hard HEAD', 2],
    ['$script:結果 =<# capture #> git reset --hard HEAD', 2],
    ["$résultat = 'git reset --hard HEAD'", 0],
    ['$a, $b = git reset --hard HEAD', 2],
    ['$a,$b = git status', 0],
    ['Write-Host ok\rgit reset --hard HEAD', 2],
    ["Write-Host 'ok\rgit reset --hard HEAD'", 0],
    [`Write-Host "$(Write-Output @('a',# )\n'b'); git reset --hard HEAD)"`, 2],
    [`Write-Host "$('x',# )\n'y'; git reset --hard HEAD)"`, 2],
    [`Write-Host "$(Write-Output 'x',# )\n'y'; git reset --hard HEAD)"`, 2],
    [`Write-Host "$(Write-Output 'x',# git reset --hard HEAD\n'y')"`, 0],
    [`Write-Host "$(git status a,#tag; git reset --hard HEAD)"`, 2],
    [`Write-Host "$('x',# git reset --hard HEAD\n'y')"`, 0],
    ['git --% -C #repo reset --hard HEAD', 2],
    ['git `\n--% -C #repo reset --hard HEAD', 2],
    ['git `\r\n`\r\n--% -C #repo reset --hard HEAD', 2],
    ['git status file` \n--% ; git reset --hard HEAD', 2],
    ['git status file` `\n--% ; git reset --hard HEAD', 2],
    [`git @('reset', ('--hard'), 'HEAD')`, 2],
    [`git @(('reset'),('--hard'),'HEAD')`, 2],
    [`git @(('status'),('HEAD'))`, 0],
    [`git reset "$('--hard';)" HEAD`, 2],
    [`git reset @"\n$('--hard';)\n"@ HEAD`, 2],
    [`git reset "$('--soft';)" HEAD`, 0],
    ['git --% -C .\\ reset --hard HEAD', 2],
    ['git --% -C .\\\\\tstatus', 0],
    ['git --% -C "#my repo" reset "--hard" HEAD', 2],
    ['git --% status; git reset --hard HEAD', 0],
    ['git status file` --% ; git reset --hard HEAD', 2],
    ['git status file`\t--% ; git reset --hard HEAD', 2],
    ['git status file`` --% ; git reset --hard HEAD', 0],
    ['Write-Host --% $(git reset --hard HEAD)', 0],
    ['git --% status #repo | git reset --hard HEAD', 2],
    ['git --% status #repo\r\ngit reset --hard HEAD', 2],
    ['[string]$result = git reset --hard HEAD', 2],
    ['$result = @{ Value = $null }; $result.Value = git reset --hard HEAD', 2],
    ['$result = @($null); $result[0] = git reset --hard HEAD', 2],
    ['$result.Items[$i].Value = git reset --hard HEAD', 2],
    ["$result[0] = 'git reset --hard HEAD'", 0],
    ["&('git') reset --hard HEAD", 2],
    ["&('git') status", 0],
    ['git status; [System.String[]] $result = git reset --hard HEAD', 2],
    ["[string]$result = 'git reset --hard HEAD'", 0],
    ['git restore --source="HEAD" . --worktree', 2],
    ["Write-Host 'done'; . git reset --hard HEAD", 2],
    ['$result = @{ Reset = git reset --hard HEAD }', 2],
    ["$result = @{ Safe = git status; 'Reset' = git reset --hard HEAD }", 2],
    ["$result = @{ Message = 'git reset --hard HEAD' }", 0],
    ["git reset @('--hard') HEAD", 2],
    ["git @('reset', '--hard', 'HEAD')", 2],
    ["git @(@('reset', '--hard', 'HEAD'))", 2],
    ["git @('reset'; @('--hard', 'HEAD'))", 2],
    ["git @(@('push', 'origin', 'main', '--dry-run'))", 0],
    ["$commands = @(@('git', 'push', 'origin', 'main'))", 0],
    ["git @('reset', `\n'--hard', 'HEAD')", 2],
    ["git ('reset', `\r\n'--hard', 'HEAD')", 2],
    ["git @('push', 'origin', 'main', `\n'--dry-run')", 0],
    ['# note\rgit reset --hard HEAD', 2],
    ['# git reset --hard HEAD\rgit status', 0],
    ["git ('reset', '--hard', 'HEAD')", 2],
    ["git ('push', 'origin', 'main', '--dry-run')", 0],
    ["$commands = ('git', 'push', 'origin', 'main')", 0],
    ["git @('reset'; '--hard'; 'HEAD')", 2],
    ["git $('reset'; '--hard'; 'HEAD')", 2],
    ["git reset $('--hard';) HEAD", 2],
    ["git $('push'\n'origin'\n'main'\n'--dry-run')", 0],
    ["git @('reset' # note\r\n '--hard'\r\n 'HEAD')", 2],
    ["git @('push'; 'origin'; 'main'; '--dry-run')", 0],
    ["@('git'; 'push'; 'origin'; 'main')", 0],
    ['Write-Host "${$(#} $(git reset --hard HEAD))"', 2],
    ['Write-Host "$$(# $(git reset --hard HEAD)\n)"', 2],
    ['Write-Host @"\n$$(# $(git reset --hard HEAD)\n)\n"@', 2],
    ['Write-Host "$$(git reset --hard HEAD)"', 0],
    ['Write-Host @"\n${$(#} $(git reset --hard HEAD))\n"@', 2],
    ['Write-Host "${$(git reset --hard HEAD)}"', 0],
    ['git push origin main --dry-run\r\n', 0],
    ['git reset --hard\r\n', 2],
    ["$commands = @('git', 'push', 'origin', 'main')", 0],
    ["@('git', 'push', 'origin', 'main')", 0],
    ["git status; @('git', 'push')", 0],
    ["$commands = @('git', \"$(git reset --hard HEAD)\")", 2],
    ["$result = git @('reset', '--hard')", 2],
    ['Write-Host ${a #b}; git reset --hard HEAD', 2],
    ['Write-Host "$(Write-Host ${a #b}; git reset --hard HEAD)"', 2],
    ['Write-Host ${a `} #b}; git reset --hard HEAD', 2],
    ["git reset @('--soft') HEAD", 0],
    ['git status; $script:result=git reset --hard HEAD', 2],
    ['if ($true) { ${result} += git reset --hard HEAD }', 2],
    ['$result = git status', 0],
    ["$result = 'git reset --hard HEAD'", 0],
    ['Write-Host $result = git reset --hard HEAD', 0],
    // PowerShell does not nest block comments: the first #> ends the comment, and a # after a space starts a line comment, so the reset on the first line is commented out while the other two run it.
    ['<# outer <# inner #> data #>; git reset --hard HEAD', 0],
    ['<# outer <# inner #>; git reset --hard HEAD #>; git status', 2],
    ['<# outer <# inner #>; git reset --hard HEAD', 2],
    ['if ($true) {git reset --hard HEAD}', 2],
    ['&{git reset --hard}', 2],
    ['Write-Host "{git reset --hard HEAD}"', 0],
    ['Write-Host `{git reset --hard HEAD`}', 0],
    ['Write-Host text`{#tag; git reset --hard HEAD', 2],
    ['Write-Host text`` #tag; git reset --hard HEAD', 0],
    ['Write-Host "$(Write-Host text`{#tag; git reset "--hard" HEAD)"', 2],
    [`$text = @"\n$(Write-Output @'\n'<#'\n'@\ngit reset "--hard" HEAD) done\n"@`, 2],
    [`Write-Host "$(Write-Output @"\n"<#"\n"@\ngit reset "--hard" HEAD)"`, 2],
    ['$text = @"\n$(<# ( #> git reset "--hard" HEAD)\n"@', 2],
    ['$text = @"\n$(# )\ngit reset "--hard" HEAD)\n"@', 2],
    ['$text = @"\n$(<# git reset --hard #> git status)\n"@', 0],
    ['$text = @"\n$(Write-Output "unfinished"\n"@', 0],
    ["git reset @'\n--hard\n'@", 2],
    ['git reset @"\r\n--hard\r\n"@', 2],
    ["git reset @'\n\n--hard\n'@", 0],
    ['git reset @"\n--hard\n\n"@', 0],
    ['git push `\n  --dry-run origin main', 0],
    ['git reset `\n  --hard HEAD', 2],
    ['git push `\r\n  --dry-run origin main', 0],
    ['git reset `\r\n  --hard HEAD', 2],
    ['git push # comment `\n--dry-run', 2],
    ['Write-Host "Start`n"; git reset --hard HEAD; Write-Host "Done`n"', 2],
    ['git re`set --ha`rd HEAD', 0], // `r is a carriage return, not the letter r.
    ['git re`set --har`d HEAD', 2],
    ['git reset @"\n--har`d\n"@', 2],
    ['git reset "--ha`u{72}d" HEAD', 2],
    ['git reset @"\n--ha`u{000072}d\n"@', 2],
    ['git reset --ha`u{72}d HEAD', 2],
    ["git reset '--ha`u{72}d' HEAD", 0],
    ["bash -c 'echo ''#''; git reset --hard HEAD'", 2],
    ["bash -c 'echo ''git reset --hard HEAD'''", 0],
    ["git @('reset', <# note #> '--hard', 'HEAD')", 2],
    ["git @('reset', # note\n '--hard', 'HEAD')", 2],
    ["git @('reset',# note\n'--hard','HEAD')", 2],
    ["git @('reset',# )\n'--hard','HEAD')", 2],
    ["git @('clean', '-f', 123)", 2],
    ["git @('clean', '-n', 123)", 0],
    ['git status a,#tag; git reset --hard HEAD', 2],
    ["git @('status' <# git reset --hard HEAD #>)", 0],
    ['Write-Host "$`(# $(git reset --hard HEAD))"', 2],
    ['Write-Host text`\r\n#tag; git reset --hard HEAD', 2],
    ['Write-Host text``\r\n#tag; git reset --hard HEAD', 0],
    ['Write-Host ok `\n# <#\ngit reset --hard HEAD\n#>', 2],
    ['Write-Host ok `\r\n`\r\n# git reset --hard HEAD', 0],
    ['Write-Host ok` `\n#tag; git reset --hard HEAD', 2],
    ['return git reset --hard HEAD', 2],
    ['throw git reset --hard HEAD', 2],
    ['exit git reset --hard HEAD', 2],
    ['Write-Host exit git reset --hard HEAD', 0],
    ['. git reset --hard HEAD', 2],
    ["$result = . 'git' reset --hard HEAD", 2],
    ['Write-Host . git reset --hard HEAD', 0],
    ["git reset ('--hard') HEAD", 2],
    ["git reset (('--hard')) HEAD", 2],
    ['git reset ( ( ("--hard") ) ) HEAD', 2],
    ["git reset (('--soft')) HEAD", 0],
    ["git push origin main (('--dry-run'))", 0],
    ["git reset @(@'\n--hard\n'@) HEAD", 2],
    ["git reset @'\r--hard\r'@", 2],
    ['git reset @"\r--hard\r"@', 2],
    ["git reset @'\r--soft\r'@", 0],
    ['git @() reset --hard HEAD', 2],
    ['git @( <# empty #> ) reset --hard HEAD', 2],
    ['git @() status', 0],
    ["git @($null, 'reset', '--hard', 'HEAD')", 2],
    ['git @(${NULL}) reset --hard HEAD', 2],
    ['git ($null) reset --hard HEAD', 2],
    ['git $null reset --hard HEAD', 2],
    ['git reset "${null}--hard" HEAD', 2],
    ['git reset @"\n$NULL--hard\n"@', 2],
    ['git reset "`${null}--hard" HEAD', 0],
    ["git reset '${null}--hard' HEAD", 0],
    ["git reset $('--hard') HEAD", 2],
    ["git reset $('--soft') HEAD", 0],
    [`git reset "$('--hard')" HEAD`, 2],
    [`git reset "--$("hard")" HEAD`, 2],
    [`git reset "$('--soft')" HEAD`, 0],
    [`git reset @"\n$('--hard')\n"@`, 2],
    [`git reset @"\n$('--soft')\n"@`, 0],
    [`Write-Host "$('git reset --hard HEAD')"`, 0],
    [`Write-Host "$(git reset --hard HEAD)"`, 2],
    ['Write-Host $(git reset --hard HEAD)', 2],
    ['Write-Host prefix<#; git reset --hard HEAD; #>', 2],
    ['Write-Host prefix <#; git reset --hard HEAD; #>', 0],
    ["git @('$null', 'reset', '--hard', 'HEAD')", 0],
    ["git @($null, 'status')", 0],
    [`Write-Host "JSONPath: $['a]b']"`, 0],
    [`Write-Host @"\nJSONPath: $['a]b']\n"@`, 0],
    [`Write-Host "JSONPath: $['a]b'] $(git reset --hard HEAD)"`, 2],
    ['git reset @(@"\r\n--hard\r\n"@) HEAD', 2],
    ["git reset @(@'\n--soft\n'@) HEAD", 0],
    ["git reset `\n('--hard') HEAD", 2],
    ["git reset `\r\n('--hard') HEAD", 2],
    ["git push origin main `\n('--dry-run')", 0],
    ['git reset ‘--hard’ HEAD', 2],
    ['git reset “--hard” HEAD', 2],
    ['bash -c "echo ""#""; git reset --hard HEAD"', 2],
    ["bash -c @'\necho Don’t; git reset --hard HEAD\n'@", 2],
    ['bash -c "echo Don’t; git reset --hard HEAD"', 2],
    ["bash -c 'echo Don’’t; git reset --hard HEAD'", 2],
    ['bash -c "echo “”hello; git reset --hard HEAD"', 2],
    ["bash -c 'echo “hello; git reset --hard HEAD'", 2],
    ['Write-Host "echo ""#""; git reset --hard HEAD"', 0],
    ['Write-Host ‘$(git reset --hard HEAD)’', 0],
    ['Write-Host “$(git reset "--hard" HEAD)”', 2],
    ['Write-Host ('.repeat(31) + 'git status' + ')'.repeat(31), 0],
    ['Write-Host ('.repeat(32) + 'Write-Host @"\n$(git reset "--hard" HEAD)\n"@' + ')'.repeat(32), 2],
    ['git -C (Get-Location) reset --hard HEAD', 2],
    ['git -C (Get-Location) status', 0],
    ["$revision = 'HEAD'; git @('reset', '--hard', $revision)", 2],
    ["$révision = 'HEAD'; git @('reset', '--hard', $révision)", 2],
    ["$révision = 'HEAD'; git @('reset', '--hard', ${révision})", 2],
    ["git @('log', $révision, '--oneline')", 0],
    ["git @('-C', $directory, 'reset', '--hard')", 2],
    ["git @('log', $revision, '--oneline')", 0],
    ['git *>$null reset --hard HEAD', 2],
    ['git > $null reset --hard HEAD', 2],
    ['git > ($null) reset --hard HEAD', 2],
    ['git *>> ((${NULL})) reset --hard HEAD', 2],
    ['git > ($null) status', 0],
    ['git *>>  ${NULL} reset --hard HEAD', 2],
    ['git 2> $null status', 0],
    ['git *>&1 reset --hard HEAD', 2],
    ['git *>>log status', 0],
    ['$result <# capture #> = git reset --hard HEAD', 2],
    ['$result <# capture #> = git status', 0],
    ['$result =<# capture #> git reset --hard HEAD', 2],
    ['$result+=<# capture #> git reset --hard HEAD', 2],
    ['$result =<# capture #> git status', 0],
    ["$result = 'ok'<# note #>; git reset --hard HEAD", 2],
    ['$result = "ok"<# note #>; git reset --hard HEAD', 2],
    ["$result = 'ok'<#; git reset --hard HEAD; #>; git status", 0],
    ["Write-Host prefix='ok'<#; git reset --hard HEAD; #>", 2],
    ['Write-Host prefix=<#; git reset --hard HEAD; #>', 2],
    ['Write-Host (git reset --hard HEAD)', 2],
    ["Write-Host ('git reset --hard HEAD')", 0],
    ['function Reset-Tree { ReTuRn git reset --hard HEAD }; Reset-Tree', 2],
    ['Write-Host return git reset --hard HEAD', 0],
    ['$text = @"\n$(Write-Output @"\nnested\n"@\n)\n<#\n$(git reset "--hard" HEAD)\n"@', 2],
    ['$text = @"\n$(Write-Output @"\nnested\n"@\n)\ngit reset --hard HEAD\n"@', 0],
    ['Write-Host "$`(git reset --hard HEAD)"', 0],
    ['Write-Host "$`u{28}git reset --hard HEAD)"', 0],
    ['git reset @"\r\n--har`d\r\n"@', 2],
    ['git reset @"\n--ha`rd\n"@', 0],
    ["git reset @'\n--har`d\n'@", 0],
    ["$text = @'\nDon't run:\ngit reset `\n--hard HEAD\n'@", 0],
    ["$text = @'\nDon't run:\ngit reset `\n--hard HEAD\n'@\ngit reset `\n--hard HEAD", 2],
    ['$text = @"\n"example"\ngit reset `\n--hard HEAD\n"@', 0],
    ['$text = @"\n$(git reset "--hard" HEAD)\n"@', 2],
    ['$text = @"\n$`(# $(git reset --hard HEAD))\n"@', 2],
    ['$text = @"\n$`(git reset --hard HEAD)\n"@', 0],
    ['Write-Host "$(Write-Output `); git reset --hard HEAD)"', 2],
    ['$text = @"\n`$(git reset "--hard" HEAD)\n"@', 0],
    ["$text = @'\n$(git reset \"--hard\" HEAD)\n'@", 0],
    ['foreach ($line in git reset --hard HEAD) { Write-Output $line }', 2],
    ['foreach ($line in git status) { Write-Output $line }', 0],
    ['foreach($line in git reset --hard HEAD) { Write-Output $line }', 2],
    ['foreach($line in git status) { Write-Output $line }', 0],
    [':outer foreach ($line in git reset --hard HEAD) {}', 2],
    [':outer foreach ($line in git status) {}', 0],
    ['$results = foreach ($line in git reset --hard HEAD) { $line }', 2],
    ['$results = foreach ($line in git status) { $line }', 0],
    ['$results = foreach($line in git reset --hard HEAD) { $line }', 2],
    ['$results = foreach($line in git status) { $line }', 0],
    ['git reset --${null}hard HEAD', 2],
    ['git reset --${null}soft HEAD', 0],
    ['git reset --ha${null}rd HEAD', 2],
    ['git reset -$null-hard HEAD', 2],
    ['git > ${null} reset --hard HEAD', 2],
    ['git reset --"ha"${null}"rd" HEAD', 2],
    ["git reset --'ha'${null}'rd' HEAD", 2],
    ['git reset --"hard"${null} HEAD', 2],
    ["git reset --'hard'${null} HEAD", 2],
    ['git reset --"hard"$null HEAD', 2],
    ['git reset --"soft"${null} HEAD', 0],
    ['git reset --"ha"${NULL}"rd" HEAD', 2],
    [`git reset "$(('--hard'))" HEAD`, 2],
    [`git reset @"\n$((('--hard')))\n"@`, 2],
    [`Write-Output "$(('git reset --hard HEAD'))"`, 0],
    ["git '' reset --hard HEAD", 2],
    ["git @('', 'reset', '--hard', 'HEAD')", 2],
    ['git "" status', 0],
    ['git -C "" reset --hard HEAD', 2],
    ['$results = @{}; $results[1 + 1] = git reset --hard HEAD', 2],
    ['$results[$i + 1] = git status', 0],
    ["$results = @{ reset = $null }; $key = 'reset'; $results.$key = git reset --hard HEAD", 2],
    ["$results = @{ reset = $null }; $key = 'reset'; $results.$key = git status", 0],
    ["$results = @{}; $key = 'reset'; $results.${key} = git reset --hard HEAD", 2],
    ["git @('reset', '--hard', [string]'HEAD')", 2],
    ["git @([string]'reset', [System.String]'--hard', 'HEAD')", 2],
    ["git @('push', 'origin', 'main', [string]'--dry-run')", 0],
    ["$results = @{}; $results['reset'] = git reset --hard HEAD", 2],
    ['$results["current key"] = git reset --hard HEAD', 2],
    ["$results['git reset --hard HEAD'] = git status", 0],
    ["git @('-C', $PWD.Path, 'reset', '--hard', 'HEAD')", 2],
    ["git @('-C', $dirs['current'], 'reset', '--hard', 'HEAD')", 2],
    ["git @('-C', $PWD.Path, 'status')", 0],
  ])('handles PowerShell escapes and continuations in %j', async (command, code) => {
    const result = await runHookInput(
      JSON.stringify({ tool_name: 'PowerShell', tool_input: { command }, cwd: root }),
      enabled,
    );
    expect(result.code).toBe(code);
  });

  it('blocks destructive git sent through the PowerShell tool', async () => {
    const result = await runHookInput(
      JSON.stringify({
        tool_name: 'PowerShell',
        tool_input: { command: 'git status; git push origin main' },
        cwd: root,
      }),
      enabled,
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('git push');
  });

  it('is disabled by default when there is no active mode state', async () => {
    const dir = freshGitDir();
    const result = await runHook('git push origin main', {}, dir);
    expect(result.code).toBe(0);
  });

  it('OMC_GIT_GUARDRAILS=0 exits promptly while stdin remains open', async () => {
    // A hook that reads its input waits 3000 ms for an open stdin, so a shorter run did not read it. Two Node processes
    // start here, which can take more than a second on a busy machine.
    const withoutReadingMs = 2900;
    const child = spawn('node', [runner, script], {
      cwd: root,
      env: childEnvironment({ OMC_GIT_GUARDRAILS: '0' }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    const startedAt = performance.now();
    const exit = new Promise<RunResult & { elapsedMs: number }>(
      (resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) =>
          resolve({ code, stderr, stdout: '', elapsedMs: performance.now() - startedAt }),
        );
      },
    );
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        child.kill();
        reject(new Error('explicit opt-out waited for stdin to close'));
      }, withoutReadingMs);
    });

    child.stdin.write(
      JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
      }),
    );
    let result: RunResult & { elapsedMs: number };
    try {
      result = await Promise.race([exit, timeout]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.elapsedMs).toBeLessThan(withoutReadingMs);
  });

  it('fails open within the hook deadline when no mode is active and stdin stays open', async () => {
    const dir = freshGitDir();
    const child = spawn('node', [runner, script], {
      cwd: dir,
      env: childEnvironment({}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    const startedAt = performance.now();
    const exit = new Promise<RunResult & { elapsedMs: number }>(
      (resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) =>
          resolve({ code, stderr, stdout: '', elapsedMs: performance.now() - startedAt }),
        );
      },
    );
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        child.kill();
        reject(
          new Error('default inactive-mode path exceeded the hook deadline'),
        );
      }, 4500);
    });

    child.stdin.write(
      JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
        cwd: dir,
      }),
    );
    let result: RunResult & { elapsedMs: number };
    try {
      result = await Promise.race([exit, timeout]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.elapsedMs).toBeLessThan(4500);
  }, 6000);

  it('OMC_GIT_GUARDRAILS=0 disables the guard', async () => {
    const result = await runHook('git push origin main', {
      OMC_GIT_GUARDRAILS: '0',
    });
    expect(result.code).toBe(0);
  });

  it('tolerates raw payloads without a command', async () => {
    const result = await runHookInput(payloadWithoutCommand(), enabled);
    expect(result.code).toBe(0);
  });

  it.each(['not json at all', '', 'null'])(
    'fails open for malformed or absent payloads (%j)',
    async (input) => {
      const result = await runHookInput(input, enabled);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    },
  );

  describe('unattended-mode auto-enable', () => {
    it('blocks destructive git while an active legacy mode state exists', async () => {
      const dir = await dirWithActiveMode('ralph', true);
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('unattended ralph run is active');
    });

    it('auto-enable covers each guarded mode', async () => {
      for (const mode of ['autopilot', 'team', 'ultragoal']) {
        const dir = await dirWithActiveMode(mode, true);
        const result = await runHook(
          'git reset --hard',
          {},
          dir,
          'guardrail-test',
        );
        expect(result.code).toBe(2);
        expect(result.stderr).toContain(`unattended ${mode} run is active`);
      }
    });

    it('enables a session-scoped state only for its owning session', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'session-a', true);
      const owner = await runHook('git push origin main', {}, dir, 'session-a');
      const other = await runHook('git push origin main', {}, dir, 'session-b');
      expect(owner.code).toBe(2);
      expect(other.code).toBe(0);
    });

    it('names the blocking state file and the directory its cancel runs from (#5589)', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'session-a', true);
      const { readPath } = await resolveSessionStatePathsForHook(dir, 'ralph', 'session-a');
      const result = await runHook('git push origin main', {}, dir, 'session-a');
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`The blocking state is ${readPath}.`);
      expect(result.stderr).toContain(`cancels that run from ${dir}`);
    });

    it('ends the guard for a fresh cancel signal that names this exact state', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'session-a', true);
      const { readPath } = await resolveSessionStatePathsForHook(dir, 'ralph', 'session-a');
      const state = JSON.parse(readFileSync(readPath, 'utf8'));
      const now = Date.now();
      writeFileSync(join(dirname(readPath), 'cancel-signal-state.json'), JSON.stringify({
        active: true,
        requested_at: new Date(now).toISOString(),
        expires_at: new Date(now + 30_000).toISOString(),
        mode: 'ralph',
        source: 'state_clear',
        target_state_sha256: createHash('sha256').update(JSON.stringify(state)).digest('hex'),
      }));
      const result = await runHook('git push origin main', {}, dir, 'session-a');
      expect(result.code).toBe(0);
    });

    it('keeps the guard for a cancel signal that names another state', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'session-a', true);
      const { readPath } = await resolveSessionStatePathsForHook(dir, 'ralph', 'session-a');
      const now = Date.now();
      writeFileSync(join(dirname(readPath), 'cancel-signal-state.json'), JSON.stringify({
        active: true,
        requested_at: new Date(now).toISOString(),
        expires_at: new Date(now + 30_000).toISOString(),
        mode: 'ralph',
        source: 'state_clear',
        target_state_sha256: '0'.repeat(64),
      }));
      const result = await runHook('git push origin main', {}, dir, 'session-a');
      expect(result.code).toBe(2);
    });

    it('does not use a legacy active state owned by another session', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'session-a');
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'session-b',
      );
      expect(result.code).toBe(0);
    });

    it('does not auto-enable without a session identity', async () => {
      const dir = await dirWithActiveMode('ralph', true);
      const result = await runHook('git push origin main', {}, dir);
      expect(result.code).toBe(0);
    });

    it('OMC_GIT_GUARDRAILS=0 wins over an active mode state', async () => {
      const dir = await dirWithActiveMode('ralph', true);
      const result = await runHook(
        'git push origin main',
        { OMC_GIT_GUARDRAILS: '0' },
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(0);
    });

    it('an inactive mode state does not enable the guard', async () => {
      const dir = await dirWithActiveMode('ralph', false);
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(0);
    });

    it('does not let a closeout record bypass an active ralph state before verification', async () => {
      const dir = await dirWithActiveMode('ralph', true);
      const { readPath } = await resolveSessionStatePathsForHook(
        dir,
        'ralph',
        'guardrail-test',
      );
      writeFileSync(
        join(dirname(readPath), 'ralph-closeout.json'),
        JSON.stringify({
          version: 1,
          sessionId: 'guardrail-test',
          deslop: 'completed',
          criteriaRevision: 'revision-1',
          recordedAt: new Date().toISOString(),
        }),
      );
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('unattended ralph run is active');
    });

    it('still blocks when the closeout record is older than the active ralph state', async () => {
      const dir = await dirWithActiveMode('ralph', true);
      const { readPath } = await resolveSessionStatePathsForHook(
        dir,
        'ralph',
        'guardrail-test',
      );
      const closeoutPath = join(dirname(readPath), 'ralph-closeout.json');
      writeFileSync(
        closeoutPath,
        JSON.stringify({
          version: 1,
          sessionId: 'guardrail-test',
          deslop: 'completed',
          criteriaRevision: 'revision-1',
          recordedAt: new Date().toISOString(),
        }),
      );
      const older = new Date(Date.now() - 60_000);
      utimesSync(closeoutPath, older, older);
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('unattended ralph run is active');
    });

    it('does not let a ralph state targeted by a fresh cancel signal block git push', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'guardrail-test', true);
      const { readPath } = await resolveSessionStatePathsForHook(
        dir,
        'ralph',
        'guardrail-test',
      );
      const state = JSON.parse(readFileSync(readPath, 'utf8'));
      const now = Date.now();
      writeFileSync(
        join(dirname(readPath), 'cancel-signal-state.json'),
        JSON.stringify({
          active: true,
          requested_at: new Date(now).toISOString(),
          expires_at: new Date(now + 30_000).toISOString(),
          mode: 'ralph',
          source: 'state_clear',
          target_state_sha256: createHash('sha256')
            .update(JSON.stringify(state))
            .digest('hex'),
        }),
      );
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('ignores an untargeted cancel signal', async () => {
      const dir = await dirWithActiveMode('autopilot', true, 'guardrail-test', true);
      const { readPath } = await resolveSessionStatePathsForHook(
        dir,
        'autopilot',
        'guardrail-test',
      );
      const now = Date.now();
      writeFileSync(
        join(dirname(readPath), 'cancel-signal-state.json'),
        JSON.stringify({
          active: true,
          requested_at: new Date(now).toISOString(),
          expires_at: new Date(now + 30_000).toISOString(),
          mode: 'autopilot',
          source: 'state_clear',
        }),
      );
      const result = await runHook(
        'git reset --hard',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('unattended autopilot run is active');
    });

    it('ignores a cancel signal that targets a different state snapshot', async () => {
      const dir = await dirWithActiveMode('ralph', true, 'guardrail-test', true);
      const { readPath } = await resolveSessionStatePathsForHook(
        dir,
        'ralph',
        'guardrail-test',
      );
      const now = Date.now();
      writeFileSync(
        join(dirname(readPath), 'cancel-signal-state.json'),
        JSON.stringify({
          active: true,
          requested_at: new Date(now).toISOString(),
          expires_at: new Date(now + 30_000).toISOString(),
          mode: 'ralph',
          source: 'state_clear',
          target_state_sha256: '0'.repeat(64),
        }),
      );
      const result = await runHook(
        'git push origin main',
        {},
        dir,
        'guardrail-test',
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('unattended ralph run is active');
    });

    it('does not block the hook bypasses during an unattended run (opt-in only)', async () => {
      const dir = await dirWithActiveMode('autopilot', true);
      for (const command of [
        'git commit --no-verify -m msg',
        'git commit -n -m msg',
        "git commit $'--no-verif\\u0079' -m x",
        'echo --no-verify | xargs git commit -m msg',
        'git merge --no-verify feature',
        'git pull --no-verify origin main',
        'git rebase -n main',
        'git am --no-verify patch.mbox',
        "git merge $'--no-verif\\u0079' feature",
        'git -c core.hooksPath=/dev/null status',
      ]) {
        const result = await runHook(command, {}, dir, 'guardrail-test');
        expect(result.code, command).toBe(0);
        expect(result.stderr, command).toBe('');
      }
    });

    it('a commit before a destructive command does not hide that command from an unattended run', async () => {
      const dir = await dirWithActiveMode('autopilot', true);
      for (const [command, label] of [
        ['git commit -n -m x && git push origin main', 'git push'],
        ['git commit --no-verify -m x; git reset --hard', 'git reset --hard'],
        ['echo --no-verify | xargs git commit -m x && git push', 'git push'],
        ['git -c core.hooksPath=/dev/null status && git reset --hard', 'git reset --hard'],
      ]) {
        const result = await runHook(command, {}, dir, 'guardrail-test');
        expect(result.code, command).toBe(2);
        expect(result.stderr, command).toContain(`blocked "${label}"`);
      }
    });

    it('an active mode state still allows safe commands', async () => {
      const dir = await dirWithActiveMode('autopilot', true);
      const result = await runHook('git status', {}, dir, 'guardrail-test');
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    });
  });

  describe('skip paths keep blocking semantics (#4221)', () => {
    it('quote- and escape-split git spellings are still blocked', async () => {
      for (const command of ['g\\it push origin main', '"g"it push origin main', 'git pu""sh origin main']) {
        const result = await runHook(command, {
          OMC_GIT_GUARDRAILS: '1',
        });
        expect(result.code, command).toBe(2);
        expect(result.stderr, command).toContain('Git guardrail: blocked "git push"');
      }
    });

    it('omc rollback and undo pass without the switch or an active mode', async () => {
      for (const command of ['omc checkpoint rollback abc123 --force', 'npx omc undo --yes']) {
        const result = await runHook(command, {});
        expect(result.code, command).toBe(0);
        expect(result.stderr, command).toBe('');
      }
    });

    it('non-git commands exit quickly without state checks', async () => {
      const result = await runHook('npm install', {});
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('OMC_GIT_GUARDRAILS=0 exits without blocking', async () => {
      const result = await runHook('git push origin main', {
        OMC_GIT_GUARDRAILS: '0',
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('guards remain active: destructive git still blocked', async () => {
      const result = await runHook('git push origin main', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('Git guardrail: blocked "git push"');
    });

    it('non-git commands with guard enabled still pass through', async () => {
      const result = await runHook('find . -type f', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('uppercase GIT command is still blocked', async () => {
      const result = await runHook('GIT push origin main', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('Git guardrail');
    });

    it('safe git commands pass through', async () => {
      const result = await runHook('git status', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('git reset --hard is blocked', async () => {
      const result = await runHook('git reset --hard HEAD~1', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('git reset --hard');
    });

    it('git clean -f is blocked', async () => {
      const result = await runHook('git clean -f', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('git clean -f');
    });

    it('git checkout . is blocked', async () => {
      const result = await runHook('git checkout .', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('checkout');
    });

    it('git restore . is blocked', async () => {
      const result = await runHook('git restore .', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('restore');
    });

    it('git branch -D is blocked', async () => {
      const result = await runHook('git branch -D feature', {
        OMC_GIT_GUARDRAILS: '1',
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('git branch -D');
    });
  });
});

describe('git-guardrails snapshots of a dirty worktree (OMC_PRESERVE_DIRTY)', () => {
  const preserve = { OMC_PRESERVE_DIRTY: '1' };
  const identity = {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } });
  }

  // A repository with one commit and one tracked change, plus an untracked file.
  function dirtyRepo(): string {
    const dir = freshGitDir();
    writeFileSync(join(dir, 'tracked.txt'), 'one\n');
    git(dir, ['add', 'tracked.txt']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(dir, 'tracked.txt'), 'two\n');
    writeFileSync(join(dir, 'new.txt'), 'untracked\n');
    return dir;
  }

  function snapshots(repo: string): string[] {
    const root = join(repo, '.git', 'omc-preserve');
    return existsSync(root) ? readdirSync(root).sort() : [];
  }

  function sha256(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  }

  function manifestOf(repo: string): Record<string, unknown> {
    const [name] = snapshots(repo);
    return JSON.parse(readFileSync(join(repo, '.git', 'omc-preserve', name, 'manifest.json'), 'utf8'));
  }

  it('snapshots before reset --hard and lets it run when the guard is off', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git reset --hard', preserve, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(1);
    expect(result.stdout).toContain(join(repo, '.git', 'omc-preserve', snapshots(repo)[0]));
    expect(result.stdout).toContain('Dirty worktree preserved at');
  });

  it('snapshots with the guard explicitly off and never blocks', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git reset --hard', { ...preserve, OMC_GIT_GUARDRAILS: '0' }, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(1);
  });

  it('writes nothing without the switch', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git reset --hard', {}, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toEqual([]);
  });

  it('snapshots the reset that follows git commit -n without the switch', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git commit -n -m x && git reset --hard', preserve, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(1);
  });

  it('blocks git commit -n with the switch and takes no snapshot first', async () => {
    const env = { OMC_GIT_GUARDRAILS: '1', ...preserve };
    for (const [command, label] of [
      ['git commit -n -m x', 'git commit --no-verify'],
      ["git commit $'-\\u006e' -m x", 'git commit with an ambiguous ANSI-C word to inspect'],
    ] as const) {
      const repo = dirtyRepo();
      const result = await runHook(command, env, repo);

      expect(result.code, command).toBe(2);
      expect(result.stderr, command).toContain(`blocked "${label}"`);
      expect(snapshots(repo), command).toEqual([]);
    }
  });

  it('refuses git reset --hard after a printf of 200 000 zeros within 2 s', async () => {
    const repo = dirtyRepo();
    const started = Date.now();
    const result = await runHook(`printf '%${'0'.repeat(200_000)}'; git reset --hard`, { OMC_GIT_GUARDRAILS: '1' }, repo);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.code).toBe(2);
  });

  it('keeps the ignored and untracked files that git clean -fdx removes, copied with the same hashes', async () => {
    const repo = dirtyRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    writeFileSync(join(repo, 'ignored.log'), 'ignored\n');
    const hashes = { 'new.txt': sha256(join(repo, 'new.txt')), 'ignored.log': sha256(join(repo, 'ignored.log')) };

    const result = await runHook('git clean -fdx', preserve, repo);
    expect(result.code).toBe(0);
    git(repo, ['clean', '-fdx']);

    const [name] = snapshots(repo);
    expect(existsSync(join(repo, '.git', 'omc-preserve', name, 'manifest.json'))).toBe(true);
    for (const [file, hash] of Object.entries(hashes)) {
      expect(sha256(join(repo, '.git', 'omc-preserve', name, 'untracked', file))).toBe(hash);
    }
  });

  it('snapshots the worktree named by git -C, not the working directory', async () => {
    const root = freshGitDir();
    const main = join(root, 'main');
    const wt = join(root, 'wt');
    mkdirSync(main);
    mkdirSync(wt);
    gitInit(main);
    gitInit(wt);
    writeFileSync(join(wt, 'tracked.txt'), 'one\n');
    git(wt, ['add', 'tracked.txt']);
    git(wt, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(wt, 'tracked.txt'), 'two\n');

    const result = await runHook('git -C ../wt reset --hard', preserve, main);

    expect(result.code).toBe(0);
    expect(snapshots(main)).toEqual([]);
    expect(manifestOf(wt).worktree).toBe(resolve(main, '../wt'));
    const [name] = snapshots(wt);
    expect(readFileSync(join(wt, '.git', 'omc-preserve', name, 'diff.patch'), 'utf8')).toContain('+two');
  });

  it('snapshots the directory of a cd before git clean -fd', async () => {
    const root = freshGitDir();
    const sub = join(root, 'sub');
    mkdirSync(sub);
    gitInit(sub);
    writeFileSync(join(sub, 'new.txt'), 'untracked\n');

    const result = await runHook('cd sub && git clean -fd', preserve, root);

    expect(result.code).toBe(0);
    expect(snapshots(sub)).toHaveLength(1);
    expect(manifestOf(sub).worktree).toBe(sub);
  });

  it('marks a target taken from an expansion as uncertain, and refuses it under require', async () => {
    const repo = dirtyRepo();
    const first = await runHook('git -C "$DIR" reset --hard', preserve, repo);
    expect(first.code).toBe(0);
    expect(manifestOf(repo)).toMatchObject({ targetUncertain: true, snapshotComplete: false });

    const required = await runHook('git -C "$DIR" reset --hard', { OMC_PRESERVE_DIRTY: 'require' }, repo);
    expect(required.code).toBe(2);
    expect(required.stderr).toContain('target-unknown');
  });

  it.each([
    'git --work-tree=/other/tree reset --hard',
    'git --work-tree /other/tree reset --hard',
    'git --work-tree=/other/tree clean -fd',
    'git --work-tree=/other/tree checkout .',
    'git --work-tree=/other/tree restore .',
    'git -c core.worktree=/other/tree reset --hard',
    'git -c CORE.WORKTREE=/other/tree reset --hard',
    'git --config-env=core.worktree=GIT_OTHER_TREE reset --hard',
  ])(
    'marks the work tree named by --work-tree or core.worktree as uncertain, and refuses it under require: %s',
    async (command) => {
      const repo = dirtyRepo();
      const required = await runHook(command, { OMC_PRESERVE_DIRTY: 'require' }, repo);
      expect(required.code).toBe(2);
      expect(required.stderr).toContain('target-unknown');
    },
  );

  it('records a --work-tree target as uncertain in the manifest of a snapshot taken without require', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git --work-tree=/other/tree reset --hard', preserve, repo);

    expect(result.code).toBe(0);
    expect(manifestOf(repo)).toMatchObject({ targetUncertain: true, snapshotComplete: false });
  });

  it('keeps the target of a push certain under --work-tree, so require does not refuse it', async () => {
    const repo = dirtyRepo();
    const result = await runHook(
      'git --work-tree=/other/tree push origin main',
      { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' },
      repo,
    );

    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('target-unknown');
  });

  it('keeps the target of a branch deletion certain under --work-tree, and saves the tips of the repository named by -C', async () => {
    const repo = dirtyRepo();
    const other = freshGitDir();
    writeFileSync(join(other, 'tracked.txt'), 'one\n');
    git(other, ['add', 'tracked.txt']);
    git(other, ['commit', '-q', '-m', 'init']);
    git(other, ['branch', 'feature']);
    const tip = git(other, ['rev-parse', 'feature']).trim();

    const result = await runHook(
      `git -C "${other}" --work-tree=/other/tree branch -D feature`,
      { OMC_PRESERVE_DIRTY: 'require' },
      repo,
    );

    expect(result.code).toBe(0);
    const [name] = snapshots(other);
    expect(JSON.parse(readFileSync(join(other, '.git', 'omc-preserve', name, 'branch-tips.json'), 'utf8'))).toEqual({
      feature: tip,
    });
  });

  it('refuses under require when an untracked file is over the byte limit', async () => {
    const repo = dirtyRepo();
    writeFileSync(join(repo, 'big.txt'), 'x'.repeat(200));
    const env = { OMC_PRESERVE_DIRTY: 'require', OMC_PRESERVE_MAX_BYTES: '50' };

    const result = await runHook('git reset --hard', env, repo);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('max-bytes');
  });

  it('reads the directory of an omc rollback from the shell, so require does not refuse a clean repository', async () => {
    const repo = freshGitDir();
    writeFileSync(join(repo, 'tracked.txt'), 'one\n');
    git(repo, ['add', 'tracked.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);

    const result = await runHook('omc checkpoint rollback abc123 --force', { OMC_PRESERVE_DIRTY: 'require' }, repo);

    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('target-unknown');
  });

  it('snapshots a command whose label the guard cannot read, with the guard off', async () => {
    const repo = dirtyRepo();
    const result = await runHook('echo x | xargs git clean -fd', preserve, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(1);
    expect(manifestOf(repo)).toMatchObject({ targetUncertain: true });
  });

  it('takes no snapshot when the guard refuses the same command twice', async () => {
    const repo = dirtyRepo();
    const env = { OMC_GIT_GUARDRAILS: '1', ...preserve };

    expect((await runHook('git reset --hard', env, repo)).code).toBe(2);
    expect((await runHook('git reset --hard', env, repo)).code).toBe(2);
    expect(snapshots(repo)).toHaveLength(0);
  });

  it('records the tip of a branch that git branch -D deletes, without a tree snapshot', async () => {
    const repo = dirtyRepo();
    git(repo, ['branch', 'feature']);
    const tip = git(repo, ['rev-parse', 'feature']).trim();

    const result = await runHook('git branch -D feature', preserve, repo);

    expect(result.code).toBe(0);
    const [name] = snapshots(repo);
    expect(JSON.parse(readFileSync(join(repo, '.git', 'omc-preserve', name, 'branch-tips.json'), 'utf8'))).toEqual({
      feature: tip,
    });
    expect(existsSync(join(repo, '.git', 'omc-preserve', name, 'manifest.json'))).toBe(false);
  });

  it('refuses a destructive command that echo, printf or a group pipes into a shell', async () => {
    const repo = dirtyRepo();
    const env = { OMC_GIT_GUARDRAILS: '1' };
    for (const line of [
      "echo -e 'git reset --hard' | sh",
      "echo -n 'git reset --hard' | sh",
      "printf '%s\\n' 'git reset --hard' | bash",
      "printf 'git clean -fd\\n' | sh",
      "/bin/echo 'git reset --hard' | sh",
      "{ echo 'git reset --hard'; } | sh",
    ]) {
      expect((await runHook(line, env, repo)).code, line).toBe(2);
    }
  });

  it('allows echo or printf that writes a destructive text without a shell after it', async () => {
    const repo = dirtyRepo();
    const env = { OMC_GIT_GUARDRAILS: '1' };
    expect((await runHook("echo 'git reset --hard'", env, repo)).code).toBe(0);
    expect((await runHook("echo -e 'git reset --hard' | cat", env, repo)).code).toBe(0);
    expect((await runHook("printf '%s\\n' 'git reset --hard' | wc -l", env, repo)).code).toBe(0);
  });

  it('refuses a here-string reset that shares its line with a push when the snapshot is required', async () => {
    const repo = dirtyRepo();
    const result = await runHook(
      "git push origin main; bash <<< 'git reset --hard'",
      { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' },
      repo,
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('git reset --hard');
  });

  it('refuses a git clean that echo pipes into a shell, whose copy is incomplete while the clean of the line is copied', async () => {
    const repo = dirtyRepo();
    const result = await runHook(
      "git clean -fd; echo 'git clean -fdx' | sh",
      { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' },
      repo,
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('git clean -f');
  });

  it('records every stash entry in the copy of each git stash drop of one line', async () => {
    const repo = dirtyRepo();
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    // The second stash is a commit of its own: storing the same commit twice would leave one entry.
    const stashIndex = git(repo, ['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'index']).trim();
    const first = git(repo, ['commit-tree', `${head}^{tree}`, '-p', head, '-p', stashIndex, '-m', 'first']).trim();
    const second = git(repo, ['commit-tree', `${head}^{tree}`, '-p', head, '-p', stashIndex, '-m', 'second']).trim();
    git(repo, ['stash', 'store', '-m', 'first', first]);
    git(repo, ['stash', 'store', '-m', 'second', second]);

    const result = await runHook('git stash drop && git stash drop', { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' }, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(2);
    for (const name of snapshots(repo)) {
      expect(JSON.parse(readFileSync(join(repo, '.git', 'omc-preserve', name, 'branch-tips.json'), 'utf8'))).toEqual({
        'stash@{0}': second,
        'stash@{1}': first,
      });
    }
  });

  it('copies the work tree that git worktree remove --force deletes, not the directory it runs in', async () => {
    const repo = dirtyRepo();
    const wt = join(repo, 'wt');
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n.env\nnode_modules/\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    git(repo, ['worktree', 'add', '-q', '-b', 'side', wt]);
    writeFileSync(join(wt, 'unsaved.txt'), 'only in the worktree\n');
    writeFileSync(join(wt, 'ignored.log'), 'ignored\n');

    const result = await runHook(`git worktree remove --force ${wt}`, { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo);

    expect(result.code).toBe(0);
    expect(JSON.stringify(manifestOf(repo))).toContain('unsaved.txt');
    expect(JSON.stringify(manifestOf(repo))).toContain('ignored.log');
  });

  it('copies the work tree that git worktree remove --force names by the end of its path', async () => {
    const root = freshGitDir();
    const main = join(root, 'main');
    mkdirSync(main);
    gitInit(main);
    writeFileSync(join(main, 'tracked.txt'), 'one\n');
    git(main, ['add', 'tracked.txt']);
    git(main, ['commit', '-q', '-m', 'init']);
    git(main, ['worktree', 'add', '-q', '-b', 'feature', '../wt/feature']);
    writeFileSync(join(root, 'wt', 'feature', 'unsaved.txt'), 'only in the worktree\n');

    const result = await runHook('git worktree remove --force feature', { OMC_GIT_GUARDRAILS: '0', ...preserve }, main);

    expect(result.code).toBe(0);
    expect(snapshots(main)).toHaveLength(1);
    const [name] = snapshots(main);
    expect(existsSync(join(main, '.git', 'omc-preserve', name, 'untracked', 'unsaved.txt'))).toBe(true);
  });

  it('skips the ignored dependency directories of a removed worktree, copies its other ignored files and nested repositories', async () => {
    const repo = dirtyRepo();
    const wt = join(repo, 'wt');
    writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    git(repo, ['worktree', 'add', '-q', '-b', 'side', wt]);
    writeFileSync(join(wt, '.env'), 'SECRET=1\n');
    mkdirSync(join(wt, 'node_modules'));
    writeFileSync(join(wt, 'node_modules', 'pkg.js'), 'module.exports = 1;\n');
    git(wt, ['init', '-q', 'sub']);
    writeFileSync(join(wt, 'sub', 'unsaved.txt'), 'nested\n');

    const result = await runHook(`git worktree remove --force ${wt}`, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, repo);

    expect(result.code).toBe(0);
    const [name] = snapshots(repo);
    const snapshotDir = join(repo, '.git', 'omc-preserve', name);
    expect(JSON.parse(readFileSync(join(snapshotDir, 'manifest.json'), 'utf8')).skipped).toEqual(['node_modules']);
    expect(existsSync(join(snapshotDir, 'untracked', '.env'))).toBe(true);
    expect(existsSync(join(snapshotDir, 'untracked', 'sub', 'unsaved.txt'))).toBe(true);
    expect(existsSync(join(snapshotDir, 'untracked', 'node_modules'))).toBe(false);
  });

  it('refuses under require a reset fed to bash beside an oversized echo', async () => {
    const repo = dirtyRepo();
    const big = 'x'.repeat(70000);
    const result = await runHook("printf 'echo " + big + "\\ngit -C OTHER reset --hard\\n' | bash; git reset --hard", { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, repo);

    expect(result.code).toBe(2);
  });

  it('refuses git branch -f only for a branch that exists, and snapshots the tip it overwrites', async () => {
    const repo = dirtyRepo();
    git(repo, ['branch', 'feature']);
    const tip = git(repo, ['rev-parse', 'feature']).trim();

    expect((await runHook('git branch -f fresh', { OMC_GIT_GUARDRAILS: '1' }, repo)).code).toBe(0);
    expect((await runHook('git branch -f feature', { OMC_GIT_GUARDRAILS: '1' }, repo)).code).toBe(2);
    // The name is "feature" once the substitution is read: a partial substitution in the name is refused like the name it may be.
    expect((await runHook('git branch -f "$(echo feat)ure"', { OMC_GIT_GUARDRAILS: '1' }, repo)).code).toBe(2);
    // A rename or a copy without force overwrites nothing: git refuses an existing target itself, and the name it cannot read is not a branch overwrite.
    expect((await runHook('git -C "$WT" branch -m a b', { OMC_GIT_GUARDRAILS: '1' }, repo)).code).toBe(0);
    expect((await runHook('git branch -c a b', { OMC_GIT_GUARDRAILS: '1' }, repo)).code).toBe(0);
    expect(snapshots(repo)).toHaveLength(0);

    expect((await runHook('git branch -f feature', { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo)).code).toBe(0);
    const [name] = snapshots(repo);
    expect(JSON.parse(readFileSync(join(repo, '.git', 'omc-preserve', name, 'branch-tips.json'), 'utf8'))).toEqual({
      feature: tip,
    });
  });

  it('allows the git forms that only look like a refused one', async () => {
    const repo = dirtyRepo();
    const env = { OMC_GIT_GUARDRAILS: '1' };
    for (const line of ['git checkout -bfix', 'git switch -cfix', 'git stash pop', "cat <<< 'git push'"]) {
      expect((await runHook(line, env, repo)).code, line).toBe(0);
    }
  });

  it('keeps the commit of the stash entry that git stash drop removes', async () => {
    const repo = dirtyRepo();
    writeFileSync(join(repo, 'tracked.txt'), 'base\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
    writeFileSync(join(repo, 'tracked.txt'), 'stashed\n');
    git(repo, ['stash', 'push', '-q']);
    const entry = git(repo, ['rev-parse', 'stash@{0}']).trim();

    const result = await runHook('git stash drop', { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo);

    expect(result.code).toBe(0);
    const [name] = snapshots(repo);
    expect(JSON.parse(readFileSync(join(repo, '.git', 'omc-preserve', name, 'branch-tips.json'), 'utf8'))).toEqual({
      'stash@{0}': entry,
    });
  });

  it('says the target was not preserved when the directory of a destructive command is unknown', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git -C "$DIR" reset --hard', { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('The target of the command was not preserved');
    expect(result.stdout).not.toContain('Dirty worktree preserved at');
  });

  it('takes no snapshot before git push', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git push origin main', preserve, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toEqual([]);
  });

  it('does not refuse a reset or a clean with a redirection or a substitution on a clean tree under require', async () => {
    const repo = freshGitDir();
    writeFileSync(join(repo, 'tracked.txt'), 'one\n');
    git(repo, ['add', 'tracked.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
    for (const command of ['git reset --hard 2>&1', 'git clean -fd 2>/dev/null', 'git reset --hard "$(git rev-parse HEAD)"']) {
      const result = await runHook(command, { OMC_PRESERVE_DIRTY: 'require' }, repo);
      expect(result.code, command).toBe(0);
      expect(result.stderr, command).not.toContain('target-unknown');
    }
  });

  it('refuses git branch -f with a redirection the way it refuses it without one', async () => {
    const repo = dirtyRepo();
    git(repo, ['branch', 'nowa']);
    const env = { OMC_GIT_GUARDRAILS: '1' };
    const plain = await runHook('git branch -f nowa', env, repo);
    const redirected = await runHook('git branch -f nowa 2>&1', env, repo);

    expect(plain.code).toBe(2);
    expect(redirected.code).toBe(plain.code);
    expect(redirected.stderr).toBe(plain.stderr);
  });

  it('keeps the ignored files of a git clean read behind a shell text that follows a reset', async () => {
    const repo = dirtyRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(repo, 'ignored.log'), 'ignored\n');

    const result = await runHook("bash -c 'git reset --hard'; echo 'git clean -fdx' | sh", { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo).some((name) => readFileSync(join(repo, '.git', 'omc-preserve', name, 'manifest.json'), 'utf8').includes('ignored.log'))).toBe(true);
  });

  it('keeps one copy of the same state for a reset and a reset in a shell text on the same line', async () => {
    const repo = dirtyRepo();
    const result = await runHook("git reset --hard; bash -c 'git reset --hard'", { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(1);
  });

  it('keeps the ignored files of a git clean read behind a here-string', async () => {
    const repo = dirtyRepo();
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(repo, 'ignored.log'), 'ignored\n');

    const result = await runHook("bash <<< 'git clean -fdx'", { OMC_GIT_GUARDRAILS: '0', ...preserve }, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo).some((name) => readFileSync(join(repo, '.git', 'omc-preserve', name, 'manifest.json'), 'utf8').includes('ignored.log'))).toBe(true);
  });

  it('refuses under require a -C value that holds a substitution', async () => {
    const repo = dirtyRepo();
    const result = await runHook(`git -C "${repo}/a$(echo 2)" reset --hard`, { OMC_PRESERVE_DIRTY: 'require' }, repo);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('target-unknown');
  });

  it('keeps a snapshot of the working directory for a clean whose -C value holds a substitution', async () => {
    const repo = dirtyRepo();
    const result = await runHook('git -C "$(pwd)/sub" clean -fd', preserve, repo);

    expect(result.code).toBe(0);
    expect(snapshots(repo)).toHaveLength(1);
  });

  it('refuses a branch overwrite whose alias name holds a substitution', async () => {
    const repo = dirtyRepo();
    git(repo, ['branch', 'nowa']);
    const result = await runHook('git -c alias.b=branch b -f "now$(echo a)"', { OMC_GIT_GUARDRAILS: '1' }, repo);

    expect(result.code).toBe(2);
  });

  function committedRepo(): string {
    const repo = freshGitDir();
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    return repo;
  }

  it('refuses a hook-bypass commit after a branch overwrite of a new name', async () => {
    const result = await runHook('git branch -f nowa && git commit --no-verify -am wip', { OMC_GIT_GUARDRAILS: '1' }, committedRepo());

    expect(result.code).toBe(2);
  });

  it('refuses a hard reset after a branch overwrite of a new name', async () => {
    const result = await runHook('git branch -f nowa; git reset --hard>/dev/null', { OMC_GIT_GUARDRAILS: '1' }, committedRepo());

    expect(result.code).toBe(2);
  });

  it('refuses a stash removal with a target-unknown snapshot followed by a hard reset', async () => {
    const result = await runHook('git stash drop; git reset --hard>/dev/null', { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, committedRepo());

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('target-unknown');
  });

  it('allows a hard reset whose -c value holds a substitution on a clean tree', async () => {
    const result = await runHook('git -c user.name="$(id -un)" reset --hard', { OMC_PRESERVE_DIRTY: 'require' }, committedRepo());

    expect(result.code).toBe(0);
  });

  it('refuses a hard reset glued to a redirection after a push fed to sh', async () => {
    const result = await runHook("echo 'git push' | sh; git reset --hard>/dev/null", { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, dirtyRepo());

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('target-unknown');
  });

  it('refuses a hard reset glued to a redirection after a push in a here-string', async () => {
    const result = await runHook("bash <<< 'git push'; git reset --hard>/dev/null", { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, dirtyRepo());

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('target-unknown');
  });

  // Neither a push nor a branch deletion makes a copy of the work tree, so neither may stand in for the command that discards it.
  it.each([
    'git push; git reset --hard>/dev/null',
    'git push; >/dev/null git reset --hard',
    'git reset --hard>/dev/null; git push',
    'git push>/dev/null; git reset --hard>/dev/null',
    'git push; git checkout .>/dev/null',
    'git branch -D old; git reset --hard>/dev/null',
    'git stash drop; git push>/dev/null; git reset --hard>/dev/null',
    "bash -c 'git push; git reset --hard>/dev/null'",
    'git push; git worktree remove --force>/dev/null ../gone; git reset --hard>/dev/null',
    'find . -maxdepth 0 -exec git push \\; -exec git reset --hard \\;',
  ])('keeps the dirty work tree before %s', async (command) => {
    const repo = dirtyRepo();
    git(repo, ['branch', 'old']);
    const result = await runHook(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' }, repo);

    expect(result.code).toBe(0);
    const patches = snapshots(repo)
      .map((name) => join(repo, '.git', 'omc-preserve', name, 'diff.patch'))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, 'utf8'));
    expect(patches.join('\n')).toContain('+two');
  });

  it.each([
    'git push; >/dev/null git worktree remove --force ../wt',
    'git push; >/dev/null git branch -D old',
    'git push; git stash clear>/dev/null',
  ])('refuses %s when its target cannot be copied and OMC_PRESERVE_DIRTY=require', async (command) => {
    const result = await runHook(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, dirtyRepo());

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('target-unknown');
  });

  it('takes no copy of the work tree for a push or a branch deletion alone', async () => {
    for (const command of ['git push', 'git push>/dev/null', 'git push; echo done', 'git push; git branch -D old']) {
      const repo = dirtyRepo();
      git(repo, ['branch', 'old']);
      const result = await runHook(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, repo);
      expect(result.code, command).toBe(0);
      expect(snapshots(repo).filter((name) => existsSync(join(repo, '.git', 'omc-preserve', name, 'diff.patch'))), command).toEqual([]);
    }
  });

  it('allows a force checkout of the whole tree on a clean tree', async () => {
    for (const command of ['git checkout -f .', 'git checkout -f HEAD -- .']) {
      const result = await runHook(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, committedRepo());
      expect(result.code, command).toBe(0);
    }
  });

  it('keeps exactly one copy for a force checkout of the whole tree on a dirty tree', async () => {
    for (const command of ['git checkout -f .', 'git checkout -f HEAD -- .']) {
      const repo = dirtyRepo();
      await runHook(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' }, repo);
      expect(snapshots(repo), command).toHaveLength(1);
    }
  });

  it('allows a sudo-wrapped hard reset whose user holds a substitution on a clean tree', async () => {
    const result = await runHook('sudo -u "$(id -un)" git reset --hard', { OMC_PRESERVE_DIRTY: 'require' }, committedRepo());

    expect(result.code).toBe(0);
  });

  it('allows a branch overwrite of a new name alone', async () => {
    const result = await runHook('git branch -f nowa', { OMC_GIT_GUARDRAILS: '1' }, committedRepo());

    expect(result.code).toBe(0);
  });
});
