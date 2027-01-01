import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitmentsCommand, type CommitmentsDeps } from '../cli/commands/commitments.js';
import { captureMessage, openInbox, type Inbox } from '../features/commitments/inbox.js';
import type { FollowThroughPolicy } from '../features/commitments/store.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_PATH = join(REPO_ROOT, 'skills', 'follow-through', 'SKILL.md');
const NOW = new Date('2026-12-19T10:00:00Z');

describe('follow-through skill proposal workflow', () => {
  let dir: string;
  let storePath: string;
  let inbox: Inbox;
  let stdout: string[];
  let stderr: string[];
  let exits: number[];
  let savedSwitch: string | undefined;
  const policy: FollowThroughPolicy = { ownerId: '42', sources: ['tg:1'] };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-follow-through-skill-'));
    storePath = join(dir, 'commitments.json');
    inbox = openInbox(':memory:');
    stdout = [];
    stderr = [];
    exits = [];
    savedSwitch = process.env.OMC_FOLLOW_THROUGH;
    process.env.OMC_FOLLOW_THROUGH = '1';
  });

  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.OMC_FOLLOW_THROUGH;
    else process.env.OMC_FOLLOW_THROUGH = savedSwitch;
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function deps(): CommitmentsDeps {
    return {
      storePath: () => storePath,
      config: () => policy,
      inbox: () => inbox,
      runModel: async () => {
        throw new Error('this workflow does not ask the model');
      },
      sendToChat: async () => true,
      now: () => NOW,
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      exit: (code) => exits.push(code),
    };
  }

  async function run(args: string[]): Promise<number> {
    exits.length = 0;
    const command = commitmentsCommand(deps());
    command.exitOverride();
    await command.parseAsync(args, { from: 'user' });
    return exits.length > 0 ? exits[exits.length - 1] : 0;
  }

  function receive(messageId: string, text: string): void {
    const stored = captureMessage(
      { channel: 'tg', chat: '1', messageId, senderId: '42', text },
      policy.sources,
      inbox,
      NOW,
    );
    expect(stored, `capture ${messageId}`).toBe(true);
  }

  it('documents the ID snapshot and report-only-new rule', () => {
    const skill = readFileSync(SKILL_PATH, 'utf8');
    expect(skill).toContain('Before proposing, run `omc commitments list --json` and note only its ids');
    expect(skill).toContain('Report only printed ids that were not in step 3');
  });

  it('reports only the genuinely new ID when existing, rejected and new sources are proposed', async () => {
    receive('100', 'wyślę raport');
    receive('101', 'zadzwonię jutro');
    receive('102', 'wyślę ofertę');

    expect(await run(['batch'])).toBe(0);
    const messages = JSON.parse(stdout[stdout.length - 1]) as Array<{ source: string; fromOwner: boolean }>;
    expect(messages.map((message) => message.source)).toEqual(['tg:1:100', 'tg:1:101', 'tg:1:102']);
    expect(messages.every((message) => message.fromOwner)).toBe(true);

    expect(await run(['propose', '--source', 'tg:1:100', '--text', 'wyślę raport'])).toBe(0);
    const existingId = stdout[stdout.length - 1];
    expect(await run(['propose', '--source', 'tg:1:101', '--text', 'zadzwonię jutro'])).toBe(0);
    const rejectedId = stdout[stdout.length - 1];
    expect(await run(['reject', rejectedId])).toBe(0);

    // Step 3: note the ids that already exist before proposing.
    expect(await run(['list', '--json'])).toBe(0);
    const before = JSON.parse(stdout[stdout.length - 1]) as Array<{ id: string }>;
    const knownIds = new Set(before.map((entry) => entry.id));
    expect(knownIds).toEqual(new Set([existingId, rejectedId]));

    const proposals = [
      ['tg:1:100', 'wyślę raport'],
      ['tg:1:101', 'zadzwonię jutro'],
      ['tg:1:102', 'wyślę ofertę'],
    ] as const;
    const printed: string[] = [];
    for (const [source, text] of proposals) {
      expect(await run(['propose', '--source', source, '--text', text])).toBe(0);
      printed.push(stdout[stdout.length - 1]);
    }

    // An existing or rejected source prints its old id; only the new source prints an unseen id.
    expect(printed).toHaveLength(3);
    expect(printed[0]).toBe(existingId);
    expect(printed[1]).toBe(rejectedId);
    const reported = printed.filter((id) => !knownIds.has(id));
    expect(reported).toHaveLength(1);
    const [newId] = reported;
    expect(newId).not.toBe(existingId);
    expect(newId).not.toBe(rejectedId);

    const entries = JSON.parse(readFileSync(storePath, 'utf8')).commitments as Array<{
      id: string;
      status: string;
      text: string;
      sourceRef: { channel: string; chat: string; messageId: string };
    }>;
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => `${entry.sourceRef.channel}:${entry.sourceRef.chat}:${entry.sourceRef.messageId}`).sort()).toEqual([
      'tg:1:100',
      'tg:1:101',
      'tg:1:102',
    ]);
    expect(entries.find((entry) => entry.id === existingId)?.status).toBe('proposed');
    expect(entries.find((entry) => entry.id === rejectedId)?.status).toBe('rejected');
    expect(entries.find((entry) => entry.id === newId)).toMatchObject({
      status: 'proposed',
      text: 'wyślę ofertę',
      sourceRef: { channel: 'tg', chat: '1', messageId: '102' },
    });
  });
});
