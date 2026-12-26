import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { OutputContext } from '../grouped-file-output.js';
import { lspFindReferencesTool } from '../lsp-tools.js';
import { lspClientManager } from '../lsp/client.js';
import { formatLocations } from '../lsp/utils.js';
import { callStandaloneTool } from '../../mcp/standalone-handlers.js';
import type { ToolDef } from '../../mcp/tool-registry.js';

const FILE = path.resolve('work', 'src', 'a.ts');
const URI = pathToFileURL(FILE).href;
const LOCATIONS = [
  { uri: URI, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } },
  { uri: URI, range: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } } },
];

type ReferencesHandler = (
  args: { file: string; line: number; character: number },
  output: OutputContext,
) => Promise<{ content: Array<{ text: string }> }>;
const findReferences = lspFindReferencesTool.handler as unknown as ReferencesHandler;

// The language server is replaced by a client that answers with LOCATIONS.
function stubLocations(): void {
  const client = { references: async () => LOCATIONS };
  vi.spyOn(lspClientManager, 'runWithClientLease').mockImplementation(
    (async (_filePath: string, fn: (value: unknown) => Promise<unknown>) => fn(client)) as never,
  );
}

async function referencesText(output: OutputContext): Promise<string> {
  const result = await findReferences({ file: FILE, line: 1, character: 0 }, output);
  return result.content[0].text;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('lsp_find_references output follows the output settings of its call', () => {
  it('groups the locations when the call carries groupedOutput, whatever this process has set', async () => {
    stubLocations();
    vi.stubEnv('OMC_GROUPED_OUTPUT', '0');

    await expect(referencesText({ cwd: process.cwd(), groupedOutput: true })).resolves.toBe(
      `Found 2 reference(s):\n\n${formatLocations(LOCATIONS, { grouped: true })}`,
    );
  });

  it('lists a full path per location when the call does not carry groupedOutput, whatever this process has set', async () => {
    stubLocations();
    vi.stubEnv('OMC_GROUPED_OUTPUT', '1');

    await expect(referencesText({ cwd: process.cwd(), groupedOutput: false })).resolves.toBe(
      `Found 2 reference(s):\n\n${formatLocations(LOCATIONS, { grouped: false })}`,
    );
  });

  it('groups the locations when the standalone server calls the tool with OMC_GROUPED_OUTPUT=1', async () => {
    stubLocations();
    vi.stubEnv('OMC_GROUPED_OUTPUT', '1');

    const result = await callStandaloneTool([lspFindReferencesTool as unknown as ToolDef], 'lsp_find_references', {
      file: FILE,
      line: 1,
      character: 0,
    });

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe(
      `Found 2 reference(s):\n\n${formatLocations(LOCATIONS, { grouped: true })}`,
    );
  });
});
