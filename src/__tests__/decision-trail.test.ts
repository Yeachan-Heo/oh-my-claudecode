import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendDecisionTrail,
  DECISION_TRAIL_HEADER,
  defaultDecisionTrailPath,
  readDecisionTrail,
  type DecisionTrailEntry,
} from '../features/decision-trail/index.js';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const sourceUrl = new URL('../features/decision-trail/index.ts', import.meta.url).href;
const tempDirs: string[] = [];

function tempDir(base = tmpdir()): string {
  const directory = mkdtempSync(join(base, 'omc-decision-trail-'));
  tempDirs.push(directory);
  return directory;
}

function entry(overrides: Partial<DecisionTrailEntry> = {}): DecisionTrailEntry {
  return {
    ts: '2026-12-13T01:02:03Z',
    taskSlug: 'locked-trail',
    runId: 'session-1',
    event: 'decision',
    decision: 'Reuse the native lock because it coordinates processes. Result: selected.',
    rejected: 'A new lock implementation lost because the native helper already covers this file.',
    evidence: 'src/lib/file-lock.ts',
    ...overrides,
  } as DecisionTrailEntry;
}

function runSource(code: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', code, ...args], {
      cwd: repositoryRoot,
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) accept(stdout);
      else reject(new Error(`source invocation exited ${code ?? signal}: ${stderr}`));
    });
  });
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('native decision trail', () => {
  it('writes exactly five columns and round-trips run identity, reasons, alternatives, result, and evidence', async () => {
    const path = join(tempDir(), 'nested', 'trail.tsv');
    const written = await appendDecisionTrail(path, entry());
    const text = readFileSync(path, 'utf8');
    expect(text.split('\n')[0]).toBe('ts\ttask\tdecision\trejected\tevidence');
    expect(text.trimEnd().split('\n').every(line => line.split('\t').length === 5)).toBe(true);
    expect(written).toMatchObject({
      line: 2,
      identity: { taskSlug: 'locked-trail', runId: 'session-1', event: 'decision' },
      decision: entry().decision,
      rejected: entry().rejected,
      evidence: entry().evidence,
    });
    expect(JSON.parse(written.task)).toEqual(written.identity);
    expect(await readDecisionTrail(path)).toEqual([written]);
    expect(existsSync(`${path}.lock`)).toBe(false);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('serializes concurrent first appends with one header and no lost rows', async () => {
    const path = join(tempDir(), 'trail.tsv');
    const writes = await Promise.all(Array.from({ length: 24 }, (_, i) => appendDecisionTrail(path, entry({
      runId: `run-${i}`,
      decision: `Decision ${i}`,
    }))));
    const rows = await readDecisionTrail(path);
    expect(rows).toHaveLength(24);
    expect(new Set(rows.map(row => row.decision))).toEqual(new Set(Array.from({ length: 24 }, (_, i) => `Decision ${i}`)));
    expect(new Set(writes.map(row => row.line)).size).toBe(24);
    expect(readFileSync(path, 'utf8').split('\n').filter(line => line === DECISION_TRAIL_HEADER)).toHaveLength(1);
  });

  it('serializes separate node --import tsx processes against the actual source writer', async () => {
    const path = join(tempDir(), 'trail.tsv');
    const code = `
      const { appendDecisionTrail } = await import(process.argv[1]);
      const [path, worker] = process.argv.slice(2);
      for (let i = 0; i < 8; i++) {
        await appendDecisionTrail(path, {
          taskSlug: 'locked-trail', runId: 'process-' + worker,
          event: i === 0 ? 'run-start' : 'decision',
          decision: worker + '-' + i, rejected: 'None considered', evidence: 'process ' + worker
        });
      }
    `;
    await Promise.all(Array.from({ length: 4 }, (_, i) => runSource(code, [sourceUrl, path, String(i)])));
    const rows = await readDecisionTrail(path);
    expect(rows).toHaveLength(32);
    expect(new Set(rows.map(row => row.decision))).toEqual(new Set(
      Array.from({ length: 4 }, (_, worker) => Array.from({ length: 8 }, (_, i) => `${worker}-${i}`)).flat(),
    ));
    expect(new Set(rows.map(row => row.identity?.runId))).toEqual(new Set(['process-0', 'process-1', 'process-2', 'process-3']));
    expect(rows.filter(row => row.identity?.event === 'run-start')).toHaveLength(4);
    expect(readFileSync(path, 'utf8').split('\n').filter(line => line === DECISION_TRAIL_HEADER)).toHaveLength(1);
  });

  it('returns no rows for missing and zero-byte files, then initializes one header', async () => {
    const path = join(tempDir(), 'trail.tsv');
    expect(await readDecisionTrail(path)).toEqual([]);
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, '');
    expect(await readDecisionTrail(path)).toEqual([]);
    await appendDecisionTrail(path, entry({ ts: undefined }));
    const rows = await readDecisionTrail(path);
    expect(rows).toHaveLength(1);
    expect(rows[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(readFileSync(path, 'utf8').split('\n').filter(line => line === DECISION_TRAIL_HEADER)).toHaveLength(1);
  });

  it('appends after header-only and inherited CRLF five-column history without rewriting it', async () => {
    const directory = tempDir();
    const headerOnly = join(directory, 'header-only.tsv');
    writeFileSync(headerOnly, `${DECISION_TRAIL_HEADER}\n`);
    expect(await readDecisionTrail(headerOnly)).toEqual([]);
    expect((await appendDecisionTrail(headerOnly, entry())).line).toBe(2);

    const path = join(directory, 'legacy.tsv');
    const inherited = `${DECISION_TRAIL_HEADER}\r\n2026-12-12T00:00:00Z\tlegacy-task\tOld choice because it worked. Result: open.\tOther choice was unproven\tartifact.txt\r\n`;
    writeFileSync(path, inherited);
    await appendDecisionTrail(path, entry({ event: 'run-start' }));
    expect(readFileSync(path, 'utf8').startsWith(inherited)).toBe(true);
    expect(await readDecisionTrail(path)).toMatchObject([
      { line: 2, task: 'legacy-task', evidence: 'artifact.txt' },
      { line: 3, identity: { runId: 'session-1', event: 'run-start' } },
    ]);
    expect((await readDecisionTrail(path))[0].identity).toBeUndefined();
  });

  it.each([
    ['conflicting six-column header', 'ts\tphase\tdecision\twhy\tevidence\tresult\n'],
    ['corrupt header', 'task\tts\tdecision\trejected\tevidence\n'],
    ['unterminated header', DECISION_TRAIL_HEADER],
    ['unterminated crash tail', `${DECISION_TRAIL_HEADER}\n2026-12-12T00:00:00Z\told\tchoice\tother\tevidence`],
    ['truncated crash tail', `${DECISION_TRAIL_HEADER}\npartial\trow`],
    ['duplicate header', `${DECISION_TRAIL_HEADER}\n${DECISION_TRAIL_HEADER}\n`],
    ['empty required cell', `${DECISION_TRAIL_HEADER}\nts\told\tchoice\t \tevidence\n`],
    ['surplus column', `${DECISION_TRAIL_HEADER}\nts\told\tchoice\trejected\tevidence\textra\n`],
    ['invalid JSON identity', `${DECISION_TRAIL_HEADER}\nts\t{broken\tchoice\trejected\tevidence\n`],
    ['invalid identity shape', `${DECISION_TRAIL_HEADER}\nts\t{}\tchoice\trejected\tevidence\n`],
    ['empty trailing row', `${DECISION_TRAIL_HEADER}\n\n`],
  ])('rejects %s on read and append without changing bytes', async (_name, inherited) => {
    const path = join(tempDir(), 'trail.tsv');
    writeFileSync(path, inherited);
    const before = readFileSync(path);
    await expect(readDecisionTrail(path)).rejects.toThrow();
    await expect(appendDecisionTrail(path, entry())).rejects.toThrow();
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it.each(['../escape', '..', '/absolute', 'a/b', 'a\\b', 'A-task', '-task', 'task-', 'a--b', 'a b', 'a\tbad', 'a\nrow', 'a\rrow', 'a\0bad', 'a'.repeat(129), ''])('rejects unsafe task slug %j before writing', async taskSlug => {
    const path = join(tempDir(), 'trail.tsv');
    expect(() => defaultDecisionTrailPath(taskSlug)).toThrow(TypeError);
    await expect(appendDecisionTrail(path, entry({ taskSlug }))).rejects.toThrow(TypeError);
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    { runId: 'run\nforged-row' },
    { runId: '' },
    { runId: 'run\0bad' },
    { event: 'grant-autonomy' },
    { event: 'decision', supersedes: 2 },
    { event: 'correction', supersedes: 1 },
    { event: 'correction', supersedes: 2.5 },
    { ts: '=NOW()' },
    { ts: 'invalid' },
    { decision: ' \n\t' },
    { rejected: '' },
    { evidence: '' },
  ])('rejects invalid caller input %j before writing', async invalid => {
    const path = join(tempDir(), 'trail.tsv');
    await expect(appendDecisionTrail(path, { ...entry(), ...invalid } as DecisionTrailEntry)).rejects.toThrow(TypeError);
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    '2026-02-30T10:00:00Z',
    '2026-02-29T10:00:00Z',
    '2026-04-31T10:00:00.123Z',
    '1900-02-29T10:00:00Z',
    '2026-12-13T24:00:00Z',
  ])('rejects normalized UTC timestamp %s before creating state or changing existing bytes', async ts => {
    const directory = tempDir();
    const missing = join(directory, 'missing', 'trail.tsv');
    await expect(appendDecisionTrail(missing, entry({ ts }))).rejects.toThrow(TypeError);
    expect(existsSync(dirname(missing))).toBe(false);
    const existing = join(directory, 'existing.tsv');
    await appendDecisionTrail(existing, entry());
    const before = readFileSync(existing);
    await expect(appendDecisionTrail(existing, entry({ ts }))).rejects.toThrow(TypeError);
    expect(readFileSync(existing)).toEqual(before);
    expect(existsSync(`${existing}.lock`)).toBe(false);
  });

  it.each([
    '2028-02-29T10:00:00Z',
    '2000-02-29T10:00:00.123Z',
    '2026-04-30T23:59:59.999Z',
    '2026-12-13T01:02:03.000Z',
  ])('round-trips a valid UTC timestamp %s unchanged', async ts => {
    const path = join(tempDir(), 'trail.tsv');
    expect((await appendDecisionTrail(path, entry({ ts }))).ts).toBe(ts);
    expect((await readDecisionTrail(path))[0].ts).toBe(ts);
  });

  it.each(['=', '+', '-', '@'])('neutralizes %s formula prefixes and flattens multiline cells without injecting rows', async prefix => {
    const path = join(tempDir(), 'trail.tsv');
    await appendDecisionTrail(path, entry({
      decision: `${prefix}SUM(A1)\tsecond\r\nline`,
      rejected: `${prefix}alternative\nwhy it lost`,
      evidence: `${prefix}cmd\r\nts\ttask\tdecision\trejected\tevidence`,
    }));
    const [row] = await readDecisionTrail(path);
    expect(row.decision).toBe(`'${prefix}SUM(A1) second line`);
    expect(row.rejected).toBe(`'${prefix}alternative why it lost`);
    expect(row.evidence).toBe(`'${prefix}cmd ts task decision rejected evidence`);
    expect(readFileSync(path, 'utf8').split('\n')).toHaveLength(3);
    expect(readFileSync(path, 'utf8').split('\n')[1].split('\t')).toHaveLength(5);
  });

  it('appends run boundaries and superseding corrections across interleaved runs without rewriting history', async () => {
    const path = join(tempDir(), 'trail.tsv');
    const start = await appendDecisionTrail(path, entry({ event: 'run-start' }));
    const original = await appendDecisionTrail(path, entry({ decision: 'Claimed result: green. Reason: initial observation.' }));
    const history = readFileSync(path, 'utf8');
    await appendDecisionTrail(path, entry({ runId: 'replacement-2', event: 'run-start', evidence: 'read inherited rows 2-3; replacement-2' }));
    const correction = await appendDecisionTrail(path, entry({
      runId: 'replacement-2', event: 'correction', supersedes: original.line,
      decision: 'The command failed. Result: blocked. Reason: the exit status was nonzero.',
      evidence: 'artifacts/actual-exit-status.txt',
    }));
    await appendDecisionTrail(path, entry({ runId: 'replacement-2', event: 'run-end', decision: 'Result: blocked pending the failing check.' }));
    expect(start.line).toBe(2);
    expect(correction.identity).toEqual({ taskSlug: 'locked-trail', runId: 'replacement-2', event: 'correction', supersedes: 3 });
    expect(readFileSync(path, 'utf8').startsWith(history)).toBe(true);
    const rows = await readDecisionTrail(path);
    expect(rows.map(row => row.identity?.event)).toEqual(['run-start', 'decision', 'run-start', 'correction', 'run-end']);
    expect(rows[1].decision).toBe(original.decision);
    expect(rows[3].evidence).toBe('artifacts/actual-exit-status.txt');
  });

  it('requires a correction to name an existing row of its task and can correct inherited rows', async () => {
    const path = join(tempDir(), 'trail.tsv');
    await expect(appendDecisionTrail(path, entry({ event: 'correction', supersedes: 2 }))).rejects.toThrow(TypeError);
    expect(existsSync(path)).toBe(false);
    const first = await appendDecisionTrail(path, entry());
    const history = readFileSync(path, 'utf8');
    await expect(appendDecisionTrail(path, entry({ event: 'correction', supersedes: 99 }))).rejects.toThrow(TypeError);
    await expect(appendDecisionTrail(path, entry({ taskSlug: 'other-task', event: 'correction', supersedes: first.line }))).rejects.toThrow(TypeError);
    expect(readFileSync(path, 'utf8')).toBe(history);

    const inheritedPath = join(dirname(path), 'inherited.tsv');
    writeFileSync(inheritedPath, `${DECISION_TRAIL_HEADER}\nts\tlegacy\told choice\tNone considered\told evidence\n`);
    await appendDecisionTrail(inheritedPath, entry({ event: 'correction', supersedes: 2 }));
    expect((await readDecisionTrail(inheritedPath))[1].identity).toMatchObject({ event: 'correction', supersedes: 2 });
  });

  it('does not silently skip an invalid correction in inherited tagged history', async () => {
    const path = join(tempDir(), 'trail.tsv');
    const tag = JSON.stringify({ taskSlug: 'locked-trail', runId: 'old', event: 'correction', supersedes: 8 });
    const history = `${DECISION_TRAIL_HEADER}\nts\t${tag}\told\tNone considered\tevidence\n`;
    writeFileSync(path, history);
    await expect(readDecisionTrail(path)).rejects.toThrow(TypeError);
    await expect(appendDecisionTrail(path, entry())).rejects.toThrow(TypeError);
    expect(readFileSync(path, 'utf8')).toBe(history);
  });

  it('redirects real writes under OMC_STATE_DIR and isolates sibling non-git projects', async () => {
    const directory = tempDir();
    const firstProject = join(directory, 'first');
    const secondProject = join(directory, 'second');
    mkdirSync(firstProject);
    mkdirSync(secondProject);
    const central = join(directory, 'central');
    const code = `
      const { defaultDecisionTrailPath, appendDecisionTrail } = await import(process.argv[1]);
      const [first, second] = process.argv.slice(2).map(root => defaultDecisionTrailPath('locked-trail', root));
      await appendDecisionTrail(first, { taskSlug: 'locked-trail', runId: 'session-1',
        event: 'run-start', decision: 'First choice', rejected: 'None considered', evidence: 'first project' });
      await appendDecisionTrail(second, { taskSlug: 'locked-trail', runId: 'sibling',
        event: 'run-start', decision: 'Sibling choice', rejected: 'None considered', evidence: 'second project' });
      console.log(JSON.stringify({ first, second, other: defaultDecisionTrailPath('other-task', process.argv[2]) }));
    `;
    // The operator's home can itself be a git repo. Exclude that ancestor from this non-git fixture.
    const { first, second, other } = JSON.parse(await runSource(code, [sourceUrl, firstProject, secondProject], {
      OMC_STATE_DIR: central, OMC_DISABLE_MULTIREPO: '1', GIT_CEILING_DIRECTORIES: directory,
    }));
    expect(first.startsWith(central + sep)).toBe(true);
    expect(second.startsWith(central + sep)).toBe(true);
    expect(first).not.toBe(second);
    expect(first.endsWith(join('state', 'decision-trail-locked-trail.tsv'))).toBe(true);
    expect(other).not.toBe(first);
    expect((await readDecisionTrail(first))[0].identity?.runId).toBe('session-1');
    expect((await readDecisionTrail(second))[0].decision).toBe('Sibling choice');
  });

  it('reopens a pre-scope legacy trail by default and prefers the scoped trail once it exists', async () => {
    const directory = tempDir();
    const project = join(directory, 'project');
    mkdirSync(project);
    expect(spawnSync('git', ['init', '-q', project], { encoding: 'utf8' }).status).toBe(0);
    const central = join(directory, 'central');
    const code = `
      const { mkdirSync, writeFileSync } = await import('node:fs');
      const { dirname } = await import('node:path');
      const { appendDecisionTrail, defaultDecisionTrailPath, legacyDecisionTrailPath, readDecisionTrail } = await import(process.argv[1]);
      const [root] = process.argv.slice(2);
      const legacy = legacyDecisionTrailPath('locked-trail', root);
      const scoped = defaultDecisionTrailPath('locked-trail', root);
      mkdirSync(dirname(legacy), { recursive: true });
      writeFileSync(legacy, '${DECISION_TRAIL_HEADER}\\n2026-12-12T00:00:00Z\\told\\tLegacy choice\\tNone considered\\told evidence\\n');
      const reopened = defaultDecisionTrailPath('locked-trail', root);
      await appendDecisionTrail(reopened, { taskSlug: 'locked-trail', runId: 'session-1',
        event: 'decision', decision: 'New choice', rejected: 'None considered', evidence: 'new evidence' });
      const rows = await readDecisionTrail(legacy);
      mkdirSync(dirname(scoped), { recursive: true });
      writeFileSync(scoped, '${DECISION_TRAIL_HEADER}\\n');
      const preferred = defaultDecisionTrailPath('locked-trail', root);
      console.log(JSON.stringify({ legacy, scoped, reopened, preferred, rows }));
    `;
    const result = JSON.parse(await runSource(code, [sourceUrl, project], {
      OMC_STATE_DIR: central, OMC_DISABLE_MULTIREPO: '1', GIT_CEILING_DIRECTORIES: directory,
    }));
    expect(result.scoped).not.toBe(result.legacy);
    expect(result.reopened).toBe(result.legacy);
    expect(result.preferred).toBe(result.scoped);
    expect(result.rows).toMatchObject([
      { line: 2, task: 'old', decision: 'Legacy choice', evidence: 'old evidence' },
      { line: 3, identity: { taskSlug: 'locked-trail', runId: 'session-1', event: 'decision' } },
    ]);
  });

  it('documents an installed-package writer invocation that imports the compiled module', () => {
    const skill = readFileSync(join(repositoryRoot, 'skills', 'show-me-your-work', 'SKILL.md'), 'utf8');
    const installedSection = skill.slice(skill.indexOf('```bash'), skill.indexOf('For development'));
    expect(installedSection).toContain('process.env.OMC_PLUGIN_ROOT || process.env.CLAUDE_PLUGIN_ROOT');
    expect(installedSection).toContain('import.meta.resolve(name)');
    expect(installedSection).toContain("join(root, 'dist/features/decision-trail/index.js')");
    expect(installedSection).not.toContain('./src/features/decision-trail/index.ts');
    expect(skill).toContain("import { appendDecisionTrail, defaultDecisionTrailPath } from './src/features/decision-trail/index.ts'");
  });

  it('uses the checkout state root by default through the documented source invocation', async () => {
    const code = `
      const { defaultDecisionTrailPath } = await import(process.argv[1]);
      console.log(defaultDecisionTrailPath('locked-trail'));
    `;
    const actual = (await runSource(code, [sourceUrl], { OMC_STATE_DIR: '', OMC_DISABLE_MULTIREPO: '1' })).trim();
    expect(actual.startsWith(join(repositoryRoot, '.omc') + sep)).toBe(true);
    expect(actual.endsWith(join('state', 'decision-trail-locked-trail.tsv'))).toBe(true);
  });

  it('follows a parent workspace marker while keeping sibling project trails separate, including centralized state', async () => {
    // A real workspace outside the OS temp root is needed for the native marker guard.
    const workspace = tempDir(repositoryRoot);
    const first = join(workspace, 'first');
    const second = join(workspace, 'second');
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(join(workspace, '.omc-workspace'), '{"id":"trail-workspace"}');
    const code = `
      const { defaultDecisionTrailPath, appendDecisionTrail, readDecisionTrail } = await import(process.argv[1]);
      const paths = process.argv.slice(2).map(root => defaultDecisionTrailPath('locked-trail', root));
      for (const [i, path] of paths.entries()) {
        await appendDecisionTrail(path, { taskSlug: 'locked-trail', runId: 'workspace-' + i,
          event: 'run-start', decision: 'Begin', rejected: 'None considered', evidence: 'workspace fixture' });
      }
      console.log(JSON.stringify({ paths, rows: await Promise.all(paths.map(readDecisionTrail)) }));
    `;
    const env = { OMC_STATE_DIR: '', OMC_DISABLE_MULTIREPO: '', GIT_CEILING_DIRECTORIES: resolve(workspace) };
    const local = JSON.parse(await runSource(code, [sourceUrl, first, second], env));
    expect(local.paths[0].startsWith(join(workspace, '.omc') + sep)).toBe(true);
    expect(local.paths[1].startsWith(join(workspace, '.omc') + sep)).toBe(true);
    expect(local.paths[0]).not.toBe(local.paths[1]);
    expect(local.rows.map((rows: { identity: { runId: string } }[]) => rows[0].identity.runId)).toEqual(['workspace-0', 'workspace-1']);
    const central = join(workspace, 'central');
    const redirected = JSON.parse(await runSource(code, [sourceUrl, first, second], { ...env, OMC_STATE_DIR: central }));
    expect(redirected.paths[0].startsWith(central + sep)).toBe(true);
    expect(redirected.paths[1].startsWith(central + sep)).toBe(true);
    expect(redirected.paths[0]).not.toBe(redirected.paths[1]);
    expect(redirected.paths[0]).not.toBe(local.paths[0]);
    expect(redirected.rows.map((rows: { identity: { runId: string } }[]) => rows[0].identity.runId)).toEqual(['workspace-0', 'workspace-1']);
  });

  it('does not reuse a shared centralized non-Git legacy trail as a sibling write target', async () => {
    const directory = tempDir();
    const first = join(directory, 'first');
    const second = join(directory, 'second');
    mkdirSync(first);
    mkdirSync(second);
    const central = join(directory, 'central');
    const legacyPath = join(central, 'non-git', 'state', 'decision-trail-locked-trail.tsv');
    mkdirSync(dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, `${DECISION_TRAIL_HEADER}\n2026-12-12T00:00:00Z\told\tLegacy choice\tNone considered\told evidence\n`);
    const code = `
      const { defaultDecisionTrailPath, legacyDecisionTrailPath, appendDecisionTrail, readDecisionTrail } = await import(process.argv[1]);
      const [first, second] = process.argv.slice(2);
      const paths = [first, second].map(root => defaultDecisionTrailPath('locked-trail', root));
      for (const [i, path] of paths.entries()) {
        await appendDecisionTrail(path, { taskSlug: 'locked-trail', runId: 'central-' + i,
          event: 'run-start', decision: 'Begin', rejected: 'None considered', evidence: 'central fixture' });
      }
      const legacy = legacyDecisionTrailPath('locked-trail', first);
      console.log(JSON.stringify({ paths, legacy, legacyRows: await readDecisionTrail(legacy) }));
    `;
    const result = JSON.parse(await runSource(code, [sourceUrl, first, second], {
      OMC_STATE_DIR: central, OMC_DISABLE_MULTIREPO: '1', GIT_CEILING_DIRECTORIES: directory,
    }));
    expect(result.legacy).toBe(legacyPath);
    expect(result.paths[0]).not.toBe(legacyPath);
    expect(result.paths[1]).not.toBe(legacyPath);
    expect(result.paths[0]).not.toBe(result.paths[1]);
    expect(result.legacyRows.map((row: { decision: string }) => row.decision)).toEqual(['Legacy choice']);
  });

  it('does not reuse a superproject legacy trail for sibling submodules', async (t) => {
    if (process.platform === 'win32') return t.skip('local submodule fixture uses POSIX paths');
    const directory = tempDir();
    const git = (...args: string[]) => {
      const out = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
      expect(out.status, out.stderr).toBe(0);
    };
    const makeRepo = (name: string) => {
      const dir = join(directory, name);
      mkdirSync(dir);
      git('init', '-q', dir);
      git('-C', dir, 'config', 'user.email', 'test@example.com');
      git('-C', dir, 'config', 'user.name', 'Test');
      writeFileSync(join(dir, `${name}.txt`), 'x');
      git('-C', dir, 'add', '.');
      git('-C', dir, 'commit', '-q', '-m', 'init');
      return dir;
    };
    const superProject = join(directory, 'super');
    mkdirSync(superProject);
    git('init', '-q', superProject);
    const firstRepo = makeRepo('sub1');
    const secondRepo = makeRepo('sub2');
    git('-C', superProject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', firstRepo, 'sub1');
    git('-C', superProject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', secondRepo, 'sub2');
    const first = join(superProject, 'sub1');
    const second = join(superProject, 'sub2');
    const legacyPath = join(superProject, '.omc', 'state', 'decision-trail-locked-trail.tsv');
    mkdirSync(dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, `${DECISION_TRAIL_HEADER}\n2026-12-12T00:00:00Z\told\tLegacy choice\tNone considered\told evidence\n`);
    const code = `
      const { defaultDecisionTrailPath, legacyDecisionTrailPath, appendDecisionTrail, readDecisionTrail } = await import(process.argv[1]);
      const [first, second] = process.argv.slice(2);
      const paths = [first, second].map(root => defaultDecisionTrailPath('locked-trail', root));
      for (const [i, path] of paths.entries()) {
        await appendDecisionTrail(path, { taskSlug: 'locked-trail', runId: 'submodule-' + i,
          event: 'run-start', decision: 'Begin', rejected: 'None considered', evidence: 'submodule fixture' });
      }
      const legacy = legacyDecisionTrailPath('locked-trail', first);
      console.log(JSON.stringify({ paths, legacy, legacyRows: await readDecisionTrail(legacy) }));
    `;
    const result = JSON.parse(await runSource(code, [sourceUrl, first, second], {
      OMC_STATE_DIR: '', OMC_DISABLE_MULTIREPO: '', GIT_CEILING_DIRECTORIES: resolve(directory),
    }));
    expect(result.legacy).toBe(legacyPath);
    expect(result.paths[0]).not.toBe(legacyPath);
    expect(result.paths[1]).not.toBe(legacyPath);
    expect(result.paths[0]).not.toBe(result.paths[1]);
    expect(result.legacyRows.map((row: { decision: string }) => row.decision)).toEqual(['Legacy choice']);
  });

  it('does not reuse a shared workspace legacy trail as a sibling write target', async () => {
    // The isolated test home is outside the OS temp root, which native state guarding rejects.
    const workspace = tempDir(homedir());
    const first = join(workspace, 'first');
    const second = join(workspace, 'second');
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(join(workspace, '.omc-workspace'), '{"id":"trail-workspace"}');
    const legacyPath = join(workspace, '.omc', 'state', 'decision-trail-locked-trail.tsv');
    mkdirSync(dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, `${DECISION_TRAIL_HEADER}\n2026-12-12T00:00:00Z\told\tLegacy choice\tNone considered\told evidence\n`);
    const code = `
      const { defaultDecisionTrailPath, legacyDecisionTrailPath, appendDecisionTrail, readDecisionTrail } = await import(process.argv[1]);
      const [first, second] = process.argv.slice(2);
      const paths = [first, second].map(root => defaultDecisionTrailPath('locked-trail', root));
      for (const [i, path] of paths.entries()) {
        await appendDecisionTrail(path, { taskSlug: 'locked-trail', runId: 'workspace-' + i,
          event: 'run-start', decision: 'Begin', rejected: 'None considered', evidence: 'workspace fixture' });
      }
      const legacy = legacyDecisionTrailPath('locked-trail', first);
      console.log(JSON.stringify({ paths, legacy, legacyRows: await readDecisionTrail(legacy) }));
    `;
    const result = JSON.parse(await runSource(code, [sourceUrl, first, second], {
      OMC_STATE_DIR: '', OMC_DISABLE_MULTIREPO: '', GIT_CEILING_DIRECTORIES: resolve(workspace),
    }));
    expect(result.legacy).toBe(legacyPath);
    expect(result.paths[0]).not.toBe(legacyPath);
    expect(result.paths[1]).not.toBe(legacyPath);
    expect(result.paths[0]).not.toBe(result.paths[1]);
    expect(result.legacyRows.map((row: { decision: string }) => row.decision)).toEqual(['Legacy choice']);
  });
});
