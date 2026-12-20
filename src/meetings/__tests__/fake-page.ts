import type { PageDriver } from '../browser.js';

export interface FakeElement {
  /** Present for toggles: the aria-pressed state. A click flips it. Absent means the attribute is missing. */
  pressed?: boolean;
  /** Present in the page but not shown. */
  hidden?: boolean;
  value?: string;
  /** Runs after a click on this element; it may change the page text or the other elements. */
  onClick?: (page: FakePage) => void;
}

/** A page made of named elements (selectors are the keys) and a body text. Records what the flow did. */
export class FakePage implements PageDriver {
  readonly visited: string[] = [];
  readonly clicks: string[] = [];

  constructor(
    readonly elements: Record<string, FakeElement>,
    public bodyText = '',
  ) {}

  async goto(url: string): Promise<void> {
    this.visited.push(url);
  }

  async exists(selector: string): Promise<boolean> {
    return Object.prototype.hasOwnProperty.call(this.elements, selector);
  }

  async fill(selector: string, value: string): Promise<void> {
    const element = this.elements[selector];
    if (!element) throw new Error(`no element for ${selector}`);
    element.value = value;
  }

  async pressed(selector: string): Promise<boolean | null> {
    return this.elements[selector]?.pressed ?? null;
  }

  async visible(selector: string): Promise<boolean> {
    return (await this.exists(selector)) && this.elements[selector]?.hidden !== true;
  }

  async click(selector: string): Promise<void> {
    const element = this.elements[selector];
    if (!element) throw new Error(`no element for ${selector}`);
    this.clicks.push(selector);
    if (element.pressed !== undefined) element.pressed = !element.pressed;
    element.onClick?.(this);
  }

  async text(): Promise<string> {
    return this.bodyText;
  }

  async close(): Promise<void> {}
}
