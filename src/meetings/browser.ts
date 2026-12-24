/**
 * The browser that meetings are joined in: a Playwright persistent context on a profile directory, so the profile keeps
 * the login of the account it belongs to. `playwright` is not part of the default install and loads only when a browser opens.
 */

import { chmodSync, mkdirSync } from 'fs';

/** The browser profile holds logins, so its directory is owner only. */
const PROFILE_DIR_MODE = 0o700;

/** What a join flow needs from a page. The Playwright driver and the test fakes both implement it. */
export interface PageDriver {
  goto(url: string): Promise<void>;
  /** Whether an element matches the selector now. */
  exists(selector: string): Promise<boolean>;
  fill(selector: string, value: string): Promise<void>;
  /** The element's aria-pressed: true or false, or null when the element has no aria-pressed attribute. */
  pressed(selector: string): Promise<boolean | null>;
  /** Whether the element is on the page and shown. A present but hidden element is not visible. */
  visible(selector: string): Promise<boolean>;
  click(selector: string): Promise<void>;
  /** The visible text of the page. */
  text(): Promise<string>;
  close(): Promise<void>;
}

/** A button that switches something on or off. `pressedWhenOn` is the aria-pressed value while the thing is on. */
export interface Toggle {
  selector: string;
  pressedWhenOn: boolean;
}

/** How long a join waits for the page to draw its controls. Client-rendered pages draw them after the page loads. */
export const PAGE_READY_TIMEOUT_MS = 30_000;
/** Interval between reads while a join waits for the page or for the join to settle. */
export const POLL_MS = 500;
/** How long a join waits after the click for the join to settle. */
export const JOIN_CONFIRM_TIMEOUT_MS = 20_000;
/**
 * Polls in a row with the join button gone and no admission or blocking state before the join counts as done. About six
 * seconds at POLL_MS, so a lobby that shows a few seconds after the click is still read.
 */
export const JOIN_SETTLE_POLLS = 12;
const PRESSED_POLLS = 5;
const PRESSED_POLL_MS = 200;

/** Resolves after `ms` on the timer. The flows wait through this, so tests drive it with a fake clock. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Checks `ready` now and then every POLL_MS until it returns true or `timeoutMs` has passed. Returns whether it became true. */
export async function pollUntil(ready: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ready()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
}

/** Whether the element shows on the page within PAGE_READY_TIMEOUT_MS. A control the page draws late is waited for. */
export function waitForControl(driver: PageDriver, selector: string): Promise<boolean> {
  return pollUntil(() => driver.exists(selector), PAGE_READY_TIMEOUT_MS);
}

/** One read of a toggle: true when it is on, false when off, null when the page does not say. */
export async function readToggle(driver: PageDriver, toggle: Toggle): Promise<boolean | null> {
  const pressed = await driver.pressed(toggle.selector);
  return pressed === null ? null : pressed === toggle.pressedWhenOn;
}

/**
 * Reads a toggle after a click, polling briefly while the page has not shown the new state yet. Returns as soon as the
 * state is `on`, otherwise the last read.
 */
export async function awaitToggle(driver: PageDriver, toggle: Toggle, on: boolean): Promise<boolean | null> {
  let state: boolean | null = null;
  for (let poll = 0; poll < PRESSED_POLLS; poll++) {
    state = await readToggle(driver, toggle);
    if (state === on) return state;
    await sleep(PRESSED_POLL_MS);
  }
  return state;
}

/**
 * Sets a toggle to `on` with one click at most, and checks the result. A missing control, a state the page does not
 * show, or a click that does not change the state is an error: the flow does not go on with the wrong setting.
 */
export async function setToggle(driver: PageDriver, name: string, toggle: Toggle, on: boolean): Promise<void> {
  if (!(await waitForControl(driver, toggle.selector))) throw new Error(`${name} control not found`);
  const before = await readToggle(driver, toggle);
  if (before === null) throw new Error(`${name} state is not readable`);
  if (before === on) return;
  await driver.click(toggle.selector);
  const after = await awaitToggle(driver, toggle, on);
  if (after === null) throw new Error(`${name} state is not readable`);
  if (after !== on) throw new Error(`${name} did not change`);
}

/** Opens the profile's browser window and returns its first page. Visible: a meeting needs the person to see it. */
export async function openProfilePage(profileDir: string): Promise<PageDriver> {
  let playwright: typeof import('playwright');
  try {
    playwright = await import('playwright');
  } catch (error) {
    throw new Error(
      `playwright is not installed (not part of the default install): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  mkdirSync(profileDir, { recursive: true, mode: PROFILE_DIR_MODE });
  chmodSync(profileDir, PROFILE_DIR_MODE);
  const context = await playwright.chromium.launchPersistentContext(profileDir, { headless: false });
  const page = context.pages()[0] ?? (await context.newPage());
  return {
    goto: async (url) => {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    },
    exists: async (selector) => (await page.locator(selector).count()) > 0,
    fill: async (selector, value) => {
      await page.locator(selector).first().fill(value);
    },
    pressed: async (selector) => {
      const value = await page.locator(selector).first().getAttribute('aria-pressed');
      return value === null ? null : value === 'true';
    },
    visible: async (selector) => page.locator(selector).first().isVisible(),
    click: async (selector) => {
      await page.locator(selector).first().click();
    },
    text: async () => page.locator('body').innerText(),
    close: async () => {
      await context.close();
    },
  };
}
