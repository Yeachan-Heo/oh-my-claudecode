# Browser reference

Setup, config, Firefox and own-Chrome details for `SKILL.md`. Load this file when a step needs them.

## Setup

The launcher looks for Chrome, Brave, Edge, Chromium or Chrome Canary on PATH and in install folders, then, on Linux only, in the Playwright browser cache (`$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright`); Opera last. On macOS and Windows a Playwright browser is used only when `PLAYWRIGHT_BROWSERS_PATH` names its folder as an absolute path; a relative value or `0` is an error. Set `CHROME_PATH` to a browser executable to choose one. It refuses a managed profile whose data dir is, lies in or contains a personal browser profile (Chrome, Chromium, Edge, Brave, Opera), also through a symlink. On Windows `enable` and `disable` run `claude.exe` or the npm `claude.cmd` shim from PATH.

## Profiles

Profiles live under `browser.profiles`. There are two config files:

- The user config `claude-omc/config.jsonc` under the user config directory (`$XDG_CONFIG_HOME`, else `~/.config`; `%APPDATA%` on Windows). Every option is allowed here.
- The project file `.claude/omc.jsonc`. A cloned repository controls this file, so it may only add managed profiles and set `browser`, `driver`, `headless`, `allowedOrigins` and `dialogPolicy` (not `auto_accept`). It cannot declare `mode: "attach"`, a `cdpUrl`, `storageState`, `executablePath`, or `dialogPolicy: "auto_accept"`. A profile of the user config with the same name replaces the project one.

Profile options:

- `browser`: `"chrome"` (default) or `"firefox"`, see Firefox below.
- `driver`: `"native"` (default) or `"playwright"`, see Drivers in [SKILL.md](SKILL.md).
- `mode: "managed"` (default, Chrome only): the launcher starts Chrome with its own data directory and a DevTools port from 18800 to 18899. Chrome stops when the last Claude Code session using it ends.
- `mode: "attach"` with `cdpUrl` (user config only): connect to a browser that is already running. `cdpUrl` may be an `http://host:port` base, a `ws://host:port/devtools/browser/...` WebSocket, or a bare `ws://host:port` root.
- `headless`, `allowedOrigins`, `storageState`, `dialogPolicy` (`must_respond` by default, `auto_dismiss`, `auto_accept`). `auto_accept` is refused for `mode: "attach"`.
- `executablePath` (user config only): the browser this profile starts, in place of the one the search finds; it replaces `CHROME_PATH` for this profile. Not allowed with `browser: "firefox"` and `driver: "playwright"`: Playwright MCP runs its own Firefox build.

## Firefox

Declare `{"browser": "firefox"}` for a profile. With the native driver it runs the Firefox installed on the machine: found on PATH, in `/Applications/Firefox.app`, in Program Files, or at `executablePath`. Logins are kept in `~/.omc/browser/<name>`. A Firefox from Snap (the default on Ubuntu) cannot read `~/.omc`, so `run` and `doctor` refuse it: install Firefox from the Mozilla deb package or from mozilla.org, or set `"driver": "playwright"`.

The first session of a profile runs on that data dir. A session that starts while another one holds it runs on a copy of the data dir, logins included, under `~/.omc/browser/<name>.sessions/<pid>`. The copy is removed when its session ends, so what a later session saves is discarded; the profile keeps what the first session saved. `mode: "attach"` and a `dialogPolicy` other than `must_respond` are refused for Firefox.

With `driver: "playwright"` the Firefox is Playwright's own build, and only `headless`, `allowedOrigins` and `storageState` apply. Install that build once: `npx @playwright/mcp@0.0.88 install-browser firefox`. A Firefox you installed yourself does not work: Playwright relies on patches in its build. Each session starts its own Firefox in memory and saves nothing, so `storageState` (a Playwright storage-state file) is the way to start logged in. `doctor` checks for a `firefox-<number>` folder in the Playwright cache.

## Your own Chrome

To attach to a browser you started yourself, start it with its own data directory, not your everyday profile:

```
chrome --remote-debugging-port=9222 --user-data-dir=/path/to/separate/dir
```

Then declare `{"mode": "attach", "cdpUrl": "http://127.0.0.1:9222"}` for a profile in the user config. Recent Chrome versions refuse remote debugging on the default data directory.

## Windows of a native Chrome session

Each native Chrome session opens its own window at start and closes its pages and that window at its end. `new_page` opens its page in that window and moves it to the URL. A cancelled `new_page` closes its page at once: the server answers no cancelled call, so the relay does not wait for it. A call the client cancels after its answer has reached it leaves its page open. In a browser the skill started, popups opened from the session's pages close with the session; in an attached browser they stay open. A page that a fallback `new_page` opened outside the window is closed at the end only when it is certain to be the session's.
