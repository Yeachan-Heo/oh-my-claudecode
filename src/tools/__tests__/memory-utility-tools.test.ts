import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { buildAllTools } from '../../mcp/tool-registry.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { readObservations } from '../../lib/memory-utility/observations.js';
import { memoryFeedbackTool } from '../memory-utility-tools.js';
import { wikiAddTool } from '../wiki-tools.js';
import { resolveMemoryUtilityRoot } from '../../hooks/project-memory/root.js';
import { utilityEffects } from '../../lib/memory-utility/projection.js';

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
  });

  it('takes wiki:deploy.md as the same item as wiki:deploy', async () => {
    await addDeployPage();
    const result = await memoryFeedbackTool.handler({ id: 'wiki:deploy.md', verdict: 'helpful', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(readObservations(root).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });
});
