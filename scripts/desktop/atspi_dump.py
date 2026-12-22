#!/usr/bin/env python3
# Helper of the desktop tools (Linux X11, AT-SPI). Reads one JSON request on stdin and writes one JSON answer on stdout.
#
# Commands:
#   dump  {"window": title, "maxDepth"?: n}     -> {"root", "complete", "nodes"}: the tree of one top-level window, n levels at most
#   act   {"identity", "role", "name", "nameDigest", "action", "foreground"} -> {"ok": true}: one action on one element,
#         after a role and name check (the name is compared through nameDigest when the dump cut it)
#
# On failure the exit code is 1 and stdout is {"error": code, "message": text}; codes: element_stale, write_not_applied,
# no_focused_text_input, target_ambiguous, backend_unavailable, action_unknown.
#
# Needs python3-gi and gir1.2-atspi-2.0 with AT-SPI enabled; xdotool for pointer and keys.
# NOT VERIFIED against a live session: the GI calls are written from the AT-SPI API documentation, and the identity
# scheme (the application name and the index path from the desktop) has not been run against a desktop. The owner's
# desktop probe must check both before the tools are relied on.

import hashlib
import json
import subprocess
import sys

MAX_NODES = 2000
NAME_LIMIT = 200
TEXT_LIMIT = 1000
TEXT_BUDGET = 100000
# Time limit of every AT-SPI call (delay and timeout, in ms): a frozen application fails its call instead of holding the dump.
AT_SPI_CALL_TIMEOUT_MS = 2000
STATES = ("showing", "focusable", "focused", "enabled", "editable")


class HelperError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


ACTION_UNKNOWN_MESSAGE = "The AT-SPI call timed out after the action was sent; the action may have been applied. Observe the window before repeating it."


def _is_timeout(error):
    if isinstance(error, TimeoutError):
        return True
    name = type(error).__name__.lower()
    if "timeout" in name or "timedout" in name:
        return True
    message = str(error).lower()
    return any(token in message for token in ("timeout", "timed out", "time out", "deadline exceeded", "did not receive a reply"))


def _dispatch(call):
    # A timeout after a write call was sent leaves the outcome unknown, unlike a preflight failure before any write.
    try:
        return call()
    except Exception as error:
        if _is_timeout(error):
            raise HelperError("action_unknown", ACTION_UNKNOWN_MESSAGE)
        raise


def _load_atspi():
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
    except (ImportError, ValueError) as error:
        raise HelperError("backend_unavailable", "python3-gi or gir1.2-atspi-2.0 is missing: %s" % error)
    return Atspi


def _windows(Atspi):
    # Every top-level window as (window, owner, path). The owner is the application name; the path is the index of the
    # application on the desktop and the index of the window in it: "<application>/<window>". Children extend the path.
    desktop = Atspi.get_desktop(0)
    found = []
    for app_index in range(desktop.get_child_count()):
        try:
            app = desktop.get_child_at_index(app_index)
            if app is None:
                continue
            for window_index in range(app.get_child_count()):
                window = app.get_child_at_index(window_index)
                if window is not None:
                    found.append((window, app.get_name() or "", "%d/%d" % (app_index, window_index)))
        except Exception:  # PyGObject raises GLib.Error; an application that cannot be read is skipped, not the desktop
            continue
    return found


def _resolve(Atspi, identity):
    # The accessible at an identity, or None when the owner or the path no longer names one.
    try:
        indexes = [int(part) for part in identity["path"].split("/")]
    except (KeyError, AttributeError, ValueError):
        return None
    if len(indexes) < 2:
        return None
    node = Atspi.get_desktop(0)
    app = None
    for depth, index in enumerate(indexes):
        if node is None or index < 0 or index >= node.get_child_count():
            return None
        node = node.get_child_at_index(index)
        if depth == 0:
            app = node
    if app is None or (app.get_name() or "") != identity.get("owner"):
        return None
    return node


def _states(acc, Atspi):
    state_set = acc.get_state_set()
    flags = {
        "showing": Atspi.StateType.SHOWING,
        "focusable": Atspi.StateType.FOCUSABLE,
        "focused": Atspi.StateType.FOCUSED,
        "enabled": Atspi.StateType.ENABLED,
        "editable": Atspi.StateType.EDITABLE,
    }
    return [name for name in STATES if state_set.contains(flags[name])]


def _actions(acc):
    action = acc.get_action_iface()
    if action is None:
        return []
    return [action.get_action_name(index) for index in range(action.get_n_actions())]


def _digest(value):
    return hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def _name(acc, node, budget):
    # Adds "name" to the node with the same bounds as a text: at most NAME_LIMIT characters and at most the budget left.
    # A cut name gets "name_truncated" and "name_digest", the digest of the whole name. Returns the budget left.
    name = acc.get_name() or ""
    keep = min(len(name), NAME_LIMIT, budget)
    node["name"] = name[:keep]
    if keep < len(name):
        node["name_truncated"] = True
        node["name_digest"] = _digest(name)
    return budget - keep


def _children(acc, path):
    # The children of an accessible as (child, path) pairs, and whether all of them could be read. A child that is None or
    # whose read raises leaves the list incomplete.
    children = []
    complete = True
    try:
        for index in range(acc.get_child_count()):
            child = acc.get_child_at_index(index)
            if child is None:
                complete = False
                continue
            children.append((child, "%s/%d" % (path, index)))
    except Exception:  # PyGObject raises GLib.Error for a child that cannot be read
        complete = False
    return children, complete


def _text(acc, node, budget):
    # Adds "text" to the node: at most TEXT_LIMIT characters and at most the budget left in the dump. A cut text gets
    # "text_truncated" and "text_digest", the digest of the whole text, so a change past the cut is visible. Nodes
    # without a text interface get no text. Returns the budget left.
    text = acc.get_text_iface()
    if text is None:
        return budget
    count = text.get_character_count()
    keep = min(count, TEXT_LIMIT, budget)
    node["text"] = text.get_text(0, keep)
    if keep < count:
        node["text_truncated"] = True
        node["text_digest"] = _digest(text.get_text(0, count))
    return budget - keep


def _read_text(acc):
    # The whole text of the element, or None without a text interface. set_text reads it back with no cut.
    text = acc.get_text_iface()
    if text is None:
        return None
    return text.get_text(0, text.get_character_count())


def dump(request, Atspi):
    matches = []
    for entry in _windows(Atspi):
        try:
            title = entry[0].get_name()
        except Exception:  # an unrelated frozen or timed-out window must not hide a healthy one
            continue
        if title == request["window"]:
            matches.append(entry)
    if len(matches) == 0:
        raise HelperError("backend_unavailable", "No window has that title.")
    if len(matches) > 1:
        raise HelperError("target_ambiguous", "More than one window has that title.")
    root, owner, root_path = matches[0]
    nodes = []
    complete = True
    budget = TEXT_BUDGET
    # The levels to read: the window is level 1, so maxDepth 2 gives the window and its children. Without maxDepth the walk
    # reads the whole tree. A node at the last level is listed, but its children are not read.
    max_depth = request.get("maxDepth")
    # Depth-first walk: a parent is listed before its children, as the revision engine expects. The owner is the same
    # for every node of the window, so a node names its parent by path only.
    stack = [(root, root_path, None, 1)]
    while stack:
        acc, path, parent, depth = stack.pop()
        if len(nodes) >= MAX_NODES:
            complete = False
            break
        try:
            node = {
                "identity": {"owner": owner, "path": path},
                "parent": parent,
                "role": acc.get_role_name(),
                "actions": _actions(acc),
                "states": _states(acc, Atspi),
            }
            budget = _name(acc, node, budget)
            budget = _text(acc, node, budget)
        except Exception:  # PyGObject raises GLib.Error: a node whose reads fail is left out, and the tree is incomplete
            complete = False
            continue
        nodes.append(node)
        if max_depth is not None and depth >= max_depth:
            continue
        children, children_read = _children(acc, path)
        complete = complete and children_read
        for child, child_path in reversed(children):
            stack.append((child, child_path, path, depth + 1))
    return {"root": {"owner": owner, "path": root_path}, "complete": complete, "nodes": nodes}


def _xdotool(args):
    try:
        subprocess.run(["xdotool"] + args, check=True, timeout=10)
    except FileNotFoundError:
        raise HelperError("backend_unavailable", "xdotool is not installed.")
    except subprocess.SubprocessError:
        raise HelperError("write_not_applied", "xdotool did not perform the input.")


def _same_name(acc, request):
    # The whole name is compared through its digest when the dump cut it; the name of the request is only the shown part.
    full = acc.get_name() or ""
    if request.get("nameDigest") is not None:
        return _digest(full) == request["nameDigest"]
    return full == request["name"]


def _window_of(acc):
    # The top-level window of an element: its nearest frame, dialog or window, or None.
    window = acc
    while window is not None and window.get_role_name() not in ("frame", "dialog", "window"):
        window = window.get_parent()
    return window


def _is_on_top_at(acc, point, Atspi):
    # True when the accessible at the screen point is the element or one of its descendants. The desktop hit test
    # looks at every application, so another window covering the target (including an always-on-top one) is seen.
    desktop = Atspi.get_desktop(0)
    component = desktop.get_component_iface() if desktop is not None else None
    if component is None:
        return False
    hit = component.get_accessible_at_point(point[0], point[1], Atspi.CoordType.SCREEN)
    while hit is not None:
        if hit == acc:
            return True
        hit = hit.get_parent()
    return False


def _click_point(acc, Atspi):
    # The centre of the element on the screen. An element that is not showing, has no size, or has a centre off the
    # screen has no place to click: xdotool would click at 0,0 or read a negative number as an option.
    component = acc.get_component_iface()
    if component is None:
        raise HelperError("write_not_applied", "The element has no position.")
    rect = component.get_extents(Atspi.CoordType.SCREEN)
    if "showing" not in _states(acc, Atspi) or rect.width <= 0 or rect.height <= 0:
        raise HelperError("write_not_applied", "The element is not showing, so it has no place to click.")
    x = rect.x + rect.width // 2
    y = rect.y + rect.height // 2
    if x < 0 or y < 0:
        raise HelperError("write_not_applied", "The element is off the screen.")
    return x, y


def act(request, Atspi):
    acc = _resolve(Atspi, request["identity"])
    if acc is None:
        raise HelperError("element_stale", "The element is gone.")
    if acc.get_role_name() != request["role"] or not _same_name(acc, request):
        raise HelperError("element_stale", "The element changed.")

    kind = request["action"]["kind"]
    point = _click_point(acc, Atspi) if kind == "click" else None
    window = _window_of(acc)
    if request.get("foreground") and window is not None:
        component = window.get_component_iface()
        if component is not None:
            component.grab_focus()
    # The raise is only a request to the window manager: the click goes to whatever is on top at the point, so it is sent
    # only when the element is the one on top there.
    if kind == "click" and not _is_on_top_at(acc, point, Atspi):
        raise HelperError("write_not_applied", "The element is not at the top at that point.")

    if kind == "invoke":
        action = acc.get_action_iface()
        if action is None or action.get_n_actions() == 0:
            raise HelperError("write_not_applied", "The element has no action.")
        if not _dispatch(lambda: action.do_action(0)):
            raise HelperError("write_not_applied", "The element did not perform the action.")
    elif kind == "focus":
        component = acc.get_component_iface()
        if component is None:
            raise HelperError("write_not_applied", "The element did not take focus.")
        if not _dispatch(lambda: component.grab_focus()):
            raise HelperError("write_not_applied", "The element did not take focus.")
    elif kind == "set_text":
        editable = acc.get_editable_text_iface()
        if editable is None:
            raise HelperError("no_focused_text_input", "The element is not an editable text field.")
        component = acc.get_component_iface()
        if component is not None:
            component.grab_focus()
        if "focused" not in _states(acc, Atspi):
            raise HelperError("no_focused_text_input", "The text field did not take focus.")
        _dispatch(lambda: editable.set_text_contents(request["action"]["text"]))
        if _dispatch(lambda: _read_text(acc)) != request["action"]["text"]:
            raise HelperError("write_not_applied", "The text field does not hold the new text.")
    elif kind == "click":
        _xdotool(["mousemove", "--sync", str(point[0]), str(point[1]), "click", "1"])
    elif kind == "key":
        keys = request["action"]["keys"]
        if keys.startswith("-"):
            raise HelperError("write_not_applied", "The keys argument looks like an option.")
        _xdotool(["key", "--", keys])
    else:
        raise HelperError("write_not_applied", "Unknown action.")
    return {"ok": True}


def _emit(payload):
    # UTF-8 with the characters as they are: an escaped non-ASCII character takes six bytes of the stdout limit.
    sys.stdout.buffer.write(json.dumps(payload, ensure_ascii=False).encode("utf-8", "surrogatepass"))


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        request = json.loads(sys.stdin.read() or "{}")
        Atspi = _load_atspi()
        Atspi.init()
        Atspi.set_timeout(AT_SPI_CALL_TIMEOUT_MS, AT_SPI_CALL_TIMEOUT_MS)
        if command == "dump":
            result = dump(request, Atspi)
        elif command == "act":
            result = act(request, Atspi)
        else:
            raise HelperError("backend_unavailable", "Unknown command.")
    except HelperError as error:
        _emit({"error": error.code, "message": str(error)})
        return 1
    except Exception as error:  # the helper must answer in JSON whatever breaks
        _emit({"error": "backend_unavailable", "message": type(error).__name__})
        return 1
    _emit(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
