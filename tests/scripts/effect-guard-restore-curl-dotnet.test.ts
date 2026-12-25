import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateEffectGuard } from '../../scripts/lib/effect-guard.mjs';

const RELEASE_RULE = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };
const RECORD = '.omc/state/effects/000000000001.json';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'effect-guard-restore-curl-dotnet-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A project whose .omc holds effect state (a rules file), so the journal is guarded. */
function setup(): { root: string; omc: string } {
  const root = join(dir, 'repo');
  const omc = join(root, '.omc');
  mkdirSync(omc, { recursive: true });
  writeFileSync(join(omc, 'effect-accept.json'), JSON.stringify([RELEASE_RULE]));
  return { root, omc };
}

describe('effect guard, git restore and checkout that may reach the journal', () => {
  it.each([
    ['git restore .'],
    ['git checkout .'],
    ['git checkout HEAD .'],
    ['git restore :/'],
    ['git restore --worktree .'],
    ['git restore --staged -W .'],
    ['git restore --staged --worktr .'],
    ['git restore -S -qW .'],
    ['git restore --pathspec-from-file=list.txt'],
    [`git checkout HEAD :(top)${RECORD}`],
    [`cd .omc && git checkout HEAD state/effects/000000000001.json`],
    [`git -C .omc checkout HEAD state/effects/000000000001.json`],
    [`git checkout HEAD ${RECORD}`],
    ['git restore .omc'],
    ["git restore '*'"],
    ["git restore -- '*.json'"],
    ["git restore '.o*'"],
    ["git restore '**/x'"],
    ["git checkout '*'"],
    ["git checkout '*.json'"],
    ["git checkout -- '*'"],
    ["git checkout HEAD '*.json'"],
    ["git checkout -- '*.JSON'"],
    ["git checkout -- '*.json*'"],
    ["git checkout -- '*.j*'"],
    ["git checkout -- '*.lock'"],
    ["git checkout -- '.omc/*'"],
    ['git checkout -- ${X}*'],
    ['git checkout -- "${X:-*}"'],
    ['git restore "${X-*.json}"'],
    ['git checkout -- "${A:-${B:-*}}"'],
  ])('refuses %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root)?.reason, command).toContain('effect journal record');
  });

  it.each([
    ['git checkout main'],
    ['git checkout -b x'],
    ['git checkout -- src/a.ts'],
    ['git checkout HEAD src/a.ts'],
    ['git restore src/a.ts'],
    ['git restore --staged .'],
    ['git restore --staged src/a.ts'],
    ["git restore 'src/*.ts'"],
    ["git checkout 'src/*.ts'"],
    ['git switch main'],
    ["git checkout -- '*.ts'"],
    ["git restore '*.md'"],
    ["cd src && git checkout -- '*.ts'"],
    ["git -C src restore '*.ts'"],
    ['git checkout "${B[1]}"'],
  ])('allows %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root), command).toBeUndefined();
  });
});

describe('effect guard, curl options that save a file', () => {
  it.each([
    [`curl --libcurl ${RECORD} https://example.com`],
    [`curl --etag-save ${RECORD} https://example.com`],
    [`curl --hsts ${RECORD} https://example.com`],
    [`curl --alt-svc ${RECORD} https://example.com`],
    ['curl --output-dir .omc/state/effects -O https://example.com/000000000001.json'],
    [`curl -o ${RECORD} https://example.com`],
  ])('refuses %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root)?.reason, command).toContain('effect journal record');
  });
});

describe('effect guard, .NET file methods in PowerShell', () => {
  it.each([
    [`[System.IO.File]::Delete('${RECORD}')`],
    [`[System.IO.File]::Replace('${RECORD}','a','b')`],
    [`[IO.File]::Replace('${RECORD}','a','b')`],
    [`[System.IO.File]::OpenWrite('${RECORD}')`],
    [`[IO.File]::Open('${RECORD}', 'Create')`],
    [`(Get-Item '${RECORD}').Delete()`],
    [`[System.IO.File]::Move('${RECORD}','x')`],
    [`[System.IO.File]::SetAttributes('${RECORD}', 'Normal')`],
  ])('refuses %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('PowerShell', { command }, omc, root)?.reason, command).toContain('effect journal record');
  });

  it.each([
    [`[IO.File]::OpenRead('${RECORD}')`],
    [`[IO.File]::OpenText('${RECORD}').ReadToEnd()`],
    [`(Get-Content '${RECORD}' -Raw).Replace('a','b')`],
    [`[regex]::Replace('${RECORD}','a','b')`],
  ])('allows %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('PowerShell', { command }, omc, root), command).toBeUndefined();
  });
});

describe('effect guard, New-Object in PowerShell', () => {
  it.each([
    [`New-Object -ArgumentList '${RECORD}' -TypeName 'System.IO.StreamWriter'`],
    [`New-Object -ErrorAction Stop -TypeName 'System.IO.StreamWriter' -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName:'System.IO.StreamWriter' -ArgumentList '${RECORD}'`],
    [`New-Object -Type System.IO.StreamWriter -Arg '${RECORD}'`],
    [`New-Object -Ty 'IO.BinaryWriter' -Arg '${RECORD}'`],
    [`New-Object -TypeName "System.IO.StreamWriter" -ArgumentList '${RECORD}'`],
    [`New-Object -Verbose -WarningAction SilentlyContinue System.IO.StreamWriter '${RECORD}'`],
    [`New-Object -ProgressAction SilentlyContinue -TypeName IO.FileStream -ArgumentList '${RECORD}', 'Create'`],
    [`New-Object -WarningVariable w -TypeName System.IO.FileInfo -ArgumentList '${RECORD}'`],
    [`$o = New-Object IO.StreamWriter '${RECORD}'`],
    [`New-Object -TypeName ([IO.StreamWriter]) -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName $t -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName:$t -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName ('System.IO.' + 'StreamWriter') -ArgumentList '${RECORD}'`],
  ])('refuses %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('PowerShell', { command }, omc, root)?.reason, command).toContain('effect journal record');
  });

  it.each([
    [`New-Object -TypeName System.Text.StringBuilder -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName System.Collections.Hashtable -Property @{ path = '${RECORD}' }`],
    [`New-Object -TypeName IO.StreamReader -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName $t -ArgumentList 'notes.txt'`],
    [`New-Object -TypeName IO.StreamWriter -ArgumentList 'notes.txt'`],
  ])('allows %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('PowerShell', { command }, omc, root), command).toBeUndefined();
  });
});

describe('effect guard, a wrapper named by a path in front of a writer', () => {
  it.each([
    [`/usr/bin/env pwsh -c "[IO.File]::WriteAllText('${RECORD}','x')"`],
    [`/usr/bin/sudo pwsh -c "[IO.File]::WriteAllText('${RECORD}','x')"`],
    [`/usr/bin/sudo ln -s /tmp/f ${RECORD}`],
    [`/usr/bin/env install /tmp/f ${RECORD}`],
  ])('refuses %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root)?.reason, command).toContain('effect journal record');
  });

  it.each([
    [`/usr/bin/env pwsh -c "Get-Content '${RECORD}' -Raw"`],
    [`/usr/bin/sudo cat ${RECORD}`],
  ])('allows %s', (command) => {
    const { root, omc } = setup();
    expect(evaluateEffectGuard('Bash', { command }, omc, root), command).toBeUndefined();
  });
});
