import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { guardrailsVerdict, normalizePowerShell } from '../../scripts/git-guardrails.mjs';
import { evaluatedTexts, powershellDelivery } from '../../scripts/lib/delivery-powershell.mjs';

// The guard's verdict on one PowerShell call, with the guard on.
const verdict = (command) =>
  guardrailsVerdict({ tool_name: 'PowerShell', tool_input: { command }, cwd: process.cwd(), session_id: 'test' });

const UNREAD = 'a PowerShell text the guard cannot read';

describe('git guardrails: PowerShell evaluators run the text they start', () => {
  let saved;
  beforeEach(() => {
    saved = { guard: process.env.OMC_GIT_GUARDRAILS, preserve: process.env.OMC_PRESERVE_DIRTY };
    process.env.OMC_GIT_GUARDRAILS = '1';
    process.env.OMC_PRESERVE_DIRTY = 'off';
  });
  afterEach(() => {
    process.env.OMC_GIT_GUARDRAILS = saved.guard;
    process.env.OMC_PRESERVE_DIRTY = saved.preserve;
  });

  // [command, the label of the refused command, or null when the call passes]
  it.each([
    ['iex "git push origin main"', 'git push'],
    ["Invoke-Expression 'git reset --hard'", 'git reset --hard'],
    ["Invoke-Expression -Command 'git reset --hard'", 'git reset --hard'],
    ["iex -Command:'git reset --hard'", 'git reset --hard'],
    ['pwsh -c "git push"', 'git push'],
    ['pwsh -NoProfile -Command "git reset --hard"', 'git reset --hard'],
    ['pwsh -c:"git reset --hard"', 'git reset --hard'],
    ['pwsh -ExecutionPolicy Bypass -c "git push"', 'git push'],
    ["powershell -c 'git push'", 'git push'],
    ['powershell.exe -NoProfile -Command "git reset --hard"', 'git reset --hard'],
    ['cmd /c git push', 'git push'],
    ['cmd /k "git reset --hard"', 'git reset --hard'],
    ['cmd.exe /s /c "git push"', 'git push'],
    ['cmd /c"git reset --hard"', 'git reset --hard'],
    ['cmd /d/c "git reset --hard"', 'git reset --hard'],
    ['cmd /r "git reset --hard"', 'git reset --hard'],
    ['cmd /c call git reset --hard', 'git reset --hard'],
    ['cmd /c start git reset --hard', 'git reset --hard'],
    ['cmd /c start /wait git reset --hard', 'git reset --hard'],
    ['cmd /c if exist x git reset --hard', 'git reset --hard'],
    ['cmd /c @git reset --hard', 'git reset --hard'],
    ["Start-Process git -ArgumentList 'push origin main'", 'git push'],
    ["Start-Process git 'reset --hard'", 'git reset --hard'],
    ["Start-Process -ArgumentList 'reset --hard' -FilePath git", 'git reset --hard'],
    ["saps -Args 'reset --hard' git", 'git reset --hard'],
    ["Start-Process git -ArgumentList '-C . reset --hard'", 'git reset --hard'],
    ["Start-Process pwsh -ArgumentList '-c \"git reset --hard\"'", 'git reset --hard'],
    ["Start-Process -FilePath:git -ArgumentList:'reset --hard'", 'git reset --hard'],
    ["Start-Process git -ArgumentList 'reset', '--hard'", 'git reset --hard'],
    ['Start-Process git -ArgumentList "clean", "-fdx"', 'git clean -f'],
    ['Start-Process git -ArgumentList reset, --hard', 'git reset --hard'],
    ["Start-Process git 'reset','--hard'", 'git reset --hard'],
    ["Start-Process git -ArgumentList '-C', 'repo', 'reset', '--hard'", 'git reset --hard'],
    ["Start-Process git '-C','repo','reset','--hard'", 'git reset --hard'],
    ["Start-Process git -ArgumentList:'reset','--hard'", 'git reset --hard'],
    ["Start-Process -WorkingDirectory ../SB git 'reset --hard'", 'git reset --hard'],
    ["Start-Process -Working C:\\r git 'reset --hard'", 'git reset --hard'],
    ['pwsh -WorkingDirectory /x -c "git push"', 'git push'],
    ['start git push', 'git push'],
    ["`i`ex 'git reset --hard'", 'git reset --hard'],
    ["Invoke-Expr`ession 'git reset --hard'", 'git reset --hard'],
    ['pw`sh -c \'git reset --hard\'', 'git reset --hard'],
    ['c`md /c "git reset --hard"', 'git reset --hard'],
    ["@'\ngit reset --hard\n'@ | iex", 'git reset --hard'],
    ['"git reset --hard" | pwsh -c -', 'git reset --hard'],
    ['"git reset --hard" | pwsh -File -', 'git reset --hard'],
    ["Set-Location /tmp/x; iex 'git reset --hard'", 'git reset --hard'],
    ["Set-Location -Path /tmp/x; pwsh -c 'git push'", 'git push'],
    ['cmd /c "echo" ; cmd /c "git push"', 'git push'],
    ['<# a <# b #> git reset --hard', 'git reset --hard'],
    ['pwsh -File script.ps1 -c \'git push\'', null],
    ["iex 'Get-ChildItem'", null],
    ['iex $x', null],
    ['pwsh -c $x', null],
    ['Get-Content notes.txt | iex', null],
    ["Start-Process git -ArgumentList 'status', '--short'", null],
    ["Start-Process git 'status','--short'", null],
    ['"git push --force is banned" | pwsh -File .\\log.ps1', null],
    ['cmd /c if exist x echo git reset --hard', null],
    ['git status', null],
    ['git diff', null],
    ['Get-ChildItem', null],
  ])('%s -> %s', async (command, label) => {
    const result = await verdict(command);
    if (label === null) expect(result).toBeNull();
    else expect(result?.deny).toContain(label);
  });

  // The -EncodedCommand flag and its short names: the text is not read, so the call is refused as unread.
  it.each([
    'powershell -EncodedCommand ZwBpAHQAIABjAGwAZQBhAG4AIAAtAGYAZAB4ADsA',
    'pwsh -ec ZwBpAHQAIABjAGwAZQBhAG4AIAAtAGYAZAB4ADsA',
    'pwsh -enc ZwBpAHQAIABzAHQAYQB0AHUAcwA=',
    'pwsh /enc ZwBpAHQAIABjAGwAZQBhAG4AIAAtAGYAZAB4ADsA',
    'powershell /e ZwBpAHQAIABjAGwAZQBhAG4AIAAtAGYAZAB4ADsA',
  ])('refuses the encoded text of %s', async (command) => {
    expect((await verdict(command))?.deny).toContain(UNREAD);
  });

  // A variable or a group in the text is read as the Bash guard reads bash -c "$X": it passes.
  it.each([
    ['Start-Process $url'],
    ['Start-Process "$env:ProgramFiles\\Notepad++\\notepad++.exe"'],
    ["Start-Process msiexec.exe -ArgumentList '/i','app.msi','/qn' -Wait"],
    ['Start-Process npm -ArgumentList "run","build"'],
    ["Start-Process git -ArgumentList 'status','--short'"],
    ['Start-Process -WorkingDirectory $d git status'],
    ['pwsh -File $PSScriptRoot\\build.ps1'],
    ['cmd /c "echo $env:PATH"'],
    ['cmd /c dir *.log'],
    ['wsl ls /mnt/c/*'],
    ['Get-Content a.sh | wsl bash'],
    ["'y' | cmd /c del.bat"],
    ['$out | sudo tee a.txt'],
    ['start (Get-Location)'],
    ['cmd /c echo git reset --hard'],
    ['pwsh -File .\\log.ps1 -Message "git reset --hard"'],
    ['Start-Process notepad -ArgumentList notes about git push'],
    ['Start-Job { Get-Date }'],
    ['Invoke-Command -ScriptBlock { git status }'],
    ['icm { hostname }'],
    ['powershell -Command { Get-Process }'],
    ['start .'],
    ['cmd /c "git status"'],
    ['iex $x'],
    ['pwsh -c $x'],
  ])('passes %s', async (command) => {
    expect(await verdict(command)).toBeNull();
  });

  // A group that is the text of the call is not read (a named residual).
  it('passes a group that is the text of the call', async () => {
    expect(await verdict('Invoke-Expression ("git push")')).toBeNull();
  });
});

describe('git guardrails: the directory of a PowerShell evaluator text', () => {
  it.each([
    ["Start-Process -WorkingDirectory /x git 'reset --hard'", '/x'],
    ["Start-Process -Working /x git 'reset --hard'", '/x'],
    ['pwsh -WorkingDirectory /x -c "git push"', '/x'],
    ['cmd /c git push', '/cwd'],
  ])('%s runs its text in %s', (command, dir) => {
    expect(evaluatedTexts(command, '/cwd')[0].dir).toBe(dir);
  });

  it('a -WorkingDirectory that is not literal leaves the directory unknown', () => {
    expect(evaluatedTexts("Start-Process -WorkingDirectory $d git 'reset --hard'", '/cwd')[0].dir).toBeNull();
  });
});

describe('git guardrails: PowerShell block comments do not nest', () => {
  beforeEach(() => {
    process.env.OMC_GIT_GUARDRAILS = '1';
    process.env.OMC_PRESERVE_DIRTY = 'off';
  });

  it('ends a block comment at the first #>, so the text after it runs', async () => {
    expect((await verdict('<# a <# b #> git reset --hard #>'))?.deny).toContain('git reset --hard');
  });

  it('keeps the text inside a block comment inert', async () => {
    expect(await verdict('<# git reset --hard #> git status')).toBeNull();
  });
});

describe('git guardrails: PowerShell location cmdlets track the directory', () => {
  it.each([
    ['Set-Location -Path /x; git push', 'cd /x; git push'],
    ['Set-Location -LiteralPath /x; git push', 'cd /x; git push'],
    ['sl /x; git push', 'cd /x; git push'],
    ['chdir /x; git push', 'cd /x; git push'],
    ['Push-Location -Path /x; git push', 'pushd /x; git push'],
    ['Push-Location /x; Pop-Location', 'pushd /x; popd'],
  ])('normalizes %s to the Bash location change', (command, expected) => {
    expect(normalizePowerShell(command)).toBe(expected);
  });

  it.each([
    ['Set-Location -Path /x; git push', '/x'],
    ['Set-Location -LiteralPath /x; git push', '/x'],
    ['Push-Location -Path /x; git push', '/x'],
    ['Set-Location /x; git push', '/x'],
  ])('the delivery check runs %s in the new directory', (command, dir) => {
    expect(powershellDelivery(command, '/cwd').checks[0].dir).toBe(dir);
  });
});

describe('git guardrails: a PowerShell reading that runs past its time limit ends with the error', () => {
  // The nth call of checkTime throws; no clock is read, so the test does not depend on how long the reading takes. The numbers count the
  // calls of one reading from its start: the flatten of the text, the assembled-name scan (one call per git or gh word), then the tokenizer
  // and the reader.
  const throwsOnCall = (n) => {
    let calls = 0;
    return () => {
      calls += 1;
      if (calls === n) throw new RangeError('reading it takes too long');
    };
  };

  it('passes the error of a plain command through', () => {
    // Call 1 is the assembled-name scan; call 2 is the first call of the tokenizer.
    expect(() => powershellDelivery('git push origin main', '/cwd', throwsOnCall(2))).toThrow(RangeError);
  });

  it('passes the error of a command inside a $( ... ) through', () => {
    // Calls 1-3 are the assembled-name scan, the tokenizer of the outer text and its double-quoted segment; call 4 is the first call of the
    // nested reading of the $( ... ) text.
    expect(() => powershellDelivery('"$(git push origin main)"', '/cwd', throwsOnCall(4))).toThrow(RangeError);
  });

  it('checks the deadline while reading one very large segment', () => {
    // Calls 1-12 are the flatten (one per 4096 characters of the 50 016 or 50 018 characters), call 13 the assembled-name scan, calls 14-26 the
    // tokenizer's start (one per 4096 characters). Call 27 is the tokenizer's loop at its 4096th character in the first text, and the scan
    // of its quoted string at the 4096th character in the second.
    expect(() => powershellDelivery(`git push origin ${'a'.repeat(50_000)}`, '/cwd', throwsOnCall(27))).toThrow(RangeError);
    expect(() => powershellDelivery(`git push origin '${'a'.repeat(50_000)}'`, '/cwd', throwsOnCall(27))).toThrow(RangeError);
  });

  it('checks the deadline while the sieve scans many git words', () => {
    const throwOnFirstCall = () => {
      throw new RangeError('reading it takes too long');
    };
    const command = 'git status; '.repeat(50);
    expect(() => powershellDelivery(command, '/cwd', throwOnFirstCall)).toThrow(RangeError);
  });
});

describe('git guardrails: an empty quoted argument is read as the legacy binding reads it', () => {
  beforeEach(() => {
    process.env.OMC_GIT_GUARDRAILS = '1';
    process.env.OMC_PRESERVE_DIRTY = 'off';
  });

  it('refuses a reset whose empty quoted argument only the legacy binding drops', async () => {
    expect((await verdict('git reset "" --hard'))?.deny).toContain('git reset --hard');
    expect((await verdict("git reset '' --hard"))?.deny).toContain('git reset --hard');
  });
});
