/**
 * Tests of scripts/lib/role-bash-guard.mjs: the read-only profile (readonly) and the verify profile (verify).
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateRoleBash, evaluateRoleToolCall, parseRoleBashRoles, roleGuardsTool } from '../../scripts/lib/role-bash-guard.mjs';
import { renderTeamApiJsonStdin, renderTeamApiText } from '../../scripts/lib/team-api-text-command.mjs';
import { formatOmcCliInvocation } from '../../src/utils/omc-cli-rendering.js';

const ro = (command: string) => evaluateRoleBash(command, 'readonly').ok;
const vf = (command: string) => evaluateRoleBash(command, 'verify').ok;
const roIn = (command: string, cwd: string) => evaluateRoleBash(command, 'readonly', { cwd }).ok;

describe('role Bash guard: brace lists, uniq, --web= and /tmp checkouts', () => {
  it('refuses brace lists that expand into options, quoted, nested or empty words', () => {
    for (const command of [
      "find . {'-delete','-true'}",
      'find . {,}-delete',
      'find . {-delete,-true{,}}',
      'find . -{delete,{x}}',
      "git diff {'--output=pwn',HEAD}",
      'git diff {,}--output=pwn',
      'git log {--output=pwn,HEAD{,}}',
      'git diff --outpu{t,t}=pwn',
      'sort --outpu{t,t}=pwn src/a.ts',
      'find . -delet{e,e}',
      'find . {-delete,-print}',
      'uniq src/a.ts{,.bak}',
      'uniq a{,.bak{}}',
    ]) {
      expect(ro(command), command).toBe(false);
    }
  });

  it('keeps plain brace lists', () => {
    for (const command of ['ls {src,tests}', 'git diff HEAD -- {src,tests}', 'grep -n x {src,scripts}/a.ts', 'echo {1..3}']) {
      expect(ro(command), command).toBe(true);
    }
  });

  it('refuses gh --web= and keeps gh --json', () => {
    expect(ro('gh pr view 1 --web=true')).toBe(false);
    expect(ro('gh pr view 1 --json title')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses a /tmp redirect into the hook working directory, and keeps redirects into other directories', () => {
    const base = mkdtempSync('/tmp/omc-rbg-');
    const proj = join(base, 'proj');
    const other = join(base, 'other');
    mkdirSync(join(proj, '.git'), { recursive: true });
    mkdirSync(join(proj, 'src'));
    mkdirSync(other);
    try {
      expect(roIn(`git diff >| ${proj}/out.diff`, proj)).toBe(false);
      expect(roIn(`git diff > ${proj}/src/a.ts`, proj)).toBe(false);
      expect(roIn(`git diff > ${base}/plain.diff`, proj)).toBe(true);
      expect(roIn(`git diff > ${other}/plain.diff`, proj)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('role Bash guard: brace expansion, gh and /tmp redirections', () => {
  it('refuses a brace expansion that turns into options, and passes a quoted or non-option one', () => {
    expect(ro('find . {-delete,-print}')).toBe(false);
    expect(ro('find . -{delete,print}')).toBe(false);
    expect(ro('find . "{-delete,-print}"')).toBe(true);
    expect(ro("find . -name '*.{ts,js}' -print")).toBe(true);
    expect(ro('grep -r foo src/*.{ts,js}')).toBe(true);
    expect(ro('git diff --outpu{t,t}=pwn')).toBe(false);
    expect(ro('git log --ou{tput=pwn,tput=pwn}')).toBe(false);
    expect(ro('sort --outpu{t,t}=pwn src/a.ts')).toBe(false);
    expect(ro('find . -delet{e,e}')).toBe(false);
    expect(ro('find . -{delete,print}')).toBe(false);
    expect(ro('uniq src/a.ts{,.bak}')).toBe(false);
    expect(ro('ls {src,tests}')).toBe(true);
    expect(ro('git diff HEAD -- {src,tests}')).toBe(true);
    expect(ro('grep -n x {src,scripts}/a.ts')).toBe(true);
    expect(ro('echo {1..3}')).toBe(true);
  });

  it('refuses a verify-profile brace list that makes an option from its unquoted braces, and expands its unquoted alternatives past quotes', () => {
    for (const command of [
      "find . {-delete,'-print'}",
      "find . -name x {-delete,''}",
      'find . {-exec,rm,"{}",+}',
      'find . -{delete,"x"}',
      'git diff {--output=out,"HEAD"}',
      'git log {--output,"out"}',
      'git grep {-O,"x"} foo',
    ]) {
      expect(vf(command), command).toBe(false);
    }
    // A quoted or escaped brace is text, not a brace list: the shell passes it as written.
    expect(vf('find . "{-delete,-print}"')).toBe(true);
    expect(vf('find . \\{-delete,-print\\}')).toBe(true);
  });

  it('refuses a verify-profile command name that is an unquoted brace list, with or without a path, behind a wrapper, an assignment or in a shell text', () => {
    for (const command of [
      '{rm,x} plik',
      '{rm,-rf,x}',
      'sudo {rm,x} plik',
      'env FOO=1 {rm,x} plik',
      'FOO=1 {rm,x} plik',
      'xargs {rm,x} plik',
      '/bin/{rm,x} plik',
      '{ls,-la} .',
      '{rm,-rf,./build}',
      '{rm,src/a.ts}',
      '{git,push,origin,HEAD:refs/heads/main}',
      '{find,./sub,-delete}',
      '{/bin/rm,-rf,sub}',
      'sudo {rm,-rf,./x}',
      'env A=1 {rm,./x}',
      'x | xargs {rm,./x}',
      "sh -c '{rm,-rf,./x}'",
      'eval "{rm,x} plik"',
      'eval "{rm,x}" plik',
      'sh -c "{rm,x} plik"',
    ]) {
      expect(vf(command), command).toBe(false);
    }
    // A plain word with a slash has no brace list: it is a path, and it is allowed.
    for (const command of ['./node_modules/.bin/vitest run', '/usr/bin/node -e 1', './scripts/check.sh']) {
      expect(vf(command), command).toBe(true);
    }
    // A quoted or escaped name is read as written: no brace list.
    for (const command of ['"{rm,x}" plik', "'{rm,x}' plik", '\\{rm,x\\} plik']) {
      expect(vf(command), command).toBe(true);
    }
  });

  it('allows the gh pr and gh run reads, and refuses other gh subcommands', () => {
    expect(ro('gh pr view 12')).toBe(true);
    expect(ro('gh pr diff 12 --name-only')).toBe(true);
    expect(ro('gh run view 9 --log')).toBe(true);
    expect(ro('gh pr merge 12')).toBe(false);
    expect(ro('gh api repos/x/y -X POST')).toBe(false);
    expect(ro('gh')).toBe(false);
    expect(ro('gh pr view 1 --web')).toBe(false);
    expect(ro('gh run view 9 -w')).toBe(false);
    expect(ro('gh pr view 1 -Rw')).toBe(false);
    expect(ro('gh pr view 1 --json title')).toBe(true);
  });

  it('lets a read-only command write a file under /tmp, and refuses other writes', () => {
    expect(ro('git diff HEAD > /tmp/review.diff')).toBe(true);
    expect(ro('git diff >> /tmp/review.diff')).toBe(true);
    expect(ro('git diff > docs/out.patch')).toBe(false);
    expect(ro('git diff > /tmp/../etc/passwd')).toBe(false);
    expect(ro('git diff > /tmp/$USER.diff')).toBe(false);
  });
});

describe('brace expansion of a long word', () => {
  it('decides a word of 100000 unclosed braces in linear time', () => {
    const started = performance.now();
    ro(`ls ${'{'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('readonly profile: commands and pipelines', () => {
  it('lets read-only commands through, also in a pipeline', () => {
    expect(ro('rg foo src | head -20')).toBe(true);
    expect(ro('ls -la')).toBe(true);
    expect(ro('uniq a')).toBe(true);
    expect(ro('ls -la | grep x && pwd')).toBe(true);
  });

  it('refuses a write redirection, a clobbering one, an input-output one and an assignment before the command', () => {
    expect(ro('ls > out.txt')).toBe(false);
    expect(ro('ls >| out.txt')).toBe(false);
    expect(ro('ls <> out.txt')).toBe(false);
    expect(ro('FOO=1 ls')).toBe(false);
  });

  it('accepts the read-only redirections and refuses the others', () => {
    expect(ro('ls 2>&1 >/dev/null')).toBe(true);
    expect(ro('ls 2>/dev/null')).toBe(true);
    expect(ro('ls &>/dev/null')).toBe(true);
    expect(ro('ls &>> out')).toBe(false);
  });

  it('refuses a command that is not on the list and a sed or perl in-place edit', () => {
    expect(ro('rm x')).toBe(false);
    expect(ro('sed -i s/a/b/ f')).toBe(false);
  });

  it('refuses a background job and an operator the splitter cannot read', () => {
    expect(ro('ls & rm x')).toBe(false);
    expect(ro('ls\nrm x')).toBe(false);
    expect(ro('echo $(rm x)')).toBe(false);
  });

  it('refuses a command word that is a relative path, though the basename is on the list', () => {
    expect(ro('./ls')).toBe(false);
    expect(ro('/bin/ls')).toBe(true);
  });

  it('refuses a wrapper around a command that is not on the list', () => {
    expect(ro('env rm x')).toBe(false);
    expect(ro('timeout 5 rm x')).toBe(false);
    expect(ro('env ls')).toBe(true);
  });
});

describe('readonly profile: options of the listed commands', () => {
  it('expands a comma group with nested braces, so a forbidden option in it is refused and a brace without a comma is a word', () => {
    expect(ro('find . {-delete,-name,{x}}')).toBe(false);
    expect(ro('find . {-name,{-delete,x}}')).toBe(false);
    expect(ro('find . -name {x}')).toBe(true);
  });

  it('refuses the forbidden options of rg, tree, file, sort, date and find', () => {
    expect(ro('rg --pre cat x')).toBe(false);
    expect(ro('rg --pre-glob "*" x')).toBe(false);
    expect(ro('rg --hostname-bin x y')).toBe(false);
    expect(ro('tree -o out')).toBe(false);
    expect(ro('tree --output out')).toBe(false);
    expect(ro('file -C x')).toBe(false);
    expect(ro('file --compile x')).toBe(false);
    expect(ro('sort -o out a')).toBe(false);
    expect(ro('sort --output out a')).toBe(false);
    expect(ro('sort --compress-program x a')).toBe(false);
    expect(ro('date -s "2020"')).toBe(false);
    expect(ro('date --set 2020')).toBe(false);
    expect(ro('find . -name x -delete')).toBe(false);
    expect(ro('find . -exec rm {} ;')).toBe(false);
    expect(ro('find . -fprint out')).toBe(false);
    expect(ro('find . -name x -print0')).toBe(true);
  });

  it('refuses a forbidden short option in a cluster or glued to its value, and a long one by its prefix or its value', () => {
    expect(ro('sort -ro out a')).toBe(false);
    expect(ro('sort -uo out f')).toBe(false);
    expect(ro('sort -oout f')).toBe(false);
    expect(ro('sort --outp=x f')).toBe(false);
    expect(ro('tree -Co out')).toBe(false);
  });

  it('refuses uniq with two positional arguments, because the second is the output file', () => {
    expect(ro('uniq a b')).toBe(false);
    expect(ro('uniq a')).toBe(true);
  });
});

describe('readonly profile: git', () => {
  it('lets the read-only subcommands through', () => {
    expect(ro('git log --oneline -5')).toBe(true);
    expect(ro('git status')).toBe(true);
    expect(ro('git -C src log -1')).toBe(true);
  });

  it('refuses configuration, directories outside the working one, and the subcommands that change state', () => {
    expect(ro('git -c core.pager=sh log')).toBe(false);
    expect(ro('git --git-dir=/x log')).toBe(false);
    expect(ro('git -C /etc log')).toBe(false);
    expect(ro('git -C ../other log')).toBe(false);
    expect(ro('git checkout .')).toBe(false);
    expect(ro('git -C ~ status')).toBe(false);
    expect(ro('git -C ~/src status')).toBe(false);
    expect(ro('git -C ~root status')).toBe(false);
    expect(ro('git -C ~- status')).toBe(false);
    expect(ro('git -C~ status')).toBe(false);
    expect(ro('git -C{~,.} status')).toBe(false);
    expect(ro('git -C{/etc,.} log')).toBe(false);
    expect(ro('git -C {/etc,.} log')).toBe(false);
    expect(ro('git -C{..,.} status')).toBe(false);
    expect(ro('git -C s*c status')).toBe(false);
    expect(ro('git -C s[r]c status')).toBe(false);
    expect(ro('git branch')).toBe(false);
    expect(ro('git stash')).toBe(false);
  });

  it('refuses the output and external-program options of the subcommands, also glued or abbreviated', () => {
    expect(ro('git diff --output=x')).toBe(false);
    expect(ro('git diff --ext-diff')).toBe(false);
    expect(ro('git show --textconv HEAD')).toBe(false);
    expect(ro('git diff --no-index a b')).toBe(false);
    expect(ro('git grep --open-files-in-pager=rm x')).toBe(false);
    expect(ro('git grep --op=rm x')).toBe(false);
    expect(ro('git grep -Osh x')).toBe(false);
  });
});

describe('readonly profile: xargs and the OMC CLI', () => {
  it('lets xargs run only the read-only commands, with its own options', () => {
    expect(ro("find . -name '*.ts' -print0 | xargs -0 grep -l foo")).toBe(true);
    expect(ro('find . | xargs rm')).toBe(false);
    expect(ro('echo -delete | xargs find .')).toBe(false);
    expect(ro("printf '%s\\n' -o out | xargs sort")).toBe(false);
    expect(ro('find . | xargs -I{} cat {}')).toBe(false);
    expect(ro('find . | xargs -i cat {}')).toBe(false);
    expect(ro('find . | xargs --replace cat {}')).toBe(false);
  });

  it('lets the OMC state reads through and refuses the state writes', () => {
    expect(ro('omc state read ralph')).toBe(true);
    expect(ro('omc state list-active')).toBe(true);
    expect(ro('omc state clear ralph')).toBe(false);
  });
});

describe('ANSI-C words', () => {
  it('matches the options, the command names and the write targets on the decoded value of a $\'...\' word', () => {
    expect(ro("find . $'-\\x64elete'")).toBe(false);
    expect(ro("sort $'-\\x6f' /tmp/x f")).toBe(false);
    expect(ro("git $'-\\x63' x")).toBe(false);
    expect(vf("$'\\x72m' -rf src")).toBe(false);
    expect(vf("echo x > $'/tmp/\\x2e\\x2e/etc/x'")).toBe(false);
  });

  it('lets a $\'...\' word through when its decoded value is allowed', () => {
    expect(ro("find . $'-\\x6eame' '*.ts'")).toBe(true);
    expect(vf("echo x > $'/tmp/\\x61'")).toBe(true);
  });

  it('refuses a $\'...\' word whose escapes do not decode', () => {
    expect(ro("cat $'\\q'")).toBe(false);
    expect(ro("echo $'a\\nb'")).toBe(false);
    expect(vf("$'\\x72m\\0' -rf src")).toBe(false);
  });

  it('refuses a raw NUL byte in the command under both profiles', () => {
    for (const profile of ['readonly', 'verify'] as const) {
      const verdict = evaluateRoleBash('r\0m -rf src', profile);
      expect(verdict.ok, profile).toBe(false);
      expect(verdict.reason, profile).toMatch(/NUL byte/);
    }
  });

  it('refuses a $\'...\' word with a control escape in both profiles, though bash decodes \\t and \\n exactly (fail-closed, see docs/HOOKS.md)', () => {
    expect(ro("git log --format=$'%h\\t%s'")).toBe(false);
    expect(vf("printf $'%s\\n' x | tee /tmp/out")).toBe(false);
    expect(vf("FOO=$'a\\nb' npm test")).toBe(false);
    expect(vf("grep -P $'\\t' file")).toBe(false);
  });
});

describe('verify profile', () => {
  it('lets the test runners and scripts run, with the redirections to the test output', () => {
    expect(vf('npm test')).toBe(true);
    expect(vf('npx vitest run src/a.test.ts 2>&1')).toBe(true);
    expect(vf("bash -c 'npm test'")).toBe(true);
    expect(vf('timeout 60 npm test')).toBe(true);
    expect(vf('CI=1 npm test')).toBe(true);
  });

  it('refuses writes outside /tmp, .omc and /dev/null, and writes through an expansion or a parent directory', () => {
    expect(vf('echo x > src/a.ts')).toBe(false);
    expect(vf('echo x > /etc/a')).toBe(false);
    expect(vf('echo x > /tmp/../etc/a')).toBe(false);
    expect(vf('echo x > /tmp/$NAME')).toBe(false);
    expect(vf('echo x > /tmp/a')).toBe(true);
    expect(vf('echo x > .omc/a.txt')).toBe(true);
    expect(vf('echo x >| src/a.ts')).toBe(false);
    expect(vf('echo x &>> src/a.ts')).toBe(false);
    expect(vf('echo x >&file')).toBe(false);
  });

  it('does not take the text of $TMPDIR for a temp directory, so a write through it is refused', () => {
    expect(vf('echo x > ${TMPDIR}/owned')).toBe(false);
    expect(vf('echo x > $TMPDIR/owned')).toBe(false);
    expect(vf('export TMPDIR=/etc; echo x > ${TMPDIR}/owned')).toBe(false);
    expect(vf('echo x | tee ${TMPDIR}/owned')).toBe(false);
    expect(vf('git -C ~ status')).toBe(false);
  });

  it('refuses the commands that change files, also behind a wrapper or in a shell -c', () => {
    expect(vf('rm -rf dist')).toBe(false);
    expect(vf('env rm x')).toBe(false);
    expect(vf('timeout 5 rm x')).toBe(false);
    expect(vf("bash -c 'rm x'")).toBe(false);
    expect(vf('bash -o pipefail -c "rm x"')).toBe(false);
    expect(vf("zsh -c -onomatch 'rm -rf src'")).toBe(false);
    expect(vf('mv a b')).toBe(false);
    expect(vf('git commit -m x')).toBe(false);
    expect(vf('git checkout .')).toBe(false);
    expect(vf('find . -exec rm {} ;')).toBe(false);
  });

  it('refuses tee outside the writable places, and sed or perl in-place edits', () => {
    expect(vf('echo x | tee src/a.ts')).toBe(false);
    expect(vf('echo x | tee /tmp/a')).toBe(true);
    expect(vf('sed -i s/a/b/ f')).toBe(false);
    expect(vf('perl -pi -e s/a/b/ f')).toBe(false);
  });

  it('refuses a shell that reads its script from its input, and a text nested deeper than three levels', () => {
    expect(vf('echo "rm x" | bash')).toBe(false);
    expect(vf('eval eval eval true')).toBe(true);
    expect(vf('eval eval eval eval true')).toBe(false);
  });

  it('lets python read a here-document from its input and refuses the other commands that read one', () => {
    expect(vf("python3 - <<'EOF'\nprint('x')\nEOF")).toBe(true);
    expect(vf("bash <<'EOF'\nrm x\nEOF")).toBe(false);
    expect(vf("cat <<'EOF'\nx\nEOF")).toBe(false);
  });

  it('refuses a command text the splitter cannot read', () => {
    expect(vf('echo `rm x`')).toBe(false);
    expect(vf('(cd x; npm test)')).toBe(false);
  });
});

describe('readonly profile: file writers, Monitor, PowerShell and the team worker', () => {
  const worker = '/state/workers/w1';

  it('refuses Edit, Write, MultiEdit and NotebookEdit outside a team worker directory', () => {
    expect(evaluateRoleToolCall('readonly', 'Edit', { file_path: '/repo/a.ts' }).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Write', { file_path: '/repo/a.ts' }).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'MultiEdit', { file_path: '/repo/a.ts' }).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'NotebookEdit', { notebook_path: '/repo/n.ipynb' }).ok).toBe(false);
  });

  it('lets a team worker Edit only its own worker directory, never Write', () => {
    const options = { ownWorkerDir: worker };
    expect(evaluateRoleToolCall('readonly', 'Edit', { file_path: `${worker}/status.json` }, options).ok).toBe(true);
    expect(evaluateRoleToolCall('readonly', 'Edit', { file_path: `${worker}/../w2/status.json` }, options).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Edit', { file_path: '/state/workers/w10/status.json' }, options).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Edit', { file_path: '/repo/a.ts' }, options).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Edit', { file_path: worker }, options).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Edit', {}, options).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Write', { file_path: `${worker}/status.json` }, options).ok).toBe(false);
  });

  it('lets a team worker run only the team API, and refuses it for a subagent', () => {
    const team = { teamApi: true };
    expect(evaluateRoleBash('omc team api claim-task --json', 'readonly', team).ok).toBe(true);
    expect(evaluateRoleBash('omc team api claim-task', 'readonly').ok).toBe(false);
    expect(evaluateRoleBash('omc team api x; rm -rf x', 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('omc team', 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('./omc team api x', 'readonly', team).ok).toBe(false);
    // The bridge form that OMC renders when omc is not on PATH is the same team API call.
    const bridge = formatOmcCliInvocation('team api claim-task --input \'{"team_name":"t","task_id":"1","worker":"w"}\' --json', { omcAvailable: false, env: { CLAUDE_PLUGIN_ROOT: '/plugin' } as NodeJS.ProcessEnv });
    expect(bridge.startsWith('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api claim-task')).toBe(true);
    expect(evaluateRoleBash(bridge, 'readonly', team).ok).toBe(true);
    expect(evaluateRoleBash(bridge, 'readonly').ok).toBe(false);
    expect(evaluateRoleBash(`${bridge}; rm -rf x`, 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs ask codex x', 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('node ./bridge/cli.cjs team api claim-task', 'readonly', team).ok).toBe(false);
    // The program word is judged as written: single quotes make a literal file name, and an unquoted expansion is another spelling.
    expect(evaluateRoleBash("node '$CLAUDE_PLUGIN_ROOT/bridge/cli.cjs' team api claim-task", 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('node $CLAUDE_PLUGIN_ROOT/bridge/cli.cjs team api claim-task', 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('node "$CLAUDE_PLUGIN_ROOT/bridge/cli.cjs" team api claim-task', 'readonly', team).ok).toBe(false);
    expect(evaluateRoleBash('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api claim-task', 'readonly', team).ok).toBe(true);
    const noPlugin = formatOmcCliInvocation('team api read-task --input \'{}\'', { omcAvailable: false, env: {} as NodeJS.ProcessEnv });
    expect(noPlugin).toBe('omc team api read-task --input \'{}\'');
    expect(evaluateRoleBash(noPlugin, 'readonly', team).ok).toBe(true);
  });

  it('lets a read-only role call the team reads list-tasks, read-config and --help, with or without the worker flag', () => {
    const input = "--input '{\"team_name\":\"demo\"}' --json";
    for (const command of [`omc team api list-tasks ${input}`, `omc team api read-config ${input}`, 'omc team api --help']) {
      expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(true);
      expect(evaluateRoleBash(command, 'readonly', { teamApi: true }).ok, command).toBe(true);
    }
    expect(evaluateRoleBash(`omc team api list-tasks ${input}; omc team api create-task ${input}`, 'readonly').ok).toBe(false);
  });

  it('refuses a team API verb that writes for a read-only role, with or without the worker flag', () => {
    const input = "--input '{\"team_name\":\"demo\"}' --json";
    for (const verb of ['create-task', 'update-task', 'cleanup', 'broadcast', 'write-worker-inbox', 'append-event', 'recover-worker']) {
      expect(evaluateRoleBash(`omc team api ${verb} ${input}`, 'readonly').ok, verb).toBe(false);
      expect(evaluateRoleBash(`omc team api ${verb} ${input}`, 'readonly', { teamApi: true }).ok, verb).toBe(false);
    }
    expect(evaluateRoleBash(`node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api create-task ${input}`, 'readonly').ok).toBe(false);
  });

  it('refuses Bash writes, and Monitor and PowerShell writes, with the read commands allowed', () => {
    expect(evaluateRoleToolCall('readonly', 'Bash', { command: 'rm -rf x' }).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Bash', { command: 'git status && rg foo src' }).ok).toBe(true);
    expect(evaluateRoleToolCall('readonly', 'Monitor', { command: 'rm x' }).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'Monitor', { command: 'cat x' }).ok).toBe(true);
    expect(evaluateRoleToolCall('readonly', 'PowerShell', { command: 'Get-Content x' }).ok).toBe(false);
  });

  it('refuses conflict_resolve for the read profile only, and leaves conflict_list unjudged', () => {
    const resolve = { path: 'src/a.ts', block: 1, hash: 'h', take: 'ours' };
    expect(roleGuardsTool('readonly', 'mcp__t__conflict_resolve')).toBe(true);
    expect(evaluateRoleToolCall('readonly', 'mcp__t__conflict_resolve', resolve).ok).toBe(false);
    expect(evaluateRoleToolCall('verify', 'mcp__t__conflict_resolve', resolve).ok).toBe(true);
    expect(roleGuardsTool('verify', 'mcp__t__conflict_resolve')).toBe(false);
    expect(roleGuardsTool('readonly', 'mcp__t__conflict_list')).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'mcp__t__conflict_list', { path: 'src/a.ts' }).ok).toBe(true);
  });

  it('refuses gitlab_write for the read profile, and still lets the read-only gitlab_view through', () => {
    expect(roleGuardsTool('readonly', 'gitlab_write')).toBe(true);
    expect(roleGuardsTool('readonly', 'mcp__t__gitlab_write')).toBe(true);
    expect(evaluateRoleToolCall('readonly', 'gitlab_write', { op: 'mr_push' }).ok).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'mcp__t__gitlab_write', { op: 'mr_note' }).ok).toBe(false);
    expect(roleGuardsTool('verify', 'gitlab_write')).toBe(false);
    expect(evaluateRoleToolCall('verify', 'gitlab_write', { op: 'mr_push' }).ok).toBe(true);
    expect(roleGuardsTool('readonly', 'gitlab_view')).toBe(false);
    expect(evaluateRoleToolCall('readonly', 'gitlab_view', { op: 'mr' }).ok).toBe(true);
    expect(evaluateRoleToolCall('readonly', 'mcp__t__gitlab_view', { op: 'mr' }).ok).toBe(true);
  });

  it('judges Edit for the read profile only, and leaves Read, Grep and Glob unjudged', () => {
    expect(roleGuardsTool('readonly', 'Edit')).toBe(true);
    expect(roleGuardsTool('verify', 'Edit')).toBe(false);
    expect(roleGuardsTool('readonly', 'Read')).toBe(false);
    expect(roleGuardsTool('readonly', 'Grep')).toBe(false);
    expect(roleGuardsTool('readonly', 'Glob')).toBe(false);
  });
});

describe('readonly profile: rendered stdin forms of the team API', () => {
  const team = { teamApi: true };
  const prefixes = ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs'];
  const input = { team_name: 'demo', from_worker: 'worker-1', to_worker: 'leader-fixed' };
  const textForm = (prefix: string, text = 'hello') =>
    renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text });
  const jsonForm = (prefix: string, body = 'hi') =>
    renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body } });
  const formsFor = (prefix: string): Array<[string, string]> => [
    ['text form', textForm(prefix)],
    ['JSON form', jsonForm(prefix)],
  ];

  const refusedMutations: Array<[string, (command: string) => string]> = [
    ['an unquoted delimiter', (command) => command.replace("<<'OMC_TEXT'", '<<OMC_TEXT')],
    ['a command before it joined by &&', (command) => `echo x && ${command}`],
    ['a command before it on an earlier line', (command) => `echo x\n${command}`],
    ['a command after it on a later line', (command) => `${command}\necho x`],
    ['a pipe before it', (command) => `echo x | ${command}`],
    ['a pipe after the command line', (command) => command.replace('\n', ' | cat\n')],
    ['a pipe after the closing delimiter', (command) => `${command} | cat`],
    ['a redirection after the command', (command) => command.replace('\n', ' > out.txt\n')],
    ['a redirection after the closing delimiter', (command) => `${command} > out.txt`],
    ['a command substitution before it', (command) => `$(echo x) ${command}`],
    ['a command substitution in the delimiter', (command) => command.replace("<<'OMC_TEXT'", "<<'$(id)'")],
    ['text after the closing delimiter', (command) => command.replace(/\nOMC_TEXT$/, '\nOMC_TEXT trailing')],
    ['a trailing space on the closing delimiter', (command) => command.replace(/\nOMC_TEXT$/, '\nOMC_TEXT ')],
  ];

  it.each(prefixes)('allows both rendered stdin forms for %s only when the call is a team API of a team worker', (prefix) => {
    for (const [name, command] of formsFor(prefix)) {
      expect(evaluateRoleBash(command, 'readonly', team).ok, `${name}: ${command}`).toBe(true);
      expect(evaluateRoleBash(command, 'readonly').ok, `${name} without teamApi`).toBe(false);
    }
  });

  it.each(prefixes)('allows shell syntax in the quoted here-document body for %s', (prefix) => {
    const command = textForm(prefix, '$(touch pwned)\n`id`\n$HOME');

    expect(evaluateRoleBash(command, 'readonly', team).ok).toBe(true);
  });

  it.each(prefixes)('refuses every other here-document and mutation of a rendered form for %s', (prefix) => {
    for (const [formName, base] of formsFor(prefix)) {
      for (const [change, mutate] of refusedMutations) {
        const command = mutate(base);
        expect(evaluateRoleBash(command, 'readonly', team).ok, `${change} in the ${formName}`).toBe(false);
      }
    }
    for (const command of [
      `${prefix} team api send-message --input - --json <<EOF\n{"team_name":"demo"}\nEOF`,
      `${prefix} team api send-message --text-stdin body <<'EOF'\nhello\nEOF`,
      textForm(prefix, '$(touch pwned)').replace("<<'OMC_TEXT'", '<<OMC_TEXT'),
      jsonForm(prefix, '$(touch pwned)').replace("<<'OMC_TEXT'", '<<OMC_TEXT'),
    ]) {
      expect(evaluateRoleBash(command, 'readonly', team).ok, command).toBe(false);
    }
  });
});

describe('readonly profile: the team API verbs a team worker is told to call', () => {
  const team = { teamApi: true };
  const workerVerbs = ['claim-task', 'transition-task-status', 'mailbox-list', 'mailbox-mark-delivered', 'read-task', 'release-task-claim', 'renew-task-claim', 'send-message', 'write-task-checkpoint'];
  const input = `'{"team_name":"demo-team","from_worker":"worker-1","to_worker":"leader-fixed","body":"hi"}'`;
  const forms = (verb: string) => [
    `omc team api ${verb} --input ${input} --json`,
    `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api ${verb} --input ${input} --json`,
  ];

  it('lets a team worker call each verb of the worker list, in both forms', () => {
    for (const verb of workerVerbs) {
      for (const command of forms(verb)) {
        expect(evaluateRoleBash(command, 'readonly', team).ok, command).toBe(true);
      }
    }
  });

  it('refuses broadcast, cleanup and the other verbs outside the worker list, in both forms', () => {
    for (const verb of ['broadcast', 'cleanup', 'orphan-cleanup', 'write-shutdown-request', 'get-summary']) {
      for (const command of forms(verb)) {
        expect(evaluateRoleBash(command, 'readonly', team).ok, command).toBe(false);
      }
    }
  });

  it('refuses a text form of broadcast and allows the same text through send-message', () => {
    const fields = { team_name: 'demo-team', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    const text = 'use tmux split-window';
    const sendMessage = renderTeamApiText({ prefix: 'omc', operation: 'send-message', input: fields, field: 'body', text });
    const broadcast = renderTeamApiText({ prefix: 'omc', operation: 'broadcast', input: fields, field: 'body', text });
    expect(evaluateRoleBash(sendMessage, 'readonly', team).ok).toBe(true);
    expect(evaluateRoleBash(broadcast, 'readonly', team).ok).toBe(false);
  });
});

describe('role map', () => {
  it('reads agent type and profile pairs and skips the entries with another profile', () => {
    const roles = parseRoleBashRoles('oh-my-claudecode:executor=readonly, oh-my-claudecode:verifier=verify, x=other');
    expect([...roles.entries()]).toEqual([
      ['oh-my-claudecode:executor', 'readonly'],
      ['oh-my-claudecode:verifier', 'verify'],
    ]);
  });
});
