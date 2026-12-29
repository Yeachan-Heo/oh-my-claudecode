/**
 * The browser that meetings are joined in: a Playwright persistent context on a profile directory, so the profile keeps
 * the login of the account it belongs to. `playwright` is not part of the default install and loads only when a browser opens.
 */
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
export declare const PAGE_READY_TIMEOUT_MS = 30000;
/** Interval between reads while a join waits for the page or for the join to settle. */
export declare const POLL_MS = 500;
/** How long a join waits after the click for the join to settle. */
export declare const JOIN_CONFIRM_TIMEOUT_MS = 20000;
/**
 * Polls in a row with the join button gone and no admission or blocking state before the join counts as done. About six
 * seconds at POLL_MS, so a lobby that shows a few seconds after the click is still read.
 */
export declare const JOIN_SETTLE_POLLS = 12;
/** Resolves after `ms` on the timer. The flows wait through this, so tests drive it with a fake clock. */
export declare function sleep(ms: number): Promise<void>;
/** Checks `ready` now and then every POLL_MS until it returns true or `timeoutMs` has passed. Returns whether it became true. */
export declare function pollUntil(ready: () => Promise<boolean>, timeoutMs: number): Promise<boolean>;
/** Whether the element shows on the page within PAGE_READY_TIMEOUT_MS. A control the page draws late is waited for. */
export declare function waitForControl(driver: PageDriver, selector: string): Promise<boolean>;
/** One read of a toggle: true when it is on, false when off, null when the page does not say. */
export declare function readToggle(driver: PageDriver, toggle: Toggle): Promise<boolean | null>;
/**
 * Reads a toggle after a click, polling briefly while the page has not shown the new state yet. Returns as soon as the
 * state is `on`, otherwise the last read.
 */
export declare function awaitToggle(driver: PageDriver, toggle: Toggle, on: boolean): Promise<boolean | null>;
/**
 * Sets a toggle to `on` with one click at most, and checks the result. A missing control, a state the page does not
 * show, or a click that does not change the state is an error: the flow does not go on with the wrong setting.
 */
export declare function setToggle(driver: PageDriver, name: string, toggle: Toggle, on: boolean): Promise<void>;
/** Opens the profile's browser window and returns its first page. Visible: a meeting needs the person to see it. */
export declare function openProfilePage(profileDir: string): Promise<PageDriver>;
