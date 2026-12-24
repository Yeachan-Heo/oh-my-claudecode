#!/usr/bin/env python3
"""Ghidra worker of the binary tools (OMC_ENABLE_TOOLS=binary). Read by src/tools/binary/worker.ts.

Reads one JSON request per line on stdin and writes one JSON reply per line on stdout:
  request: {"id": n, "op": "open" | "list" | "get" | "edit" | "script", "binary": path,
            "projectLocation": dir, "projectName": name, ...}
  reply:   {"id": n, "ok": true, "value": ...}  or  {"id": n, "ok": false, "error": text}

Each request opens the Ghidra project named in it, runs one operation and closes the program. The worker keeps no state
between requests: a worker that is stopped or restarted loses nothing, because the next request opens the project again.
Requests run one at a time. Needs GHIDRA_INSTALL_DIR and a JDK; pyghidra is imported at the first request.
"""

import contextlib
import io
import json
import os
import sys

# The reply channel is a copy of the original stdout. Anything else written to file descriptor 1 (the JVM, pyghidra)
# goes to stderr, so it cannot corrupt the protocol.
REPLY = os.fdopen(os.dup(1), "w", buffering=1)
os.dup2(2, 1)

LIST_LIMIT = 2000  # rows of one list
DISASM_LIMIT = 400  # instructions of one disassembly
ERROR_LIMIT = 2000  # characters of an error text
DECOMPILE_SECONDS = 60
# Return types that the edit op accepts, by the name the tool takes. Each is a Ghidra built-in data type.
RETURN_TYPES = {
    "void": "VoidDataType",
    "char": "CharDataType",
    "uchar": "UnsignedCharDataType",
    "byte": "ByteDataType",
    "short": "ShortDataType",
    "ushort": "UnsignedShortDataType",
    "int": "IntegerDataType",
    "uint": "UnsignedIntegerDataType",
    "long": "LongDataType",
    "ulong": "UnsignedLongDataType",
}

_started = False


def start():
    """Start the JVM once, before any Ghidra class is imported."""
    global _started
    if _started:
        return
    if not os.environ.get("GHIDRA_INSTALL_DIR"):
        raise RuntimeError("Ghidra not found: GHIDRA_INSTALL_DIR is not set")
    import pyghidra

    pyghidra.start()
    _started = True


def function_at(program, req):
    """The function the request names by address (addr) or by name, or None."""
    fm = program.getFunctionManager()
    if req.get("addr"):
        address = program.getAddressFactory().getAddress(req["addr"])
        if address is None:
            raise ValueError("bad address: " + req["addr"])
        return fm.getFunctionContaining(address)
    for fn in fm.getFunctions(True):
        if fn.getName() == req.get("name"):
            return fn
    return None


def require_function(program, req):
    fn = function_at(program, req)
    if fn is None:
        raise ValueError("no function at %s" % (req.get("addr") or req.get("name")))
    return fn


def op_list(req, program):
    kind = req["kind"]
    if kind == "functions":
        return ["%s %s" % (fn.getEntryPoint(), fn.getName()) for fn in take(program.getFunctionManager().getFunctions(True))]
    if kind == "imports":
        return ["%s %s" % (sym.getAddress(), sym.getName(True)) for sym in take(program.getSymbolTable().getExternalSymbols())]
    if kind == "strings":
        rows = []
        for data in program.getListing().getDefinedData(True):
            if data.hasStringValue():
                rows.append("%s %s" % (data.getAddress(), data.getValue()))
                if len(rows) >= LIST_LIMIT:
                    break
        return rows
    if kind == "xrefs":
        if not (req.get("addr") or req.get("name")):
            raise ValueError("xrefs needs addr or name")
        target = function_at(program, req) if req.get("name") else None
        address = target.getEntryPoint() if target is not None else program.getAddressFactory().getAddress(req["addr"])
        refs = program.getReferenceManager().getReferencesTo(address)
        return ["%s %s" % (ref.getFromAddress(), ref.getReferenceType()) for ref in take(refs)]
    raise ValueError("unknown kind " + str(kind))


def take(iterator):
    """At most LIST_LIMIT items of a Java iterator."""
    rows = []
    for item in iterator:
        rows.append(item)
        if len(rows) >= LIST_LIMIT:
            break
    return rows


def op_get(req, program):
    if req["view"] == "disasm":
        listing = program.getListing()
        fn = function_at(program, req)
        if fn is not None:
            instructions = listing.getInstructions(fn.getBody(), True)
        else:
            address = program.getAddressFactory().getAddress(req.get("addr") or "")
            if address is None:
                raise ValueError("no address or function named " + str(req.get("addr") or req.get("name")))
            instructions = listing.getInstructions(address, True)
        rows = []
        for instruction in instructions:
            rows.append("%s %s" % (instruction.getAddress(), instruction.toString()))
            if len(rows) >= DISASM_LIMIT:
                break
        return rows
    from ghidra.app.decompiler import DecompInterface
    from ghidra.util.task import TaskMonitor

    fn = require_function(program, req)
    decompiler = DecompInterface()
    try:
        decompiler.openProgram(program)
        result = decompiler.decompileFunction(fn, DECOMPILE_SECONDS, TaskMonitor.DUMMY)
        if not result.decompileCompleted():
            raise RuntimeError("decompiler did not finish: " + str(result.getErrorMessage()))
        return result.getDecompiledFunction().getC()
    finally:
        decompiler.dispose()


def in_transaction(program, description, change):
    """Run change() in one Ghidra transaction, commit it, and save the program."""
    from ghidra.util.task import TaskMonitor

    transaction = program.startTransaction(description)
    committed = False
    try:
        result = change()
        committed = True
    finally:
        program.endTransaction(transaction, committed)
    program.save(description, TaskMonitor.DUMMY)
    return result


def op_edit(req, program):
    from ghidra.program.model.listing import CodeUnit
    from ghidra.program.model.symbol import SourceType
    import ghidra.program.model.data as data_types

    action = req["action"]
    value = req["value"]
    if action == "comment":
        address = program.getAddressFactory().getAddress(req["addr"])
        if address is None:
            raise ValueError("bad address: " + str(req.get("addr")))
        return in_transaction(
            program,
            "omc comment",
            lambda: program.getListing().setComment(address, CodeUnit.EOL_COMMENT, value) or "commented",
        )
    fn = require_function(program, req)
    if action == "rename":
        return in_transaction(program, "omc rename", lambda: fn.setName(value, SourceType.USER_DEFINED) or "renamed")
    if action == "retype":
        if value not in RETURN_TYPES:
            raise ValueError("no built-in return type named " + str(value))
        data_type = getattr(data_types, RETURN_TYPES[value]).dataType
        return in_transaction(program, "omc retype", lambda: fn.setReturnType(data_type, SourceType.USER_DEFINED) or "retyped")
    raise ValueError("unknown action " + str(action))


def op_script(req, program):
    code = req["code"]
    output = io.StringIO()
    namespace = {"__name__": "__omc_script__", "currentProgram": program}
    with contextlib.redirect_stdout(output):
        in_transaction(program, "omc script", lambda: exec(compile(code, "<script>", "exec"), namespace))
    return output.getvalue()


OPS = {"open": None, "list": op_list, "get": op_get, "edit": op_edit, "script": op_script}


def handle(req):
    op = req.get("op")
    if op not in OPS:
        raise ValueError("unknown op %s" % op)
    start()
    import pyghidra

    # Only open analyses the binary; the other operations open a project that is already analyzed.
    with pyghidra.open_program(
        req["binary"],
        project_location=req["projectLocation"],
        project_name=req["projectName"],
        analyze=(op == "open"),
    ) as flat_api:
        program = flat_api.getCurrentProgram()
        if op == "open":
            return {"program": program.getName(), "functions": program.getFunctionManager().getFunctionCount()}
        return OPS[op](req, program)


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            reply = {"id": None, "ok": False, "error": "request is not JSON"}
        else:
            try:
                reply = {"id": req.get("id"), "ok": True, "value": handle(req)}
            except Exception as error:  # reported to the caller; the worker keeps running
                reply = {"id": req.get("id"), "ok": False, "error": ("%s: %s" % (type(error).__name__, error))[:ERROR_LIMIT]}
        REPLY.write(json.dumps(reply) + "\n")
        REPLY.flush()


if __name__ == "__main__":
    main()
