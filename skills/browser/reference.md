# Browser reference

Setup, config, Firefox and own-Chrome details for `SKILL.md`. Load this file when a step needs them.

## Setup

The launcher looks for Chrome, Brave, Edge, Chromium or Chrome Canary on PATH and in install folders, then, on Linux only, in the Playwright browser cache (`$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright`); Opera last. On macOS and Windows a Playwright browser is used only when `PLAYWRIGHT_BROWSERS_PATH` names its folder as an absolute path; a relative value or `0` is an error. Set `CHROME_PATH` to a browser executable to choose one. It refuses a managed profile whose data dir is, lies in or contains a personal browser profile (Chrome, Chromium, Edge, Brave, Opera), also through a symlink. On Windows `enable` and `disable` run `claude.exe` or the npm `claude.cmd` shim from PATH. The launcher needs Node.js 22 or newer and no npm package; on an older Node.js `enable` and `run` refuse and `doctor` reports it. `doctor --deep` also needs `@modelcontextprotocol/sdk`.

## Profiles

Profiles live under `browser.profiles`. There are two config files:

- The user config `claude-omc/config.jsonc` under the user config directory (`$XDG_CONFIG_HOME`, else `~/.config`; `%APPDATA%` on Windows). Every option is allowed here.
- The project file `.claude/omc.jsonc`. A cloned repository controls this file, so it may only add managed profiles and set `browser`, `driver`, `headless`, `allowedOrigins` and `dialogPolicy` (not `auto_accept`). It cannot declare `mode: "attach"`, a `cdpUrl`, `storageState`, `executablePath`, or `dialogPolicy: "auto_accept"`. A profile of the user config with the same name replaces the project one.

Profile options:

- `browser`: `"chrome"` (default) or `"firefox"`, see Firefox below.
- `driver`: `"native"` (default) or `"playwright"`, see Drivers in [SKILL.md](SKILL.md). The native driver drives an installed browser and needs no Playwright package. Google officially supports only Chrome and Chrome for Testing. Edge, Brave, Chromium and Opera may work with the native driver; when one does not, set `"driver": "playwright"`. Set `"driver": "playwright"` to force Playwright.
- `mode: "managed"` (default, Chrome only): the launcher starts Chrome with its own data directory and a DevTools port from 18800 to 18899. Chrome stops when the last Claude Code session using it ends.
- `mode: "attach"` with `cdpUrl` (user config only): connect to a browser that is already running. `cdpUrl` may be an `http://host:port` base, a `ws://host:port/devtools/browser/...` WebSocket, or a bare `ws://host:port` root. A `cdpUrl` may carry a query token, read literally from the user config: keep it out of git. Diagnostics mask token-like query values and userinfo.
- `headless`, `allowedOrigins`, `storageState`, `dialogPolicy` (`must_respond` by default, `auto_dismiss`, `auto_accept`). `auto_accept` is refused for `mode: "attach"`.
- `executablePath` (user config only): the browser this profile starts, in place of the one the search finds; it replaces `CHROME_PATH` for this profile. Not allowed with `browser: "firefox"` and `driver: "playwright"`: Playwright MCP runs its own Firefox build.

All repositories share a profile's managed Chrome; its state is in `~/.omc/browser/.state`. Logins stay in the data directory of their profile name, so a profile with another name does not carry them over.

## Firefox

Declare `{"browser": "firefox"}` for a profile. With the native driver it runs the Firefox installed on the machine: found on PATH, in `/Applications/Firefox.app`, in Program Files, or at `executablePath`. Logins are kept in `~/.omc/browser/<name>`. When the Firefox stops, persistent cookies and `localStorage` stay, but session cookies are gone: a login that depends on a session cookie has to be repeated. A Firefox from Snap (the default on Ubuntu) cannot read `~/.omc`, so `run` and `doctor` refuse it: install Firefox from the Mozilla deb package or from mozilla.org, or set `"driver": "playwright"`.

All sessions of a Firefox profile share one Firefox and its logins. A session does not get a copy of the profile: the first session to start runs the Firefox, and each later session connects to the same Firefox on its own Marionette port. Ending a session closes only the tabs of that session.

The Firefox starts with the first tool call of a session and stops 60 s after the last session ends. Before it stops, the hub checks for user tabs: a tab that the user opened and that no agent owns keeps the Firefox running, and the check repeats every 5 s until that tab is closed. The hub itself stops with the Firefox. The state and log files are in `~/.omc/browser/.state`: `<name>.firefox-hub.log` holds the hub's output and is cleared when the hub starts.

With `headless: true` the Firefox has no window. A Firefox that is already running with another `headless` value is used as it is, and the session gets a warning. Firefox is started with no extensions installed by OMC, and its download folder is not changed. All sessions share that folder, so the `set_download_behavior` tool is refused; `list_downloads` works.

When the hub stops unexpectedly, `firefox-mcp` reconnects by itself, with no restart of the session. When the Firefox itself stops, the next tool call starts it again, and the tabs it held are gone. In a window-based profile (`headless: false`), the tabs of an agent that a crashed hub left open stay open and become user tabs, which the user closes. Without a window (`headless: true`) those tabs are closed.

`mode: "attach"` and a `dialogPolicy` other than `must_respond` are refused for Firefox.

`@mozilla/firefox-mcp` is pinned to version 0.11.2. Its geckodriver comes from the npm package `geckodriver`, which is a wrapper. The wrapper checks the cache folder for the program first and downloads it only when the program is missing (`dist/install.js:23`, `dist/cli.js:5`), so a run with the program in the cache needs no network. A first run, or a run after the cache is emptied, needs GitHub: without network the start of the Firefox fails and the session reports it.

Windows and macOS: this is not tested. The window mode was tested on Linux only, under a virtual display; focus and Wayland are not tested. It is not checked that `MarionetteActivePort` is created on Windows and macOS, or that the path of `moz:profile` there matches Linux. It is not checked whether the hub and the Firefox survive a close of Claude Code on Windows. On Windows and macOS another user of the same computer can connect to the Marionette port of an agent while that agent has no active session, and then work in the agent's tabs with the shared logins.

With `driver: "playwright"` the Firefox is Playwright's own build, and only `headless`, `allowedOrigins` and `storageState` apply. Install that build once: `npx @playwright/mcp@0.0.88 install-browser firefox`. A Firefox you installed yourself does not work: Playwright relies on patches in its build. Each session starts its own Firefox in memory and saves nothing, so `storageState` (a Playwright storage-state file) is the way to start logged in. `doctor` checks for a `firefox-<number>` folder in the Playwright cache.

## Your own Chrome

To attach to a browser you started yourself, start it with its own data directory, not your everyday profile:

```
chrome --remote-debugging-port=9222 --user-data-dir=/path/to/separate/dir
```

Then declare `{"mode": "attach", "cdpUrl": "http://127.0.0.1:9222"}` for a profile in the user config. Recent Chrome versions refuse remote debugging on the default data directory. The dialog guard watches every tab of an attached browser, not only this agent's. Any dialog in your tabs is answered by the guard: under `must_respond` it is rejected after 300 seconds if nobody answers it, and `auto_dismiss` cancels it at once.

## Windows of a native Chrome session

Each native Chrome session opens its own window at start and closes its pages and that window at its end. `new_page` opens its page in that window and moves it to the URL. A cancelled `new_page` closes its page at once: the server answers no cancelled call, so the relay does not wait for it. The page of a fallback that is cancelled, or whose client leaves before the answer, stays open, because the relay cannot tell it from a page of the user. A call the client cancels after its answer has reached it leaves its page open. In a browser the skill started, popups opened from the session's pages close with the session; in an attached browser they stay open. A page that a fallback `new_page` opened outside the window is closed at the end only when it is certain to be the session's. All sessions of one Chrome profile share one Chrome. A playwright-driver session shares the tabs of the others. Pages opened with `isolatedContext`, and pages `new_page` opens when the window cannot take them, are not in that window and not in the `list_pages` footer. A window the user closes is opened again on the next `new_page`.

Page guard: `OMC_BROWSER_PAGE_GUARD=1` (off by default; native Chrome only, Firefox and playwright-driver sessions are not changed). With it on, every action (any tool that is not a read) is checked before it runs, and an action on a page this session did not open is refused: nothing reaches the server, and the refusal says what to do. Reads (`list_pages`, snapshots, screenshots, console and network reads, `wait_for`) and `new_page` work on any page. A page is the session's when the session opened it: a page `new_page` opened in the session's window, a page opened with `isolatedContext`, or a page that a page of the session opened, for example by a link or a popup. A tab a person opens by hand in the session's window is foreign, unless a link in one of the session's pages opened it. An action without a page number is refused, and so is one whose page cannot be checked: call `list_pages` and try again. Without the variable the relay does not check actions, and the instruction in `SKILL.md` to stay on the session's own pages is the only limit.

## Page snapshots

Switch: `OMC_BROWSER_SNAPSHOT_DELTA=1` (default `0`; see the variable in `docs/REFERENCE.md`). It applies to native Chrome profiles only; other profiles and Firefox are not changed. `take_snapshot` lists `full` in its schema only while the switch is on.

What a read gives, per page and per view (`verbose` or not):

- The first read of a page gives the whole tree, numbered `Snapshot #<k> of page <id>.`
- A later read gives a header `changed since snapshot #<j> (- removed, + added)` and one list of the changes in page order: `-` lines for the nodes that went, `+` lines for the nodes that came. Above each change come its ancestors, from the tree the change comes from, so that a change stands under its own parent: an unchanged ancestor with two spaces in place of a sign, a changed ancestor (a `-` or `+` line) repeated with its sign. An ancestor is written again when the changes have left its branch and come back to it.
- A tree the same as the last one gives `No change on page <id> since snapshot #<k>.`
- The whole tree comes again when `full: true` is asked, when the address differs or is missing, when the comparison would be too large, or when the changed lines are at least half the bytes of the tree. A section of unknown shape is sent unchanged and the page's memory is dropped. `close_page` drops the memory of its page.
- A node is the same node in two snapshots when its text is equal and its parent has the same uid: the uid, the depth and the rest of its line. A node that moves under another parent is a `-` line where it was and a `+` line where it is. A uid on a `-` line and on a `+` line means the node moved or changed: the element still exists.
- A read that the client cancels is not kept: its answer is not the base of the next read.

Uids: the relay does not check them. It passes them to the server unchanged; the only argument it changes is `full`, which the server does not accept. chrome-devtools-mcp 1.17.0 keeps the uid of a node that stays on the page and gives a new uid to a node that appears. A uid whose element is gone is refused by the server, so take a new snapshot with `take_snapshot` and use the uids it gives. After a compaction, or in another agent, use `take_snapshot` with `full: true` first: the reader may not have seen the page.

## Effects of an action

Switch: `OMC_BROWSER_EFFECTS=1` (default `0`; see the variable in `docs/REFERENCE.md`). Native Chrome profile only; other profiles and Firefox are not changed. With it on, the reply to an action on a page the session opened can end with an `Effects:` list, one `- ` line per event, in the order the events happened, for what the pages did between the start and the end of that action. A page counts as opened by the session when `new_page` of the session returned it, and, with `OMC_BROWSER_PAGE_GUARD=1`, also when an action reached a page of the session's window. An action on any other page, and a tool call without a `pageId`, get no list. A line whose address or words the reply already has outside its snapshot is left out. The effects are read 100 ms after the reply, so a slow page can show them late. The lines are: `Now at <url>` for the last main-frame navigation of the page the action began on; `Opened a new page: <url> (list_pages shows its number)` for a page opened by that page or by a page it opened, with the address of its last navigation or, failing that, the address in the target list, which is read for at most 1 second, and `Opened a new page (list_pages shows its address)` when that address is empty or `about:blank`; `Download started: <suggested file name>`; `Load failed: <url>` for a frame that could not load; and `Console error: <text>` for an error that a page the session owns logged, or for an uncaught exception, cut to 200 characters. At most three console errors are listed, then `<n> more console errors: see list_console_messages`. Addresses are redacted as in the other browser tools. Console messages from before the action are left out, because the page replays them. Pages outside the action, including tabs a person opens, give no line. With no event the reply gets no `Effects:` list, and without the switch the reply is unchanged.
