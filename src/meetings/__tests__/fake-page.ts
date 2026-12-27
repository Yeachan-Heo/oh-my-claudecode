import { afterEach, beforeEach, vi } from 'vitest';
import type { PageDriver } from '../browser.js';

export interface FakeElement {
  /** Present for toggles: the aria-pressed state. A click flips it. Absent means the attribute is missing. */
  pressed?: boolean;
  /** A click leaves `pressed` as it is, as a control that does not respond does. */
  stuck?: boolean;
  /** Page reads before a click shows in `pressed`. Absent or zero: at once. */
  lagReads?: number;
  /** Present in the page but not shown. */
  hidden?: boolean;
  value?: string;
  /** Runs after a click on this element; it may change the page text or the other elements. */
  onClick?: (page: FakePage) => void;
}

interface PendingChange {
  at: number;
  apply: (page: FakePage) => void;
}

/**
 * A page made of named elements (selectors are the keys) and a body text. Records what the flow did. A page changes
 * after a number of reads (`later`), never after a clock time, so a delayed change does not depend on the clock.
 */
export class FakePage implements PageDriver {
  readonly visited: string[] = [];
  readonly clicks: string[] = [];
  private reads = 0;
  private pending: PendingChange[] = [];

  constructor(
    readonly elements: Record<string, FakeElement>,
    public bodyText = '',
  ) {}

  /** Runs `apply` after `reads` more page reads; at once when zero. */
  later(reads: number, apply: (page: FakePage) => void): void {
    if (reads <= 0) apply(this);
    else this.pending.push({ at: this.reads + reads, apply });
  }

  private read(): void {
    this.reads += 1;
    const due = this.pending.filter((change) => change.at <= this.reads);
    this.pending = this.pending.filter((change) => change.at > this.reads);
    for (const change of due) change.apply(this);
  }

  private has(selector: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.elements, selector);
  }

  async goto(url: string): Promise<void> {
    this.visited.push(url);
  }

  async exists(selector: string): Promise<boolean> {
    this.read();
    return this.has(selector);
  }

  async fill(selector: string, value: string): Promise<void> {
    const element = this.elements[selector];
    if (!element) throw new Error(`no element for ${selector}`);
    element.value = value;
  }

  async pressed(selector: string): Promise<boolean | null> {
    this.read();
    return this.elements[selector]?.pressed ?? null;
  }

  async visible(selector: string): Promise<boolean> {
    this.read();
    return this.has(selector) && this.elements[selector]?.hidden !== true;
  }

  async click(selector: string): Promise<void> {
    const element = this.elements[selector];
    if (!element) throw new Error(`no element for ${selector}`);
    this.clicks.push(selector);
    if (element.pressed !== undefined && element.stuck !== true) {
      const next = !element.pressed;
      this.later(element.lagReads ?? 0, () => {
        element.pressed = next;
      });
    }
    element.onClick?.(this);
  }

  async text(): Promise<string> {
    this.read();
    return this.bodyText;
  }

  async close(): Promise<void> {}
}

const FAKE_CLOCK_STEP_MS = 100;
const FAKE_CLOCK_MAX_STEPS = 4_000;

/** Fakes timers and Date for the file, so no flow waits on the real clock. */
export function useFakeClock(): void {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** Drives a flow's timers on the fake clock until it settles, then returns its result or throws its error. */
export async function runFlow<T>(flow: Promise<T>): Promise<T> {
  let settled = false;
  const outcome = flow.then(
    (value): { value: T } => {
      settled = true;
      return { value };
    },
    (error: unknown): { error: unknown } => {
      settled = true;
      return { error };
    },
  );
  for (let step = 0; !settled && step < FAKE_CLOCK_MAX_STEPS; step++) {
    await vi.advanceTimersByTimeAsync(FAKE_CLOCK_STEP_MS);
  }
  const result = await outcome;
  if ('error' in result) throw result.error;
  return result.value;
}
