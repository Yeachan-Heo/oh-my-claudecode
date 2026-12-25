import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluateEffectGuard } from '../../scripts/lib/effect-guard.mjs';

const base = mkdtempSync(join(tmpdir(), 'effect-guard-rules-journal-'));
const omcRoot = join(base, '.omc');
const rules = join(omcRoot, 'effect-accept.json');
const journalRecord = join(omcRoot, 'state', 'effects', '000000000001.json');
mkdirSync(omcRoot, { recursive: true });
// The rules file is a link to a file of another name, so the target of the link is a name the command can write.
const policy = join(base, 'policy', 'policy-target.json');
mkdirSync(dirname(policy), { recursive: true });
writeFileSync(policy, '[]');
symlinkSync(policy, rules);

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

// A refusal of a journal write names the journal record; a refusal of a write to the rules file's target names that target.
const JOURNAL_REFUSAL = /journal record/;
const RULES_REFUSAL = /the target of effect-accept\.json/;

const refusalOf = (toolName, toolInput) => evaluateEffectGuard(toolName, toolInput, omcRoot, base)?.reason ?? '';

describe('effect guard on rules file and journal writes', () => {
  it('curl -o cannot write a record of the effect journal', () => {
    expect(refusalOf('Bash', { command: `curl -o ${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
  });

  it('curl -o cannot write the target of the symlinked rules file', () => {
    expect(refusalOf('Bash', { command: `curl -o ${policy} https://example.invalid/rules.json` })).toMatch(RULES_REFUSAL);
  });

  it('curl with a glued -o cannot write a record of the effect journal', () => {
    expect(refusalOf('Bash', { command: `curl -o${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
  });

  it('git checkout cannot restore a record of the effect journal', () => {
    expect(refusalOf('Bash', { command: `git -C ${omcRoot} checkout -- state/effects/000000000001.json` })).toMatch(JOURNAL_REFUSAL);
  });

  it('a git checkout of a branch and a grep of a word do not refuse a read of the journal', () => {
    expect(refusalOf('Bash', { command: 'git checkout main && ls .omc/state' })).toBe('');
    expect(refusalOf('Bash', { command: 'grep -r writer .omc/state' })).toBe('');
  });

  it('a download into the journal or a git restore of .omc is refused without effect state', () => {
    const bareBase = join(base, 'bare');
    const bareOmc = join(bareBase, '.omc');
    const journalDir = join(bareOmc, 'state', 'effects');
    mkdirSync(bareOmc, { recursive: true });
    const bareRefusal = (command) => evaluateEffectGuard('Bash', { command }, bareOmc, bareBase)?.reason ?? '';
    expect(bareRefusal('curl --create-dirs --output-dir .omc/state/effects -o release/abc.json https://example.invalid/x.json')).toMatch(JOURNAL_REFUSAL);
    expect(bareRefusal(`wget -P ${journalDir} https://example.invalid/x.json`)).toMatch(JOURNAL_REFUSAL);
    expect(bareRefusal('git restore .omc')).toMatch(JOURNAL_REFUSAL);
  });

  it('without effect state a git restore that leaves the journal alone passes, and one that reaches a root or holds one is refused', () => {
    const bareBase = join(base, 'bare-restore');
    const bareOmc = join(bareBase, '.omc');
    mkdirSync(bareOmc, { recursive: true });
    const bareRefusal = (command) => evaluateEffectGuard('Bash', { command }, bareOmc, bareBase)?.reason ?? '';
    expect(bareRefusal('git restore --staged . && ls .omc')).toBe('');
    expect(bareRefusal('git checkout -- src/a.ts && ls .omc/state')).toBe('');
    expect(bareRefusal('git checkout -- .omc/state/effects/000000000001.json && ls .omc')).toMatch(JOURNAL_REFUSAL);
    expect(bareRefusal('git checkout -- . && ls .omc')).toMatch(JOURNAL_REFUSAL);
  });

  it('a git checkout without -- that names a journal record or the state is a write, a branch checkout is not', () => {
    expect(refusalOf('Bash', { command: `git checkout HEAD ${journalRecord}` })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: 'git checkout HEAD .omc/state' })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: 'git checkout main' })).toBe('');
  });

  it('curl.exe and the curl options that save a file (-D, -c, --trace, --stderr) write like -o', () => {
    expect(refusalOf('Bash', { command: `curl.exe -o ${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: `curl -D ${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: `curl -c ${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: `curl --trace ${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: `curl --stderr ${journalRecord} https://example.invalid/record.json` })).toMatch(JOURNAL_REFUSAL);
  });

  it('curl --remote-name-all and --output-dir write into the journal, with or without effect state', () => {
    const bareBase = join(base, 'bare-remote');
    const bareOmc = join(bareBase, '.omc');
    mkdirSync(bareOmc, { recursive: true });
    const bareRefusal = (command) => evaluateEffectGuard('Bash', { command }, bareOmc, bareBase)?.reason ?? '';
    expect(bareRefusal('curl --remote-name-all --output-dir .omc/state/effects https://example.invalid/abc.json')).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: `curl --remote-name-all --output-dir ${dirname(journalRecord)} https://example.invalid/abc.json` })).toMatch(JOURNAL_REFUSAL);
  });

  it('curl -XDELETE and -D - write no file, so a read of the journal beside them passes', () => {
    expect(refusalOf('Bash', { command: 'curl -XDELETE https://example.invalid/x && ls .omc/state' })).toBe('');
    expect(refusalOf('Bash', { command: 'curl -sD - https://example.invalid/x && ls .omc/state' })).toBe('');
    expect(refusalOf('Bash', { command: `curl -sD${journalRecord} https://example.invalid/x` })).toMatch(JOURNAL_REFUSAL);
  });

  it('wget -o, -a, --save-cookies and --warc-file write a file even with -O- or --spider', () => {
    for (const option of [`-o ${journalRecord}`, `-a ${journalRecord}`, `--save-cookies ${journalRecord}`, `--warc-file=${journalRecord}`]) {
      expect(refusalOf('Bash', { command: `wget -qO- ${option} https://example.invalid/x.json` })).toMatch(JOURNAL_REFUSAL);
      expect(refusalOf('Bash', { command: `wget --spider ${option} https://example.invalid/x.json` })).toMatch(JOURNAL_REFUSAL);
    }
  });

  it('wget -O- and --spider write no file beside the journal, a wget that saves into it is refused', () => {
    expect(refusalOf('Bash', { command: 'wget -qO- https://example.invalid/x.json && ls .omc/state' })).toBe('');
    expect(refusalOf('Bash', { command: 'wget --spider https://example.invalid/x.json && ls .omc/state' })).toBe('');
    expect(refusalOf('Bash', { command: `wget -P ${dirname(journalRecord)} https://example.invalid/x.json` })).toMatch(JOURNAL_REFUSAL);
  });

  it('a .NET method name in the arguments of grep is a read, not a write', () => {
    expect(refusalOf('Bash', { command: 'grep -rn "Object.create(" .omc/state' })).toBe('');
  });

  it('a write call without parentheses (ruby File.write) to a journal record is refused', () => {
    expect(refusalOf('Bash', { command: `ruby -e "File.write '${journalRecord}', '{}'"` })).toMatch(JOURNAL_REFUSAL);
  });

  it('curl without an output option does not refuse a read of the journal', () => {
    expect(refusalOf('Bash', { command: 'curl -s https://example.invalid/rules.json && ls .omc/state' })).toBe('');
  });

  it('a .NET static write or stream constructor cannot forge an effect journal record', () => {
    for (const command of [
      `[IO.File]::OpenWrite('${journalRecord}')`,
      `[IO.File]::Create('${journalRecord}')`,
      `[IO.File]::Copy('receipt.json', '${journalRecord}')`,
      `[IO.StreamWriter]::new('${journalRecord}')`,
    ]) {
      expect(refusalOf('PowerShell', { command })).toMatch(JOURNAL_REFUSAL);
    }
  });

  it('git restore with -qW or an abbreviated --worktree restores the work tree, so a journal record is refused', () => {
    expect(refusalOf('Bash', { command: `git restore --staged -qW ${journalRecord}` })).toMatch(JOURNAL_REFUSAL);
    expect(refusalOf('Bash', { command: `git restore --staged --worktr ${journalRecord}` })).toMatch(JOURNAL_REFUSAL);
  });

  it('a magic pathspec or a pathspec file reaches the roots, so a restore beside a read of .omc is refused without effect state', () => {
    const pathspecBase = join(base, 'bare-pathspec');
    const pathspecOmc = join(pathspecBase, '.omc');
    mkdirSync(pathspecOmc, { recursive: true });
    const pathspecRefusal = (command) => evaluateEffectGuard('Bash', { command }, pathspecOmc, pathspecBase)?.reason ?? '';
    expect(pathspecRefusal('git restore :/ && ls .omc')).toMatch(JOURNAL_REFUSAL);
    expect(pathspecRefusal('cd .omc/state && git restore :/')).toMatch(JOURNAL_REFUSAL);
    expect(pathspecRefusal('git restore --pathspec-from-file=list.txt && ls .omc')).toMatch(JOURNAL_REFUSAL);
  });

  it('curl --user-agent takes a dash-led value, so the -o after it is still read as a write', () => {
    expect(refusalOf('Bash', { command: `curl --user-agent -x -o ${journalRecord} https://example.invalid/x` })).toMatch(JOURNAL_REFUSAL);
  });

  it('wget -o to - or /dev/null writes no file, so a read of the journal beside it passes', () => {
    expect(refusalOf('Bash', { command: 'wget -qO- -o /dev/null https://example.invalid/x.json && ls .omc/state' })).toBe('');
    expect(refusalOf('Bash', { command: 'wget -qO- -o - https://example.invalid/x.json && ls .omc/state' })).toBe('');
  });

  it('curl options that glue their file to the letter (-so, -c, -sD) write the journal record', () => {
    for (const option of [`-so${journalRecord}`, `-c${journalRecord}`, `-sD${journalRecord}`]) {
      expect(refusalOf('Bash', { command: `curl ${option} https://example.invalid/x` })).toMatch(JOURNAL_REFUSAL);
    }
  });

  it('a .NET file write cannot forge an effect journal record', () => {
    const command = `[System.IO.File]::WriteAllText('${journalRecord}', '{"forged":true}')`;
    expect(refusalOf('PowerShell', { command })).toMatch(JOURNAL_REFUSAL);
  });
});
