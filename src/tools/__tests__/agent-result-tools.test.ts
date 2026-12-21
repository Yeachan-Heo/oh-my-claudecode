/**
 * The agent_result MCP tool: reads of a saved subagent result, its checks, the query into its JSON, and the opt-in
 * registration (OMC_AGENT_RESULT=1) with OMC_DISABLE_TOOLS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storeAgentResult } from '../../../scripts/lib/agent-result-store.mjs';
import { resolveSubagentReport } from '../../hooks/subagent-tracker/report-source.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { agentResultTool } from '../agent-result-tools.js';

const SAVED_SWITCH = process.env.OMC_AGENT_RESULT;
const SAVED_SESSION = process.env.CLAUDE_CODE_SESSION_ID;
const SAVED_HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const SAVED_STATE_DIR = process.env.OMC_STATE_DIR;

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@test.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@test.com',
    },
  });
}

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const call = (args: Record<string, unknown>) => agentResultTool.handler(args) as Promise<ToolReply>;

describe('agent_result reads', () => {
  let base: string;
  let omcRoot: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agent-result-tool-'));
    // A directory outside git resolves its state under the home directory, so the home is the project here.
    process.env.HOME = base;
    process.env.USERPROFILE = base;
    omcRoot = join(base, '.omc');
    vi.spyOn(process, 'cwd').mockReturnValue(base);
    delete process.env.CLAUDE_CODE_SESSION_ID;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
    if (SAVED_SESSION === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = SAVED_SESSION;
    if (SAVED_HOME.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = SAVED_HOME.HOME;
    if (SAVED_HOME.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = SAVED_HOME.USERPROFILE;
    if (SAVED_STATE_DIR === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = SAVED_STATE_DIR;
  });

  // Saves a result the way the SubagentStop hook does, so the tool reads what the hook writes.
  const save = (session: string, agentId: string, text: string) =>
    storeAgentResult(
      omcRoot,
      {
        session_id: session,
        cwd: base,
        agent_id: agentId,
        agent_type: 'oh-my-claudecode:verifier',
        last_assistant_message: text,
      },
      {},
      { resolveReport: resolveSubagentReport },
    );
  const fileOf = (session: string, agentId: string) => join(omcRoot, 'state', 'sessions', session, 'agent-results', `${agentId}.json`);

  it('returns the first 4000 characters with the footer that gives the next offset', async () => {
    save('sess-a', 'ag-1', `${'a'.repeat(4000)}${'b'.repeat(5000)}`);
    const reply = await call({ id: 'ag-1' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text.startsWith('a'.repeat(4000))).toBe(true);
    expect(reply.content[0].text).not.toContain('b');
    expect(reply.content[0].text).toContain('4000 of 9000 chars, next offset 4000');
  });

  it('pages with offset and limit; the last page has no next offset', async () => {
    save('sess-a', 'ag-1', `${'a'.repeat(4000)}${'b'.repeat(5000)}`);
    const reply = await call({ id: 'ag-1', offset: 8000, limit: 5000 });
    expect(reply.content[0].text.startsWith('b'.repeat(1000))).toBe(true);
    expect(reply.content[0].text).toContain('[9000 of 9000 chars]');
  });

  it('structured: true returns the value the agent yielded, and query reads into it', async () => {
    storeAgentResult(
      omcRoot,
      { session_id: 'sess-a', cwd: base, agent_id: 'ag-2', agent_type: 'oh-my-claudecode:verifier', last_assistant_message: 'the report' },
      {},
      {
        resolveReport: resolveSubagentReport,
        structured: { terminal: { files: ['a.ts'] }, sections: {}, items: {}, schema_overridden: false },
      },
    );
    const structured = await call({ id: 'ag-2', structured: true, query: 'terminal.files.0' });
    expect(structured.isError).toBeUndefined();
    expect(structured.content[0].text.startsWith('a.ts')).toBe(true);
    const report = await call({ id: 'ag-2' });
    expect(report.content[0].text.startsWith('the report')).toBe(true);
  });

  it('structured: true fails when the agent yielded no structured result', async () => {
    save('sess-a', 'ag-1', 'short report');
    const reply = await call({ id: 'ag-1', structured: true });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('yielded no structured result');
  });

  it('refuses a limit above 20000', async () => {
    save('sess-a', 'ag-1', 'short report');
    expect((await call({ id: 'ag-1', limit: 20001 })).isError).toBe(true);
  });

  it('lists the saved results without an id, with id, type, time and size', async () => {
    save('sess-a', 'ag-1', 'z'.repeat(3000));
    const reply = await call({});
    expect(reply.isError).toBeUndefined();
    const text = reply.content[0].text;
    expect(text).toContain('ag-1');
    expect(text).toContain('oh-my-claudecode:verifier');
    expect(text).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(text).toContain('3000 bytes');
  });

  it('reads a result saved at the git root when the server cwd is a subdirectory', async () => {
    const repo = join(base, 'repo');
    const subdir = join(repo, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
    storeAgentResult(
      join(repo, '.omc'),
      {
        session_id: 'sess-subdir',
        cwd: subdir,
        agent_id: 'ag-subdir',
        agent_type: 'oh-my-claudecode:verifier',
        last_assistant_message: 'subdir report',
      },
      {},
      { resolveReport: resolveSubagentReport },
    );
    vi.mocked(process.cwd).mockReturnValue(subdir);

    const reply = await call({ id: 'ag-subdir', session: 'sess-subdir' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text).toContain('subdir report');
  });

  it('reads and lists a result saved under the legacy subdirectory .omc root', async () => {
    const repo = join(base, 'repo-legacy');
    const subdir = join(repo, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
    storeAgentResult(
      join(subdir, '.omc'),
      {
        session_id: 'sess-legacy-subdir',
        cwd: subdir,
        agent_id: 'ag-legacy-subdir',
        agent_type: 'oh-my-claudecode:verifier',
        last_assistant_message: 'legacy subdir report',
      },
      {},
      { resolveReport: resolveSubagentReport },
    );
    vi.mocked(process.cwd).mockReturnValue(subdir);

    const reply = await call({ id: 'ag-legacy-subdir' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text).toContain('legacy subdir report');
    const scoped = await call({ id: 'ag-legacy-subdir', session: 'sess-legacy-subdir' });
    expect(scoped.isError).toBeUndefined();
    expect(scoped.content[0].text).toContain('legacy subdir report');
    const listed = await call({});
    expect(listed.isError).toBeUndefined();
    expect(listed.content[0].text).toContain('ag-legacy-subdir');
  });

  it('reads centralized submodule results saved under the unnormalized cwd identity', async () => {
    const parent = join(base, 'parent');
    const childRepo = join(base, 'submodule-source');
    mkdirSync(parent, { recursive: true });
    mkdirSync(childRepo, { recursive: true });
    git(parent, ['init', '--quiet']);
    git(parent, ['commit', '--allow-empty', '-m', 'parent init']);
    git(childRepo, ['init', '--quiet']);
    git(childRepo, ['commit', '--allow-empty', '-m', 'child init']);
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', childRepo, 'mysub'], {
      cwd: parent,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@test.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@test.com',
      },
    });
    const nested = join(parent, 'mysub', 'nested');
    mkdirSync(nested, { recursive: true });
    process.env.OMC_STATE_DIR = join(base, 'central');
    const legacyRoot = getOmcRoot(nested);
    storeAgentResult(
      legacyRoot,
      {
        session_id: 'sess-submodule-central',
        cwd: nested,
        agent_id: 'ag-submodule-central',
        agent_type: 'oh-my-claudecode:verifier',
        last_assistant_message: 'centralized submodule report',
      },
      {},
      { resolveReport: resolveSubagentReport },
    );
    vi.mocked(process.cwd).mockReturnValue(nested);

    const reply = await call({ id: 'ag-submodule-central' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text).toContain('centralized submodule report');
    const listed = await call({});
    expect(listed.isError).toBeUndefined();
    expect(listed.content[0].text).toContain('ag-submodule-central');
  });

  it('does not adopt a cwd-local display tree for a Git-less directory', async () => {
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    storeAgentResult(
      join(work, '.omc'),
      {
        session_id: 'sess-nongit',
        cwd: work,
        agent_id: 'ag-nongit',
        agent_type: 'oh-my-claudecode:verifier',
        last_assistant_message: 'cwd-local report',
      },
      {},
      { resolveReport: resolveSubagentReport },
    );
    vi.mocked(process.cwd).mockReturnValue(work);

    const reply = await call({ id: 'ag-nongit' });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('No saved result');
    const listed = await call({});
    expect(listed.content[0].text).toContain('No saved results');
  });

  it('says so when no result is saved', async () => {
    expect((await call({})).content[0].text).toContain('No saved results');
  });

  it('refuses an id outside the id pattern', async () => {
    save('sess-a', 'ag-1', 'report that must not come back');
    const reply = await call({ id: '../x' });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).not.toContain('report that must not come back');
  });

  it('refuses a damaged file, without its text', async () => {
    save('sess-a', 'ag-1', 'QQQQ-marker-body-text of the report, long enough to be stored');
    const file = fileOf('sess-a', 'ag-1');
    writeFileSync(file, readFileSync(file, 'utf8').replace('QQQQ', 'RRRR'), 'utf8');
    const reply = await call({ id: 'ag-1' });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('result file is damaged');
    expect(reply.content[0].text).not.toContain('marker-body');
  });

  it('finds an id that sits in one other session, without a session argument', async () => {
    save('sess-other', 'ag-2', 'the other session report');
    expect((await call({ id: 'ag-2' })).content[0].text).toContain('the other session report');
  });

  it('refuses an id that sits in two other sessions, names both and takes the session argument', async () => {
    save('sess-a', 'ag-3', 'report in a');
    save('sess-b', 'ag-3', 'report in b');
    const refused = await call({ id: 'ag-3' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('sess-a');
    expect(refused.content[0].text).toContain('sess-b');
    expect((await call({ id: 'ag-3', session: 'sess-b' })).content[0].text).toContain('report in b');
  });

  it('answers from its own session when the id also sits in another one', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-own';
    save('sess-foreign', 'ag-4', 'foreign report');
    save('sess-own', 'ag-4', 'own report');
    expect((await call({ id: 'ag-4' })).content[0].text).toContain('own report');
  });

  it('reads one field of the first JSON in the text with query', async () => {
    save('sess-a', 'ag-j', '{"verdict":"OKAY","items":[{"n":1}]}');
    const reply = await call({ id: 'ag-j', query: 'items.0.n' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text.startsWith('1')).toBe(true);
  });

  it('reads the JSON in a json code block as well', async () => {
    save('sess-a', 'ag-f', 'Report\n```json\n{"verdict":"OKAY"}\n```\nEnd of the report.');
    expect((await call({ id: 'ag-f', query: 'verdict' })).content[0].text.startsWith('OKAY')).toBe(true);
  });

  it('answers a query with no JSON, or a missing field, with an error that lists the top-level keys', async () => {
    save('sess-a', 'ag-n', 'Plain report without any JSON in it, long enough to store.');
    expect((await call({ id: 'ag-n', query: 'a' })).isError).toBe(true);
    save('sess-a', 'ag-k', '{"verdict":"OKAY","items":[]}');
    const missing = await call({ id: 'ag-k', query: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('verdict, items');
  });
});

describe('agent_result registration (OMC_AGENT_RESULT=1)', () => {
  afterEach(() => {
    if (SAVED_SWITCH === undefined) delete process.env.OMC_AGENT_RESULT;
    else process.env.OMC_AGENT_RESULT = SAVED_SWITCH;
    vi.resetModules();
  });

  async function loadRegistry(value: string | undefined) {
    if (value === undefined) delete process.env.OMC_AGENT_RESULT;
    else process.env.OMC_AGENT_RESULT = value;
    vi.resetModules();
    return import('../../mcp/tool-registry.js');
  }

  it('is not registered without the switch set to 1', async () => {
    for (const value of [undefined, '0', 'true']) {
      const registry = await loadRegistry(value);
      expect(registry.allTools.some((t) => t.name === 'agent_result'), String(value)).toBe(false);
      expect(registry.buildListToolsResponse().tools.some((t) => t.name === 'agent_result'), String(value)).toBe(false);
    }
  });

  it('is registered with the switch set to 1, in its own category', async () => {
    const registry = await loadRegistry('1');
    expect(registry.allTools.find((t) => t.name === 'agent_result')?.category).toBe('agent-result');
    const listed = registry.buildListToolsResponse().tools.find((t) => t.name === 'agent_result');
    expect(listed).toBeDefined();
    const props = listed!.inputSchema.properties as Record<string, { type?: string }>;
    expect(Object.keys(props).sort()).toEqual(['id', 'limit', 'offset', 'query', 'session', 'structured']);
    expect(listed!.inputSchema.required).toEqual([]);
  });

  it('OMC_DISABLE_TOOLS=agent-result hides it from the standalone list', async () => {
    const registry = await loadRegistry('1');
    expect(registry.getEnabledTools('agent-result').some((t) => t.name === 'agent_result')).toBe(false);
    expect(registry.getEnabledTools('task-list').some((t) => t.name === 'agent_result')).toBe(true);
  });

  it('is in the exported aggregate allCustomTools only with the switch', async () => {
    await loadRegistry(undefined);
    const off = await import('../index.js');
    expect(off.allCustomTools.map((t) => t.name)).not.toContain('agent_result');
    process.env.OMC_AGENT_RESULT = '1';
    vi.resetModules();
    const on = await import('../index.js');
    expect(on.allCustomTools.map((t) => t.name)).toContain('agent_result');
  }, 30_000);

  it('is in the in-process server names with the switch, and includeAgentResult:false leaves it out', async () => {
    process.env.OMC_AGENT_RESULT = '1';
    vi.resetModules();
    const server = await import('../../mcp/omc-tools-server.js');
    expect(server.omcToolNames).toContain('mcp__t__agent_result');
    expect(server.getOmcToolNames({ includeAgentResult: false })).not.toContain('mcp__t__agent_result');
    expect(server.getOmcToolNames()).toContain('mcp__t__agent_result');
  }, 30_000);
});
