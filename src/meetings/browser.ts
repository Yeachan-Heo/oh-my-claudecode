/**
 * The browser that meetings are joined in: a Playwright persistent context on a profile directory, so the profile keeps
 * the login of the account it belongs to. `playwright` is an optional dependency and loads only when a browser opens.
 */

/** What a join flow needs from a page. The Playwright driver and the test fakes both implement it. */
export interface PageDriver {
  goto(url: string): Promise<void>;
  /** Whether an element matches the selector now. */
  exists(selector: string): Promise<boolean>;
  fill(selector: string, value: string): Promise<void>;
  /** Whether the element's aria-pressed is "true". */
  pressed(selector: string): Promise<boolean>;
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

/**
 * Sets a toggle to `on` with one click at most, and checks the result. A missing control or a click that does not
 * change the state is an error: the flow does not go on with the wrong setting.
 */
export async function setToggle(driver: PageDriver, name: string, toggle: Toggle, on: boolean): Promise<void> {
  if (!(await driver.exists(toggle.selector))) throw new Error(`${name} control not found`);
  const isOn = async (): Promise<boolean> => (await driver.pressed(toggle.selector)) === toggle.pressedWhenOn;
  if ((await isOn()) === on) return;
  await driver.click(toggle.selector);
  if ((await isOn()) !== on) throw new Error(`${name} did not change`);
}

/** Opens the profile's browser window and returns its first page. Visible: a meeting needs the person to see it. */
export async function openProfilePage(profileDir: string): Promise<PageDriver> {
  let playwright: typeof import('playwright');
  try {
    playwright = await import('playwright');
  } catch (error) {
    throw new Error(
      `playwright is not installed (optional dependency): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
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
    pressed: async (selector) => (await page.locator(selector).first().getAttribute('aria-pressed')) === 'true',
    click: async (selector) => {
      await page.locator(selector).first().click();
    },
    text: async () => page.locator('body').innerText(),
    close: async () => {
      await context.close();
    },
  };
}
