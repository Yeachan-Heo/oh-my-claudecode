/**
 * The owner probe of the memory publish sinks, run through runProbes: a switch is on only at exactly 1, the main switch
 * OMC_MEMORY_PUBLISH=1 is required, and a Notion database without Export Key fails when the property cannot be added on the first run.
 * Notion is answered by a fake fetch and gbrain by a fake command, so no test reaches the network.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { notionDatabaseId, runProbes } from '../../scripts/probe-memory-publish.mjs';

const DATABASE = '0123456789abcdef0123456789abcdef';
const noNetwork = async () => {
  throw new Error('this test must not reach the network');
};

let root;
let gbrainBin;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-probe-')));
  gbrainBin = join(root, 'gbrain');
  writeFileSync(gbrainBin, "#!/bin/sh\necho '[]'\n");
  chmodSync(gbrainBin, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function probe(env, fetchImpl = noNetwork) {
  const lines = [];
  const ok = await runProbes({ env, fetchImpl, log: line => lines.push(line) });
  return { ok, lines };
}

describe('the Notion database id in the probe', () => {
  it('reads the id the way the worker does: from the end of the last path segment, dashed or not', () => {
    expect(notionDatabaseId(`https://www.notion.so/My-Database-${DATABASE}`)).toBe(DATABASE);
    expect(notionDatabaseId(`https://www.notion.so/${DATABASE}?v=abc`)).toBe(DATABASE);
    expect(notionDatabaseId('01234567-89ab-cdef-0123-456789abcdef')).toBe(DATABASE);
    expect(notionDatabaseId('no id here')).toBeNull();
  });

  it('checks the database named by a URL with a title, not a 32-character run taken from the title', async () => {
    const urls = [];
    const fetchImpl = async url => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ properties: { 'Export Key': {} } }) };
    };
    const { ok } = await probe({
      OMC_MEMORY_PUBLISH: '1',
      OMC_MEMORY_PUBLISH_NOTION: '1',
      OMC_NOTION_TOKEN: 'ntn_token',
      OMC_NOTION_DATABASE_ID: `https://www.notion.so/My-Database-${DATABASE}`,
    }, fetchImpl);
    expect(ok).toBe(true);
    expect(urls).toEqual([`https://api.notion.com/v1/databases/${DATABASE}`]);
  });
});

describe('memory publish probe', () => {
  it('fails without the main switch, even with a sink switched on', async () => {
    const { ok, lines } = await probe({ OMC_MEMORY_PUBLISH_GBRAIN: 'true' });
    expect(ok).toBe(false);
    expect(lines[0]).toMatch(/^fail publish: OMC_MEMORY_PUBLISH is not 1/);
    expect(lines).toContain('ok   gbrain: switched off');
  });

  it('reads a sink switch as on only at 1', async () => {
    const { ok, lines } = await probe({ OMC_MEMORY_PUBLISH: '1', OMC_MEMORY_PUBLISH_GBRAIN: 'true' });
    expect(ok).toBe(true);
    expect(lines).toContain('ok   gbrain: switched off');
  });

  it('runs the gbrain check when its switch is 1', async () => {
    const { ok, lines } = await probe({ OMC_MEMORY_PUBLISH: '1', OMC_MEMORY_PUBLISH_GBRAIN: '1', OMC_GBRAIN_BIN: gbrainBin });
    expect(ok).toBe(true);
    expect(lines.some(line => line.startsWith('ok   gbrain:') && line.includes('answered with 0 row(s)'))).toBe(true);
  });

  it('starts no gbrain command when the project config sets security.disableExternalLLM', async () => {
    const project = join(root, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const started = join(root, 'gbrain-started');
    const spy = join(root, 'gbrain-spy');
    writeFileSync(spy, `#!/bin/sh\necho started > '${started}'\necho '[]'\n`);
    chmodSync(spy, 0o755);
    const { ok, lines } = await probe({
      OMC_MEMORY_PUBLISH: '1',
      OMC_MEMORY_PUBLISH_GBRAIN: '1',
      OMC_GBRAIN_BIN: spy,
      CLAUDE_PROJECT_DIR: project,
      XDG_CONFIG_HOME: join(root, 'config'),
      APPDATA: join(root, 'config'),
    });
    expect(ok).toBe(true);
    expect(lines).toContain('ok   gbrain: skipped: security.disableExternalLLM is set, so no gbrain command is started');
    expect(existsSync(started)).toBe(false);
  });

  it('fails a Notion database without Export Key when the property cannot be added on the first run', async () => {
    const env = {
      OMC_MEMORY_PUBLISH: '1',
      OMC_MEMORY_PUBLISH_NOTION: '1',
      OMC_NOTION_TOKEN: 'ntn_test_token',
      OMC_NOTION_DATABASE_ID: DATABASE,
      OMC_NOTION_AUTO_CREATE_PROPERTIES: 'false',
    };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ properties: { Title: {} } }) });
    const { ok, lines } = await probe(env, fetchImpl);
    expect(ok).toBe(false);
    expect(lines.some(line => line.startsWith('fail notion:') && line.includes('OMC_NOTION_AUTO_CREATE_PROPERTIES=false'))).toBe(true);
  });

  it('accepts the same database when the missing property is added on the first run', async () => {
    const env = {
      OMC_MEMORY_PUBLISH: '1',
      OMC_MEMORY_PUBLISH_NOTION: '1',
      OMC_NOTION_TOKEN: 'ntn_test_token',
      OMC_NOTION_DATABASE_ID: DATABASE,
    };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ properties: { Title: {} } }) });
    const { ok, lines } = await probe(env, fetchImpl);
    expect(ok).toBe(true);
    expect(lines.some(line => line.startsWith('ok   notion:') && line.includes('added on the first run'))).toBe(true);
  });
});
