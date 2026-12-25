/* global process */
// guardResponse on PowerShell calls: write cmdlets, their short aliases and redirections that name a protected path are refused;
// reads and ordinary writes pass. The guard runs with an empty environment, so the worker scope applies.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const guard = require(fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url)));

const powershell = (command) => guard.guardResponse({ tool_name: 'PowerShell', tool_input: { command } }, {});
const isDenied = (command) => powershell(command)?.hookSpecificOutput?.permissionDecision === 'deny';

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
