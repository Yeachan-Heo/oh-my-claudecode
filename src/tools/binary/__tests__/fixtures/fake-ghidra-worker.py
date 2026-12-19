#!/usr/bin/env python3
# Test double of scripts/binary/ghidra_worker.py: the same NDJSON protocol without Ghidra. The state of a project is a
# JSON file in the project location, so a rename made by one request is seen by the next one, as in the real worker.
import json
import os
import sys
import time


def state_path(req):
    return os.path.join(req["projectLocation"], req["projectName"] + ".fake.json")


def load(req):
    with open(state_path(req)) as f:
        return json.load(f)


def save(req, state):
    with open(state_path(req), "w") as f:
        json.dump(state, f)


def find(state, req):
    for fn in state["functions"]:
        if ("name" in req and fn["name"] == req["name"]) or ("addr" in req and fn["addr"] == req["addr"]):
            return fn
    raise ValueError("no such function")


def handle(req):
    op = req["op"]
    if op == "ping":
        return "pong"
    if op == "echo":
        return req["text"]
    if op == "env":
        return os.environ.get("GHIDRA_INSTALL_DIR")
    if op == "crash":
        os._exit(3)
    if op == "hang":
        time.sleep(600)
    if op == "fail":
        raise ValueError("no such function")
    if op == "open":
        if not os.path.exists(req["binary"]):
            raise ValueError("binary does not exist")
        state = {
            "program": os.path.basename(req["binary"]),
            "functions": [
                {"name": "add", "addr": "00101000", "code": "int NAME(int a, int b) {\n  return a + b;\n}"},
                {"name": "main", "addr": "00101020", "code": "int NAME(void) {\n  return add(1, 2);\n}"},
                {"name": "big", "addr": "00101040", "code": "/*" + "x" * 20000 + "*/"},
            ],
            "strings": ["hello world"],
            "imports": ["printf"],
            "comments": {},
            "returnTypes": {},
        }
        save(req, state)
        return {"program": state["program"], "functions": len(state["functions"]), "ghidraDir": os.environ.get("GHIDRA_INSTALL_DIR")}
    state = load(req)
    if op == "list":
        kind = req["kind"]
        if kind == "functions":
            return ["%s %s" % (fn["addr"], fn["name"]) for fn in state["functions"]]
        if kind == "strings":
            return state["strings"]
        if kind == "imports":
            return state["imports"]
        if kind == "xrefs":
            return ["00101020 CALL"]
        raise ValueError("unknown kind")
    if op == "get":
        fn = find(state, req)
        if req["view"] == "disasm":
            return ["00101000 PUSH RBP", "00101001 MOV RBP,RSP"]
        return fn["code"].replace("NAME", fn["name"])
    if op == "edit":
        action = req["action"]
        value = req["value"]
        if action == "rename":
            find(state, req)["name"] = value
        elif action == "comment":
            state["comments"][req["addr"]] = value
        elif action == "retype":
            state["returnTypes"][find(state, req)["name"]] = value
        else:
            raise ValueError("unknown action")
        save(req, state)
        return "edited"
    if op == "script":
        if req["code"] == "crash":
            os._exit(3)
        return "script ran"
    raise ValueError("unknown op " + op)


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        try:
            reply = {"id": req.get("id"), "ok": True, "value": handle(req)}
        except Exception as e:  # reported to the caller, the worker keeps running
            reply = {"id": req.get("id"), "ok": False, "error": "%s: %s" % (type(e).__name__, e)}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
