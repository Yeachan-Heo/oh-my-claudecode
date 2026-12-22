"""Runner of research_exec: runs code with exec() in one namespace that lives as long as this process.

Protocol: one JSON object per line on stdin, {"id", "code"}. One JSON object per line on stdout, {"id", "success",
"stdout", "stderr", "error"}, where error is null or {"name", "message", "traceback"}.

Nothing here is sandboxed: the code has the rights of the user who runs the server. The process is started by
src/lib/research-runner.ts with the project root as working directory, and that module kills it on timeout or shutdown.
"""

import contextlib
import io
import json
import os
import sys
import traceback


def run_code(request_id, code, namespace):
    out = io.StringIO()
    err = io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(code, "<research_exec>", "exec"), namespace)
    except BaseException as exc:  # SystemExit and KeyboardInterrupt too: the namespace must survive them
        tb = exc.__traceback__
        if tb is not None and tb.tb_next is not None:
            tb = tb.tb_next  # skip the frame of run_code, keep the frames of the user code
        return {
            "id": request_id,
            "success": False,
            "stdout": out.getvalue(),
            "stderr": err.getvalue(),
            "error": {
                "name": type(exc).__name__,
                "message": str(exc),
                "traceback": "".join(traceback.format_exception(type(exc), exc, tb)),
            },
        }
    return {
        "id": request_id,
        "success": True,
        "stdout": out.getvalue(),
        "stderr": err.getvalue(),
        "error": None,
    }


def main():
    # Python puts the directory of this script first on sys.path. The imports of the code must find the project folder.
    sys.path[0] = os.getcwd()
    protocol = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
    # Writes that the user code makes to file descriptor 1 (also from subprocesses) go to stderr, never to the protocol.
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    namespace = {"__name__": "__main__"}
    for raw in sys.stdin.buffer:
        try:
            request = json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            reply = {
                "id": None,
                "success": False,
                "stdout": "",
                "stderr": "",
                "error": {"name": "ProtocolError", "message": str(exc), "traceback": ""},
            }
        else:
            reply = run_code(request.get("id"), request.get("code", ""), namespace)
        protocol.write(json.dumps(reply) + "\n")
        protocol.flush()


if __name__ == "__main__":
    main()
