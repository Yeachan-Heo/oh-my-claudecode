import { z } from 'zod';

/**
 * Verify Tree: one file per state machine. Each node is a transition with one owner
 * (`<file>#<function>`) and the evidence that decides it. Evidence is a named test or an
 * explicit not_applicable reason. The idea and the node format follow the Verify Tree RFC of
 * loopx (Apache-2.0): docs/architecture/rfcs/verify-tree-v0.md.
 */

const OWNER = /^[^#\s]+#[A-Za-z_$][\w$]*$/;

function hasTestName(ref: string): boolean {
  const at = ref.indexOf('::');
  return at > 0 && at + 2 < ref.length;
}

const StateName = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

const Evidence = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('test'),
    ref: z.string().refine(hasTestName, 'ref must be "<file>::<test name>"'),
  }).strict(),
  z.object({
    type: z.literal('not_applicable'),
    reason: z.string().trim().min(1),
  }).strict(),
]);

const Node = z.object({
  id: z.string().min(1),
  from: StateName,
  to: StateName,
  owner: z.string().regex(OWNER, 'owner must be "<file>#<function>"'),
  evidence: z.array(Evidence).min(1),
  note: z.string().min(1).optional(),
}).strict();

const Tree = z.object({
  version: z.literal(1),
  root: z.string().min(1),
  nodes: z.array(Node).min(1),
}).strict();

export type VerifyTreeEvidence = z.infer<typeof Evidence>;
export type VerifyTreeNode = z.infer<typeof Node>;
export type VerifyTree = z.infer<typeof Tree>;

export type VerifyTreeErrorCode = 'invalid_tree' | 'one_owner_per_transition';

export class VerifyTreeError extends Error {
  readonly code: VerifyTreeErrorCode;

  constructor(code: VerifyTreeErrorCode, message: string) {
    super(message);
    this.name = 'VerifyTreeError';
    this.code = code;
  }
}

/** A node whose owner is a list: a transition must have exactly one owner. */
function findMultiOwnerNode(input: unknown): object | undefined {
  if (typeof input !== 'object' || input === null || !('nodes' in input) || !Array.isArray(input.nodes)) return undefined;
  for (const node of input.nodes as unknown[]) {
    if (typeof node === 'object' && node !== null && 'owner' in node && Array.isArray(node.owner)) return node;
  }
  return undefined;
}

/** Validates a parsed Verify Tree file. Throws VerifyTreeError with a stable code. */
export function parseVerifyTree(input: unknown): VerifyTree {
  if (findMultiOwnerNode(input) !== undefined) {
    throw new VerifyTreeError('one_owner_per_transition', 'a node lists several owners; a transition has exactly one owner');
  }
  const parsed = Tree.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new VerifyTreeError('invalid_tree', detail);
  }
  const ids = new Set<string>();
  for (const node of parsed.data.nodes) {
    if (ids.has(node.id)) throw new VerifyTreeError('invalid_tree', `duplicate node id ${node.id}`);
    ids.add(node.id);
  }
  return parsed.data;
}

/** Splits a `<file>::<test name>` reference at its first separator. */
export function splitTestRef(ref: string): { file: string; name: string } {
  const at = ref.indexOf('::');
  return { file: ref.slice(0, at), name: ref.slice(at + 2) };
}
