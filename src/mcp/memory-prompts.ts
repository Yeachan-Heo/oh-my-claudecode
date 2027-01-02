/**
 * The memory prompts of the standalone MCP server, the same on both SDK paths (standalone-server.ts and sdk2/server.ts).
 * `session_start` gives the approved memory of the project at the start of a session; `session_end` asks for the episode and
 * the confirmed decisions at its end. The server declares them only with OMC_MEMORY=1.
 *
 * A prompt approves nothing and saves nothing. The start reads through the start module, which shows approved entries only and
 * counts the rest. This file imports no SDK: each path maps a MemoryPromptError to its own invalid-params error.
 */

import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { MEMORY_WRITE_RULE } from '../../scripts/lib/memory-write-rule.mjs';
import { untrustedEnvelopeAround } from '../../scripts/lib/context-text-sanitize.mjs';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import { commitSessionStartMemory, sessionStartMemory } from '../hooks/memory-recall/bridge.js';
import { NOT_REVIEWED_LABEL } from '../features/memory/transition.js';
import { resolveCallDirectory, type ClientRoots } from './client-project.js';

/** The longest the start may take to read the memory. Past it the prompt goes on without memory and says so. */
const START_BUDGET_MS = 4_000;

export interface MemoryPromptContext {
  env: NodeJS.ProcessEnv;
  /** The directory the server started in: where a call runs when no client root names a project. */
  startDirectory: string;
  roots: ClientRoots;
}

export interface MemoryPromptListing {
  name: string;
  description: string;
}

/**
 * A type alias, not an interface: the SDK prompt result types carry a string index signature, which only an object type alias
 * satisfies implicitly. An interface does not, so both SDK paths would refuse it.
 */
export type MemoryPromptResult = {
  description: string;
  messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>;
};

/** A request the memory prompts refuse. The message says what is wrong in words. */
export class MemoryPromptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryPromptError';
  }
}

interface PromptDefinition {
  name: string;
  description: string;
  text(context: MemoryPromptContext): Promise<string>;
}

const SESSION_START_HEAD = [
  'Memory is on for this session. Read the memory below before you start the task.',
  'It holds approved entries only. An entry that is not approved is not shown here; when you need one, find it with recall_search and treat it as unconfirmed until the user confirms it.',
].join('\n\n');

const SESSION_END_TEXT = [
  'Before you finish, save what this session settled, with memory_save:',
  MEMORY_WRITE_RULE,
  '- One episode for the task, when it had a result worth keeping: episode_situation, episode_action, episode_outcome and episode_preemptive (what to do next time).',
  '- Each decision the user confirmed, as its own entry. Leave out guesses and findings the user has not confirmed.',
  'memory_save says whether an entry is approved. Tell the user that result; do not assume the entry is active.',
  'If this session is off-record, save nothing.',
].join('\n\n');

const PROMPTS: readonly PromptDefinition[] = [
  {
    name: 'session_start',
    description: 'Start of a session: the approved memory of the project, with the entries still waiting for approval counted.',
    text: async (context) => `${SESSION_START_HEAD}\n\n${await startMemoryText(context)}`,
  },
  {
    name: 'session_end',
    description: 'End of a session: save one episode and the decisions the user confirmed.',
    text: async () => SESSION_END_TEXT,
  },
];

/** Whether the server serves the memory prompts: OMC_MEMORY=1, the same switch as the memory tools. */
export function memoryPromptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return memorySwitch('memory', env) === true;
}

/** The `prompts/list` payload. */
export function listMemoryPrompts(): { prompts: MemoryPromptListing[] } {
  return { prompts: PROMPTS.map(({ name, description }) => ({ name, description })) };
}

/** The `prompts/get` payload for one memory prompt. Throws MemoryPromptError for an unknown name or a refused argument. */
export async function getMemoryPrompt(name: unknown, args: unknown, context: MemoryPromptContext): Promise<MemoryPromptResult> {
  const prompt = PROMPTS.find((candidate) => candidate.name === name);
  if (prompt === undefined) {
    throw new MemoryPromptError(`Unknown prompt: ${String(name)}. The memory prompts are ${PROMPTS.map((p) => p.name).join(' and ')}.`);
  }
  rejectArguments(prompt.name, args);
  const text = await prompt.text(context);
  return { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text } }] };
}

/** The prompts take no arguments: a value that is not an object, or any named argument, is refused by name. */
function rejectArguments(prompt: string, args: unknown): void {
  if (args === undefined || args === null) return;
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new MemoryPromptError(`Prompt ${prompt}: the arguments must be an object of named values, and the prompt takes none.`);
  }
  const names = Object.keys(args);
  if (names.length > 0) {
    throw new MemoryPromptError(`Prompt ${prompt} takes no arguments; unknown argument ${names.map((name) => `"${name}"`).join(', ')}.`);
  }
}

/** The memory part of the start prompt: the start module's rules and approved pages, then the waiting count. */
async function startMemoryText(context: MemoryPromptContext): Promise<string> {
  const sessionId = context.env.CLAUDE_CODE_SESSION_ID?.trim() ?? '';
  if (sessionId === '') {
    return 'The session is not known to the server, so no memory is shown here. Use recall_search to find what the project holds.';
  }
  const directory = await resolveCallDirectory(context.env, context.startDirectory, context.roots, undefined);
  if (!directory.ok) return `Memory is left out at this start: ${directory.reason}. Use recall_search.`;

  const cwd = directory.directory;
  const start = await withinBudget(sessionStartMemory({ cwd, sessionId, env: context.env }), START_BUDGET_MS);
  if (start === null) return 'Memory is left out at this start (time limit, or the memory cannot be read). Use recall_search.';

  const parts: string[] = [];
  const rules = blockText(start.blocks, 'rules');
  if (rules !== '') parts.push(`Project rules:\n${rules}`);
  const pages = blockText(start.blocks, 'pages');
  if (pages !== '') parts.push(`Approved pages:\n${untrustedEnvelopeAround(pages, 'file-content')}`);
  if (start.waitingLine !== null) parts.push(start.waitingLine);

  // An off-record session records nothing, the shown pages included.
  if (!isOffRecordEgress({ sessionId }, context.env)) commitSessionStartMemory({ cwd, sessionId, shown: start.shown });
  return parts.length > 0 ? parts.join('\n\n') : 'No approved memory applies at this start.';
}

function blockText(blocks: readonly { kind: string; text: string }[], kind: string): string {
  const text = blocks
    .filter((block) => block.kind === kind)
    .map((block) => block.text)
    .join('\n');
  return approvedLinesOf(text);
}

/**
 * The lines of a memory text that hold no unapproved item. The start module shows the not-reviewed rules too, each on a line that
 * carries NOT_REVIEWED_LABEL; a prompt never carries them, and the waiting count still tells they exist.
 */
export function approvedLinesOf(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.includes(NOT_REVIEWED_LABEL))
    .join('\n')
    .trim();
}

/** The answer of `work` when it ends within `ms`, otherwise null. The work itself is not stopped; its late answer is dropped. */
function withinBudget<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
