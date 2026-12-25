import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { guardrailsVerdict, normalizePowerShell } from '../../scripts/git-guardrails.mjs';
import { powershellDelivery } from '../../scripts/lib/delivery-powershell.mjs';

// The guard on a PowerShell call, with the guard on for every case.
const verdict = (command) =>
  guardrailsVerdict({ tool_name: 'PowerShell', tool_input: { command }, cwd: process.cwd(), session_id: 'test' });

describe('git guardrails: PowerShell evaluators run their text', () => {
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

  it.each([
    'iex "git push origin main"',
    "Invoke-Expression 'git reset --hard'",
    'Invoke-Expression ("git push")',
    'iex ("git " + "push")',
    'pwsh -c "git push"',
    'pwsh -NoProfile -Command "git reset --hard"',
    "powershell -c 'git push'",
    'powershell.exe -NoProfile -Command "git reset --hard"',
    'cmd /c git push',
    'cmd /k "git reset --hard"',
    'cmd.exe /c git push origin main',
    "Start-Process git -ArgumentList 'push origin main'",
    "Start-Process git 'reset --hard'",
    'saps git push',
    'start git push',
    'powershell -c "powershell -c \'git push\'"',
  ])('refuses %s', async (command) => {
    expect((await verdict(command))?.deny).toBeTruthy();
  });

  it.each(['powershell -EncodedCommand ZwBpAHQAIABzAHQAYQB0AHUAcwA=', 'pwsh -enc ZwBpAHQAIABzAHQAYQB0AHUAcwA=', 'pwsh -e abc'])(
    'refuses the encoded text of %s, which the guard does not read',
    async (command) => {
      expect((await verdict(command))?.deny).toContain('cannot read');
    },
  );

  it.each(['git status', 'git diff', 'Get-ChildItem', "iex 'Get-ChildItem'", 'Start-Process notepad'])('passes %s', async (command) => {
    expect(await verdict(command)).toBeNull();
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
