import { describe, expect, it, vi } from 'vitest';
import { openProfilePage, setToggle } from '../browser.js';
import { FakePage, runFlow, useFakeClock } from './fake-page.js';

useFakeClock();

/** What the mocked Playwright module shows: element attributes by selector, and what the profile was opened with. */
const dom = vi.hoisted(() => ({
  elements: {} as Record<string, { ariaPressed?: string; visible?: boolean }>,
  launched: undefined as undefined | { dir: string; options: unknown },
  closed: false,
}));

vi.mock('playwright', () => {
  const locator = (selector: string) => {
    const element = dom.elements[selector];
    const first = {
      getAttribute: async (name: string) => (name === 'aria-pressed' ? (element?.ariaPressed ?? null) : null),
      isVisible: async () => element?.visible ?? false,
      fill: async () => {},
      click: async () => {},
    };
    return {
      count: async () => (element ? 1 : 0),
      first: () => first,
    };
  };
  const page = {
    locator,
    goto: async () => {},
    innerText: async () => '',
  };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    close: async () => {
      dom.closed = true;
    },
  };
  return {
    chromium: {
      launchPersistentContext: async (dir: string, options: unknown) => {
        dom.launched = { dir, options };
        return context;
      },
    },
  };
});

describe('openProfilePage', () => {
  it('opens the profile in a visible persistent context', async () => {
    const driver = await openProfilePage('/profiles/bot');
    expect(dom.launched).toEqual({ dir: '/profiles/bot', options: { headless: false } });
    await driver.close();
    expect(dom.closed).toBe(true);
  });

  it('reports whether an element is on the page', async () => {
    dom.elements = { '#present': {} };
    const driver = await openProfilePage('/profiles/bot');
    expect(await driver.exists('#present')).toBe(true);
    expect(await driver.exists('#absent')).toBe(false);
  });

  it('maps aria-pressed to true, false, and null when the attribute is missing', async () => {
    dom.elements = {
      '#on': { ariaPressed: 'true' },
      '#off': { ariaPressed: 'false' },
      '#plain': {},
    };
    const driver = await openProfilePage('/profiles/bot');
    expect(await driver.pressed('#on')).toBe(true);
    expect(await driver.pressed('#off')).toBe(false);
    expect(await driver.pressed('#plain')).toBeNull();
  });

  it('tells a shown element from a hidden one', async () => {
    dom.elements = { '#shown': { visible: true }, '#hidden': { visible: false } };
    const driver = await openProfilePage('/profiles/bot');
    expect(await driver.visible('#shown')).toBe(true);
    expect(await driver.visible('#hidden')).toBe(false);
  });

  it('says how to install playwright when the package is missing', async () => {
    vi.resetModules();
    vi.doMock('playwright', () => {
      throw new Error("Cannot find package 'playwright'");
    });
    const { openProfilePage: openMissing } = await import('../browser.js');
    await expect(openMissing('/profiles/bot')).rejects.toThrow(/playwright is not installed/);
    vi.doUnmock('playwright');
  });
});

describe('setToggle', () => {
  it('waits for a state the page shows a few reads after the click', async () => {
    const page = new FakePage({ cam: { pressed: true, lagReads: 3 } });
    await runFlow(setToggle(page, 'camera', { selector: 'cam', pressedWhenOn: true }, false));
    expect(page.clicks).toEqual(['cam']);
    expect(page.elements.cam.pressed).toBe(false);
  });

  it('reports a control whose click does not change the state', async () => {
    const page = new FakePage({ cam: { pressed: true, stuck: true } });
    await expect(runFlow(setToggle(page, 'camera', { selector: 'cam', pressedWhenOn: true }, false))).rejects.toThrow(
      /camera did not change/,
    );
    expect(page.clicks).toEqual(['cam']);
  });

  it('waits for a control the page draws after the page loads', async () => {
    const page = new FakePage({});
    page.later(3, (p) => {
      p.elements.cam = { pressed: true };
    });
    await runFlow(setToggle(page, 'camera', { selector: 'cam', pressedWhenOn: true }, false));
    expect(page.clicks).toEqual(['cam']);
    expect(page.elements.cam.pressed).toBe(false);
  });
});
