<!-- Adapted from packages/cua-driver/rust/Skills/cua-driver/LINUX.md in qwen-code (Apache-2.0). Only the sections on delivery_mode, display support and quick triage are kept. -->

# Computer use on Linux

Only X11 is supported. Computer use drives X11 applications; X11 applications under XWayland work through their DISPLAY.
Native Wayland applications cannot be targeted.

## `delivery_mode` — the background/foreground ladder

Every input tool (`click`, `type_text`, `press_key`, `hotkey`, `double_click`, `right_click`, `scroll`) takes an optional
**`delivery_mode`** — the per-call rung of the best-effort-background ladder, matching the macOS and Windows surface:

- **`background`** (default) — inject **without activating or raising** the target. X11: the no-focus-steal paths (AT-SPI,
  `XSendEvent`, XInput2 MPX pointer). This is the right default.
- **`foreground`** — **activate the target first** (X11 EWMH `_NET_ACTIVE_WINDOW`, with proper timestamp handling to beat the
  window manager's focus-stealing prevention), inject, then **restore the prior active window**. This is the explicit
  escalation when a background inject did not land, for example a GTK dialog button or a widget that only reads input while
  focused. It causes a brief focus swap unless the target was already active.

For an ordinary `background_unavailable` response, retry only the refused action with `delivery_mode:"foreground"`.
An unconfirmed dispatched action must be observed (with `verify_state` or a screenshot) before any further action.

## Display support

Only X11 is supported. X11 applications under XWayland remain supported through their authenticated DISPLAY; native Wayland
applications cannot be targeted. No DISPLAY produces an explicit X11-only error (`X11 required`).

## Quick triage

If a computer-use call surprises you on Linux:

1. Run `omc computer doctor`. It reports whether DISPLAY is set and names the X11 requirement when it is not.
2. Check `DISPLAY` and `XAUTHORITY`. A usable X11 display takes precedence regardless of `XDG_SESSION_TYPE`.
3. **Empty accessibility tree** (the observation reports `degraded:true`) — in order of likelihood: (a) the driver is not on
   the desktop session bus (headless, container, `runuser`, or root against a user session; `DBUS_SESSION_BUS_ADDRESS` is
   unset); (b) the accessibility bridge is off
   (`gsettings set org.gnome.desktop.interface toolkit-accessibility true`); (c) GTK4, Qt6 and Chromium populate their
   accessibility tree lazily — take a new snapshot after an interaction or a short settle.
