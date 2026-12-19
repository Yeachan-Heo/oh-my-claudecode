<!-- Adapted from packages/cua-driver/rust/Skills/cua-driver/WINDOWS.md in qwen-code (Apache-2.0). Only the sections on the no-foreground contract, delivery_mode, background-first, the focus-proxy exception and the defaults are kept. -->

# Computer use on Windows

Computer use drives native Windows apps through the qwen-cua-driver server. Follow the snapshot-before-action loop of the
computer-use skill; the mechanics below replace the macOS ones.

## The no-foreground contract — read this first

**The user's frontmost app MUST NOT change.** A user keeps typing in an editor while an agent drives another app in the
background. Violating this rule loses every other property of the driver: no cursor warp, no taskbar flash, no window
restore-and-raise.

### How the contract is enforced per call: the `delivery_mode` field

Every Windows input tool (`click`, `double_click`, `right_click`, `drag`, `scroll`, `press_key`, `hotkey`, `type_text`) accepts
an optional `delivery_mode` field. It has the same name and the same two values as the macOS surface. The default is
`"background"`, which is strict no-foreground.

| `delivery_mode` | Behavior on Windows |
| --- | --- |
| `"background"` (default) | Never fronts and never raises or restacks the target. Pixel clicks first try a UIA hit-test at the point (accessibility-channel Invoke, which works on UWP, WinUI3 and packaged Windows 11 apps without a flash). If that misses, a coordinate-injected pen or touch event is sent, but only when the target is the visible window at that point; plain Win32 targets get PostMessage. When the target is occluded at the point, or the event kind is known to be dropped (Chromium DOM mouse and key combinations, GTK buttons, VCL and LibreOffice accelerators, terminal or WPF text without an `element_index`), the call returns a structured `background_unavailable` error instead of raising or fronting. |
| `"foreground"` | SendInput with a brief `SetForegroundWindow(target)`, then restore. This is the rung where fronting is explicitly allowed: it reaches occluded targets, Chromium DOM content, GTK buttons, VCL accelerators, WPF drags, terminals, and canvas or custom-drawn surfaces with no UIA peer. |

`background` never alters the screen. When strict no-front delivery cannot land, the tool returns `background_unavailable`
and the agent decides whether to escalate to `delivery_mode:"foreground"`. The legacy `dispatch:"auto"` mode is gone; any
unrecognised value resolves to `"background"`.

### Always try `delivery_mode:"background"` first

`delivery_mode:"background"` is the correct default even when the target is a XAML host whose input stack drops raw
PostMessage (UWP Calculator, Windows 11 Notepad, WinUI3 apps). The driver turns the pixel coordinate into a UIA Invoke at that
point and delivers through the accessibility channel, with no flash and no focus steal. Escalate to
`delivery_mode:"foreground"` only when a call returns a `background_unavailable` structured error. Retry only that action
with `delivery_mode:"foreground"`; the driver briefly activates the target, delivers the input, and restores the previous
foreground.

A `background_unavailable` error has this shape:

```json
{
  "isError": true,
  "structuredContent": {
    "code": "background_unavailable",
    "target_class": "Chrome_WidgetWin_1",
    "event_kind": "mouse_click",
    "escalation": { "recommended": "foreground", "reason": "occluded / known-dropped event kind" },
    "suggestion": "Retry this action with delivery_mode:\"foreground\"."
  }
}
```

The normal flow when an agent gets that error:

1. Reissue only the refused action with `delivery_mode:"foreground"`.
2. The driver activates the target, delivers through SendInput, and restores the previous foreground.
3. Continue with `delivery_mode:"background"` for later actions unless they are also refused.

### Persistent focus-proxy exception

`bring_to_front` is not part of the normal input ladder. Use it only when a focus-proxy surface must remain foreground across
multiple calls, such as an RDP or Windows App session, or when repeated action-scoped activation prevents the remote surface
from accepting input. Check `landed_on_target` in its result. When Windows' foreground lock rejects the swap, the target cannot
be driven by SendInput in this session; a file-producing task should generate the file and open it with `launch_app` instead of
driving the GUI.

## Defaults — prefer the driver's tools over shell shims

Call the tools of the qwen-cua-driver MCP server for every computer-use step. Do not drive a Windows app through ad-hoc shell
commands or input shims: the driver keeps the no-foreground contract and reports structured errors that shell shims cannot.
Every example of a call in this reference, such as `click(...)` or `get_window_state(...)`, names a driver tool with its
arguments as JSON.
