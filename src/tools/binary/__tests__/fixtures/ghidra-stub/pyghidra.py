"""Stub of pyghidra for the worker test: no JVM, no project. It logs what the worker does, as JSON lines, to OMC_STUB_LOG."""

import contextlib
import json
import os


def log(event):
    with open(os.environ["OMC_STUB_LOG"], "a") as out:
        out.write(json.dumps(event) + "\n")


def start():
    # Output of the JVM on file descriptor 1: the worker must keep it off the reply channel.
    os.write(1, b"stray output on fd 1\n")


class Function:
    def __init__(self, name, entry):
        self._name = name
        self._entry = entry

    def getName(self):
        return self._name

    def getEntryPoint(self):
        return self._entry

    def setName(self, value, source):
        log({"event": "setName", "value": value})

    def setReturnType(self, data_type, source):
        log({"event": "setReturnType", "type": type(data_type).__name__})


class FunctionManager:
    def __init__(self, functions):
        self._functions = functions

    def getFunctions(self, forward):
        return iter(self._functions)

    def getFunctionCount(self):
        return len(self._functions)

    def getFunctionContaining(self, address):
        return None


class Program:
    def __init__(self, functions):
        self._functions = functions

    def getName(self):
        return "sample"

    def getFunctionManager(self):
        return FunctionManager(self._functions)

    def startTransaction(self, description):
        log({"event": "start", "description": description})
        return 1

    def endTransaction(self, transaction, committed):
        log({"event": "end", "committed": bool(committed)})

    def save(self, description, monitor):
        log({"event": "save", "description": description})


class FlatApi:
    def __init__(self, program):
        self._program = program

    def getCurrentProgram(self):
        return self._program


@contextlib.contextmanager
def open_program(binary, project_location, project_name, analyze=False):
    log({"event": "open", "analyze": analyze, "binary": binary, "projectName": project_name})
    functions = [Function("add", 4096), Function("main", 4112)]
    functions += [Function("f%d" % i, 8192 + i) for i in range(int(os.environ.get("OMC_STUB_FUNCTIONS", "0")))]
    yield FlatApi(Program(functions))
