import { splitTestRef, type VerifyTree } from './schema.js';

export type Verdict = 'passed' | 'failed' | 'evidence_unavailable' | 'not_applicable';

/** The part of a vitest JSON report (`--reporter=json`) that the check reads. */
export interface VitestReport {
  testResults?: Array<{
    name?: string;
    status?: string;
    assertionResults?: Array<{ title?: string; fullName?: string; status?: string }>;
  }>;
}

export interface LeafResult {
  /** The test reference, or `not applicable: <reason>`. */
  label: string;
  verdict: Verdict;
}

export interface NodeResult {
  id: string;
  from: string;
  to: string;
  owner: string;
  verdict: Verdict;
  leaves: LeafResult[];
}

export interface TreeResult {
  root: string;
  verdict: Verdict;
  nodes: NodeResult[];
}

/** A confirmed failure outranks missing evidence, which outranks passing evidence; inapplicable evidence counts only alone. */
const PRECEDENCE: readonly Verdict[] = ['failed', 'evidence_unavailable', 'passed', 'not_applicable'];

export function combine(verdicts: readonly Verdict[]): Verdict {
  return PRECEDENCE.find((verdict) => verdicts.includes(verdict)) ?? 'not_applicable';
}

function testVerdict(ref: string, report: VitestReport | undefined): Verdict {
  if (!report) return 'evidence_unavailable';
  const { file, name } = splitTestRef(ref);
  const statuses: string[] = [];
  let suiteFailed = false;
  for (const suite of report.testResults ?? []) {
    const path = (suite.name ?? '').replace(/\\/g, '/');
    if (path !== file && !path.endsWith(`/${file}`)) continue;
    const assertions = suite.assertionResults ?? [];
    // The file's status alone does not decide: a file with a failed test is judged by the named test.
    if (suite.status === 'failed' && !assertions.some((assertion) => assertion.status === 'failed')) suiteFailed = true;
    for (const assertion of assertions) {
      if (assertion.fullName === name || assertion.title === name) statuses.push(assertion.status ?? '');
    }
  }
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('passed')) return 'passed';
  // A file that failed before its tests ran (an import error, say) reports no failed assertion, and none for the named test.
  if (suiteFailed) return 'failed';
  return 'evidence_unavailable';
}

function stateLabel(state: string | string[]): string {
  return Array.isArray(state) ? state.join('|') : state;
}

/** Judges every node of a tree against a test report. Without a report, every test is unavailable. */
export function evaluateTree(tree: VerifyTree, report?: VitestReport): TreeResult {
  const nodes = tree.nodes.map((node): NodeResult => {
    const leaves = node.evidence.map((leaf): LeafResult => (leaf.type === 'test'
      ? { label: leaf.ref, verdict: testVerdict(leaf.ref, report) }
      : { label: `not applicable: ${leaf.reason}`, verdict: 'not_applicable' }));
    return {
      id: node.id,
      from: stateLabel(node.from),
      to: stateLabel(node.to),
      owner: node.owner,
      verdict: combine(leaves.map((leaf) => leaf.verdict)),
      leaves,
    };
  });
  return { root: tree.root, verdict: combine(nodes.map((node) => node.verdict)), nodes };
}

/** 1 when a transition failed; 3 with `strict` when evidence is unavailable; otherwise 0. */
export function exitCodeFor(result: TreeResult, strict: boolean): number {
  const verdicts = result.nodes.map((node) => node.verdict);
  if (verdicts.includes('failed')) return 1;
  if (strict && verdicts.includes('evidence_unavailable')) return 3;
  return 0;
}
