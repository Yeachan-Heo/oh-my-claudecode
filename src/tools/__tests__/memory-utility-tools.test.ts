import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { buildAllTools } from '../../mcp/tool-registry.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { readObservations } from '../../lib/memory-utility/observations.js';
import { encodeEntryRef } from '../../features/memory/entry-ref.js';
import { memoryFeedbackTool } from '../memory-utility-tools.js';
import { wikiAddTool, wikiReadIndexTool } from '../wiki-tools.js';
import { resolveMemoryUtilityRoot } from '../../hooks/project-memory/root.js';
import { saveProjectMemory } from '../../hooks/project-memory/storage.js';
import { recallForPrompt } from '../../hooks/memory-recall/bridge.js';
import { resolveWikiRoot } from '../wiki-root.js';
import { utilityEffects } from '../../lib/memory-utility/projection.js';

const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
const NOTE = 'Deploy notes live in the wiki';
const NOTE_TIMESTAMP = 2;

/** Project memory with one approved note, as saveProjectMemory stores it. */
function projectMemoryWithNote(projectRoot: string): never {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [{ timestamp: NOTE_TIMESTAMP, source: 'manual', category: 'inbox', content: NOTE }],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  } as never;
}

describe('memory_feedback', () => {
  let root: string;
  let originalCwd: string;
  let savedSwitch: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    savedSwitch = process.env.OMC_MEMORY_UTILITY;
    delete process.env.OMC_MEMORY_UTILITY;
    // Projects that write OMC state live under the home directory, not under the system temp directory.
    root = realpathSync(mkdtempSync(join(homedir(), 'utility-tool-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    if (savedSwitch === undefined) delete process.env.OMC_MEMORY_UTILITY;
    else process.env.OMC_MEMORY_UTILITY = savedSwitch;
    rmSync(root, { recursive: true, force: true });
  });

  async function addDeployPage(): Promise<void> {
    const page = await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy notes.', workingDirectory: root });
    expect(page.isError).toBeUndefined();
  }

  it('asks the host to confirm every call, so a verdict comes from the owner and not from a page', () => {
    expect(memoryFeedbackTool._meta).toEqual({ 'anthropic/requiresUserInteraction': true });
  });

  it('is registered only with OMC_MEMORY_UTILITY=1', () => {
    expect(buildAllTools({ OMC_MEMORY_UTILITY: '1' }).map(tool => tool.name)).toContain('memory_feedback');
    expect(buildAllTools({}).map(tool => tool.name)).not.toContain('memory_feedback');
  });

  it('records the verdict in the wiki root of the working directory', async () => {
    await addDeployPage();
    const result = await memoryFeedbackTool.handler({ id: 'wiki:deploy', verdict: 'harmful', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(readObservations(root)).toEqual([
      expect.objectContaining({ scope: 'item', memory_ids: ['wiki:deploy'], label: 'harmful', evidence: 'owner_correction' }),
    ]);
  });

  it('answers an error, and records nothing, for an id that is not a memory item id', async () => {
    const result = await memoryFeedbackTool.handler({ id: 'deploy', verdict: 'helpful', workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(readObservations(root)).toEqual([]);
  });

  it('answers an error, and records nothing, for a wiki page that does not exist', async () => {
    await addDeployPage();
    const result = await memoryFeedbackTool.handler({ id: 'wiki:missing', verdict: 'helpful', workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(readObservations(root)).toEqual([]);
  });

  it('answers an error, and records nothing, for a verdict outside helpful, harmful and outdated', async () => {
    await addDeployPage();
    const result = await memoryFeedbackTool.handler({
      id: 'wiki:deploy', verdict: 'useful', workingDirectory: root,
    } as never);

    expect(result.isError).toBe(true);
    expect(readObservations(root)).toEqual([]);
  });

  it('answers an error, and records nothing, for an argument the tool does not declare', async () => {
    await addDeployPage();
    const result = await memoryFeedbackTool.handler({
      id: 'wiki:deploy', verdict: 'helpful', workingDirectory: root, extra: 'x',
    } as never);

    expect(result.isError).toBe(true);
    expect(readObservations(root)).toEqual([]);
  });

  it('reads a verdict given from a subdirectory at the root that the recall hook and the CLI read', async () => {
    await addDeployPage();
    const sub = join(root, 'src');
    mkdirSync(sub);
    const result = await memoryFeedbackTool.handler({ id: 'wiki:deploy', verdict: 'outdated', workingDirectory: sub });

    expect(result.isError).toBeUndefined();
    expect(utilityEffects(resolveMemoryUtilityRoot(sub)).get('wiki:deploy')?.attenuated).toBe(true);
    const wiki = resolveWikiRoot(sub);
    expect(wiki.ok && wiki.root).toBe(resolveMemoryUtilityRoot(sub));
  });

  it('takes wiki:deploy.md as the same item as wiki:deploy', async () => {
    await addDeployPage();
    const result = await memoryFeedbackTool.handler({ id: 'wiki:deploy.md', verdict: 'helpful', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it.each([
    ['the ref recall_search prints for the page', encodeEntryRef({ kind: 'project', slug: 'deploy' })],
    ['the wiki id of the page', 'wiki:deploy'],
  ])('counts %s as the same item, and a helpful verdict raises its rank factor', async (_label, id) => {
    await addDeployPage();
    expect(utilityEffects(resolveMemoryUtilityRoot(root)).get('wiki:deploy')).toBeUndefined();

    const result = await memoryFeedbackTool.handler({ id, verdict: 'helpful', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
    expect(utilityEffects(resolveMemoryUtilityRoot(root)).get('wiki:deploy')?.factor).toBeGreaterThan(1);
  });

  it('reads the page that a recall_search ref names, as its wiki id does', async () => {
    await addDeployPage();
    const result = await wikiReadIndexTool.handler({
      id: encodeEntryRef({ kind: 'project', slug: 'deploy' }), workingDirectory: root,
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('Deploy notes.');
  });

  describe('recall from a subdirectory of the repository', () => {
    let sub: string;
    let savedRecall: string | undefined;

    beforeEach(() => {
      savedRecall = process.env.OMC_MEMORY_RECALL;
      process.env.OMC_MEMORY_RECALL = 'on';
      process.env.OMC_MEMORY_UTILITY = '1';
      sub = join(root, 'src');
      mkdirSync(sub);
    });

    afterEach(() => {
      if (savedRecall === undefined) delete process.env.OMC_MEMORY_RECALL;
      else process.env.OMC_MEMORY_RECALL = savedRecall;
    });

    it('injects an approved note saved at the repository root when recall runs from a subdirectory', async () => {
      await saveProjectMemory(root, projectMemoryWithNote(root));

      expect(await recallForPrompt({ cwd: sub, sessionId: 's-sub-approved', prompt: PAST_PROMPT })).toContain(NOTE);
    });

    it('leaves the note out of recall once the owner marks it outdated from the subdirectory', async () => {
      await saveProjectMemory(root, projectMemoryWithNote(root));
      expect(await recallForPrompt({ cwd: sub, sessionId: 's-sub-before', prompt: PAST_PROMPT })).toContain(NOTE);

      const verdict = await memoryFeedbackTool.handler({
        id: `note:${NOTE_TIMESTAMP}`, verdict: 'outdated', workingDirectory: sub,
      });
      expect(verdict.isError).toBeUndefined();
      expect(await recallForPrompt({ cwd: sub, sessionId: 's-sub-after', prompt: PAST_PROMPT })).toBeNull();
    });
  });
});
