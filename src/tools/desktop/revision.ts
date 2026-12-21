/**
 * Revision engine for desktop observation.
 *
 * Pure logic on top of the backend snapshots: for each observation it decides whether the caller gets the full tree,
 * a diff against the last tree of the same window, or no change. Element ids follow the native identity, which is the
 * application name and the index path from the desktop. The path is a position: an id names the element at that
 * position, and an element that moves to another position gets the id of that position. A token names one element at
 * one element revision; it goes stale when the element at its position is removed or changed after the token was
 * issued. A token is issued only for an element the caller can act on (an action, or focusable or editable).
 */

import { randomBytes } from 'node:crypto';
import { DesktopError, type NativeIdentity, type WindowSnapshot } from './types.js';

/** Why an observation returned the full tree instead of a diff. */
export const RESYNC_REASONS = [
  'first_observation',
  'base_missing',
  'lineage_changed',
  'capture_incomplete',
  'diff_not_smaller',
  'replay_failed',
] as const;

export type ResyncReason = (typeof RESYNC_REASONS)[number];

/** The part of a node the caller sees and that the diff compares. */
export interface ViewNode {
  id: string;
  parent: string | null;
  role: string;
  name: string;
  /** Present and true only when the name was cut at the helper's per-node limit; the name is then a prefix. */
  nameTruncated?: boolean;
  /** Present only with nameTruncated: the digest of the whole name, which the comparison uses. */
  nameDigest?: string;
  text: string | null;
  /** Present and true only when the text was cut at the helper's per-node limit: the caller must not read it as the whole value. */
  textTruncated?: boolean;
  /** Present only with textTruncated: the digest of the whole text, which the comparison uses to see a change past the cut. */
  textDigest?: string;
  actions: string[];
  states: string[];
}

export interface ViewDiff {
  /** Ids of the whole tree in tree order after the change. */
  order: string[];
  /** Nodes that are new or whose content changed. */
  set: ViewNode[];
  /** Ids that were in the base and are gone. */
  remove: string[];
}

export interface ObservedNode extends ViewNode {
  /** Present only for nodes the caller may act on (an action, or focusable or editable), issued for the current element revision. */
  token?: string;
}

export type ObservationResult =
  | { mode: 'full'; revision: number; reason: ResyncReason; complete: boolean; nodes: ObservedNode[] }
  | { mode: 'diff'; revision: number; baseRevision: number; order: string[]; set: ObservedNode[]; remove: string[] }
  | { mode: 'no_change'; revision: number };

export interface ResolvedToken {
  window: string;
  id: string;
  identity: NativeIdentity;
  role: string;
  name: string;
  /** Digest of the whole name when the observation cut the name; the helper compares through it. */
  nameDigest?: string;
}

export interface RevisionEngineOptions {
  /** How many windows keep their last tree for diffs. The least recently observed one is dropped beyond this. */
  maxWindows?: number;
  /** Diff function. Tests replace it to check that a wrong diff is caught by the replay verification. */
  makeDiff?: (base: ViewNode[], next: ViewNode[]) => ViewDiff;
}

interface StoredNode extends ViewNode {
  identity: NativeIdentity;
  /** Window revision at which this element last changed. */
  rev: number;
}

interface StoredWindow {
  root: NativeIdentity;
  revision: number;
  nodes: StoredNode[];
}

interface TokenRecord {
  window: string;
  id: string;
  rev: number;
  identity: NativeIdentity;
  role: string;
  name: string;
}

const DEFAULT_MAX_WINDOWS = 8;

function identityKey(identity: NativeIdentity): string {
  return `${identity.owner}\n${identity.path}`;
}

function sameIdentity(a: NativeIdentity, b: NativeIdentity): boolean {
  return a.owner === b.owner && a.path === b.path;
}

function contentKey(node: ViewNode): string {
  return JSON.stringify([
    node.id,
    node.parent,
    node.role,
    node.name,
    node.nameTruncated === true,
    node.nameDigest ?? null,
    node.text,
    node.textTruncated === true,
    node.textDigest ?? null,
    node.actions,
    node.states,
  ]);
}

function pickView(node: ViewNode): ViewNode {
  return {
    id: node.id,
    parent: node.parent,
    role: node.role,
    name: node.name,
    ...(node.nameTruncated === true ? { nameTruncated: true, nameDigest: node.nameDigest } : {}),
    text: node.text,
    ...(node.textTruncated === true ? { textTruncated: true, textDigest: node.textDigest } : {}),
    actions: node.actions,
    states: node.states,
  };
}

/** An element the caller can act on: it has an action, or it is focusable or editable (set_text, focus and click need one of these). */
function isActionable(node: ViewNode): boolean {
  return node.actions.length > 0 || node.states.includes('focusable') || node.states.includes('editable');
}

/**
 * The default diff: the new order, the nodes that are new or changed, and the ids that disappeared.
 */
export function makeDiff(base: ViewNode[], next: ViewNode[]): ViewDiff {
  const before = new Map(base.map((node) => [node.id, node]));
  const after = new Set(next.map((node) => node.id));
  return {
    order: next.map((node) => node.id),
    set: next
      .filter((node) => {
        const previous = before.get(node.id);
        return previous === undefined || contentKey(previous) !== contentKey(node);
      })
      .map(pickView),
    remove: base.filter((node) => !after.has(node.id)).map((node) => node.id),
  };
}

/**
 * Applies a diff to a base tree. Returns null when the diff names an id that the base and the diff do not have.
 */
function applyDiff(base: ViewNode[], diff: ViewDiff): ViewNode[] | null {
  const byId = new Map(base.map((node) => [node.id, node]));
  for (const id of diff.remove) byId.delete(id);
  for (const node of diff.set) byId.set(node.id, node);
  const out: ViewNode[] = [];
  for (const id of diff.order) {
    const node = byId.get(id);
    if (node === undefined) return null;
    out.push(node);
  }
  return out;
}

/**
 * Replays the diff on the base and checks that the result is the full new rendering. A diff that fails this
 * check must not reach the caller.
 */
export function verifyDiff(base: ViewNode[], next: ViewNode[], diff: ViewDiff): boolean {
  const replayed = applyDiff(base, diff);
  if (replayed === null || replayed.length !== next.length) return false;
  return replayed.every((node, index) => contentKey(node) === contentKey(next[index]));
}

export class DesktopRevisionEngine {
  private readonly maxWindows: number;
  private readonly makeDiffFn: (base: ViewNode[], next: ViewNode[]) => ViewDiff;
  /** Last tree per window query, least recently observed first. */
  private readonly windows = new Map<string, StoredWindow>();
  /** Windows whose tree was dropped, so the next observation says base_missing and not first_observation. */
  private readonly lost = new Set<string>();
  /** Native identity to element id. Ids are issued in the order elements are first seen. */
  private readonly ids = new Map<string, string>();
  private readonly tokens = new Map<string, TokenRecord>();
  /** Window query to element id to token. */
  private readonly tokensByWindow = new Map<string, Map<string, string>>();

  constructor(options: RevisionEngineOptions = {}) {
    this.maxWindows = options.maxWindows ?? DEFAULT_MAX_WINDOWS;
    this.makeDiffFn = options.makeDiff ?? makeDiff;
  }

  /** Records one snapshot of a window and returns what the caller should receive. */
  observe(window: string, snapshot: WindowSnapshot): ObservationResult {
    let base = this.windows.get(window);
    if (base === undefined) {
      // A renamed window keeps its native identity: move its cache and tokens to the new title so rev checks still
      // invalidate old tokens for elements that changed after the previous observation.
      for (const [title, stored] of this.windows) {
        if (!sameIdentity(stored.root, snapshot.root)) continue;
        this.rekeyWindow(title, window);
        base = stored;
        break;
      }
    }
    const next: StoredNode[] = snapshot.nodes.map((node) => ({
      id: this.idOf(node.identity),
      parent: node.parent === null ? null : this.idOf(node.parent),
      role: node.role,
      name: node.name,
      ...(node.nameTruncated === true ? { nameTruncated: true, nameDigest: node.nameDigest } : {}),
      text: node.text ?? null,
      ...(node.textTruncated === true ? { textTruncated: true, textDigest: node.textDigest } : {}),
      actions: node.actions,
      states: node.states,
      identity: node.identity,
      rev: 0,
    }));

    if (!snapshot.complete) {
      // A partial tree is not a base for diffs: drop the old one and send the partial tree with no tokens.
      this.forget(window);
      this.lost.add(window);
      return {
        mode: 'full',
        revision: base?.revision ?? 0,
        reason: 'capture_incomplete',
        complete: false,
        nodes: next.map(pickView),
      };
    }

    if (base === undefined) {
      const reason: ResyncReason = this.lost.has(window) ? 'base_missing' : 'first_observation';
      return this.resync(window, snapshot.root, this.assignRevisions(next, undefined, 1), 1, reason);
    }

    const revision = base.revision + 1;
    if (!sameIdentity(base.root, snapshot.root)) {
      return this.resync(window, snapshot.root, this.assignRevisions(next, undefined, revision), revision, 'lineage_changed');
    }

    const stored = this.assignRevisions(next, base.nodes, revision);
    if (!this.changed(base.nodes, stored)) {
      return { mode: 'no_change', revision: base.revision };
    }

    const diff = this.makeDiffFn(base.nodes.map(pickView), stored.map(pickView));
    if (!verifyDiff(base.nodes.map(pickView), stored.map(pickView), diff)) {
      return this.resync(window, snapshot.root, stored, revision, 'replay_failed');
    }

    if (JSON.stringify(diff).length >= JSON.stringify(stored.map(pickView)).length) {
      return this.resync(window, snapshot.root, stored, revision, 'diff_not_smaller');
    }

    this.store(window, snapshot.root, stored, revision);
    const byId = new Map(stored.map((node) => [node.id, node]));
    return {
      mode: 'diff',
      revision,
      baseRevision: base.revision,
      order: diff.order,
      set: diff.set.map((node) => this.observed(window, byId.get(node.id) as StoredNode)),
      remove: diff.remove,
    };
  }

  /**
   * Resolves a token for an action. Throws element_stale when the token is unknown, its element is gone (removed, or no
   * longer at its position), or it changed after the token was issued.
   */
  resolveToken(token: string): ResolvedToken {
    const record = this.tokens.get(token);
    if (record === undefined) {
      throw new DesktopError('element_stale', 'The token is unknown or was issued for an older revision. Observe again.');
    }
    const stored = this.windows.get(record.window);
    const node = stored?.nodes.find((candidate) => candidate.id === record.id);
    if (node === undefined) {
      throw new DesktopError('element_stale', 'The element is gone (removed, or no longer at its position). Observe again.');
    }
    if (node.rev !== record.rev) {
      throw new DesktopError('element_stale', 'The element changed after the token was issued. Observe again.');
    }
    return {
      window: record.window,
      id: record.id,
      identity: node.identity,
      role: node.role,
      name: node.name,
      ...(node.nameDigest !== undefined ? { nameDigest: node.nameDigest } : {}),
    };
  }

  private idOf(identity: NativeIdentity): string {
    const key = identityKey(identity);
    let id = this.ids.get(key);
    if (id === undefined) {
      id = `b${this.ids.size + 1}`;
      this.ids.set(key, id);
    }
    return id;
  }

  /** Keeps the revision of every element whose content is unchanged, and gives the others the new revision. */
  private assignRevisions(next: StoredNode[], base: StoredNode[] | undefined, revision: number): StoredNode[] {
    const before = new Map((base ?? []).map((node) => [node.id, node]));
    return next.map((node) => {
      const previous = before.get(node.id);
      const unchanged = previous !== undefined && contentKey(previous) === contentKey(node);
      return { ...node, rev: unchanged ? previous.rev : revision };
    });
  }

  private changed(base: StoredNode[], next: StoredNode[]): boolean {
    if (base.length !== next.length) return true;
    return next.some((node, index) => node.id !== base[index].id || contentKey(node) !== contentKey(base[index]));
  }

  private resync(
    window: string,
    root: NativeIdentity,
    stored: StoredNode[],
    revision: number,
    reason: ResyncReason,
  ): ObservationResult {
    this.store(window, root, stored, revision);
    return {
      mode: 'full',
      revision,
      reason,
      complete: true,
      nodes: stored.map((node) => this.observed(window, node)),
    };
  }

  private store(window: string, root: NativeIdentity, nodes: StoredNode[], revision: number): void {
    this.windows.delete(window);
    this.windows.set(window, { root, revision, nodes });
    this.lost.delete(window);
    this.dropTokens(window, new Set(nodes.map((node) => node.id)));
    while (this.windows.size > this.maxWindows) {
      const [oldest] = this.windows.keys();
      this.forget(oldest);
      this.lost.add(oldest);
    }
  }

  /** Drops the last tree of a window and its tokens, so that the next observation starts over. */
  forget(window: string): void {
    this.windows.delete(window);
    this.dropTokens(window, new Set());
  }

  /** Moves a stored window and its tokens from an old title to a new title of the same native window. */
  private rekeyWindow(from: string, to: string): void {
    const stored = this.windows.get(from);
    if (stored !== undefined) {
      this.windows.delete(from);
      this.windows.set(to, stored);
    }
    this.lost.delete(from);
    const perWindow = this.tokensByWindow.get(from);
    if (perWindow === undefined) return;
    this.tokensByWindow.delete(from);
    this.tokensByWindow.set(to, perWindow);
    for (const token of perWindow.values()) {
      const record = this.tokens.get(token);
      if (record !== undefined) record.window = to;
    }
  }

  /** Drops the tokens of the window whose element is not in `keep`. */
  private dropTokens(window: string, keep: Set<string>): void {
    const perWindow = this.tokensByWindow.get(window);
    if (perWindow === undefined) return;
    for (const [id, token] of perWindow) {
      if (keep.has(id)) continue;
      this.tokens.delete(token);
      perWindow.delete(id);
    }
    if (perWindow.size === 0) this.tokensByWindow.delete(window);
  }

  private observed(window: string, node: StoredNode): ObservedNode {
    return isActionable(node) ? { ...pickView(node), token: this.issueToken(window, node) } : pickView(node);
  }

  /** One token per element and element revision: an element that did not change keeps its token. */
  private issueToken(window: string, node: StoredNode): string {
    let perWindow = this.tokensByWindow.get(window);
    if (perWindow === undefined) {
      perWindow = new Map();
      this.tokensByWindow.set(window, perWindow);
    }
    const current = perWindow.get(node.id);
    if (current !== undefined) {
      if (this.tokens.get(current)?.rev === node.rev) return current;
      this.tokens.delete(current);
    }
    const token = randomBytes(12).toString('base64url');
    this.tokens.set(token, {
      window,
      id: node.id,
      rev: node.rev,
      identity: node.identity,
      role: node.role,
      name: node.name,
    });
    perWindow.set(node.id, token);
    return token;
  }
}
