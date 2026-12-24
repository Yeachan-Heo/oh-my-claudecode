"""Runner of research_exec: runs code with exec() in one namespace that lives as long as this process.

Protocol: one JSON object per line on stdin, {"id", "code"}. One JSON object per line on stdout, {"id", "success",
"stdout", "stderr", "error"}, where error is null or {"name", "message", "traceback"}.

Nothing here is sandboxed: the code has the rights of the user who runs the server. The process is started by
src/lib/research-runner.ts with the project root as working directory, and that module kills it on timeout or shutdown.
"""

import codecs
import contextlib
import io
import json
import os
import sys
import tempfile
import traceback
import types

# Per text of a reply: stdout, stderr, the error message and the traceback. A longer text keeps its head and its tail, with
# the number of characters cut between them. The reply is one JSON line, and json.dumps writes a non-ASCII character as up
# to 12 bytes, so four texts of this size stay under the reply limit of the server.
TEXT_MAX_CHARS = 256 * 1024
# Bytes read at a time from the capture of a stream. A stream is decoded in pieces, so its size is not limited by a read.
READ_CHUNK_BYTES = 64 * 1024


def clip(text):
    if len(text) <= TEXT_MAX_CHARS:
        return text
    half = TEXT_MAX_CHARS // 2
    return f"{text[:half]}\n[truncated {len(text) - 2 * half} characters]\n{text[-half:]}"


def read_capture(capture):
    """Text of one stream of a cell, clipped to TEXT_MAX_CHARS. The marker counts every character the stream holds."""
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    head = ""  # the first TEXT_MAX_CHARS characters
    tail = ""  # the last TEXT_MAX_CHARS characters
    total = 0
    capture.seek(0)
    while True:
        chunk = capture.read(READ_CHUNK_BYTES)
        text = decoder.decode(chunk, final=not chunk)
        total += len(text)
        if len(head) < TEXT_MAX_CHARS:
            head += text[:TEXT_MAX_CHARS - len(head)]
        tail = (tail + text)[-TEXT_MAX_CHARS:]
        if not chunk:
            break
    if total <= TEXT_MAX_CHARS:
        return head
    half = TEXT_MAX_CHARS // 2
    return f"{head[:half]}\n[truncated {total - 2 * half} characters]\n{tail[-half:]}"


def run_code(request_id, code, namespace):
    # Writes to file descriptors 1 and 2, also those of subprocesses, go to two capture files for the time of the cell.
    with tempfile.TemporaryFile() as out_file, tempfile.TemporaryFile() as err_file:
        saved_out = os.dup(1)
        saved_err = os.dup(2)
        os.dup2(out_file.fileno(), 1)
        os.dup2(err_file.fileno(), 2)
        # Unbuffered at the descriptor level, so the text of the code and of its subprocesses keeps its order.
        out_stream = io.TextIOWrapper(io.FileIO(1, "w", closefd=False), encoding="utf-8", errors="replace",
                                      write_through=True)
        err_stream = io.TextIOWrapper(io.FileIO(2, "w", closefd=False), encoding="utf-8", errors="replace",
                                      write_through=True)
        error = None
        try:
            with contextlib.redirect_stdout(out_stream), contextlib.redirect_stderr(err_stream):
                exec(compile(code, "<research_exec>", "exec"), namespace)
        except BaseException as exc:  # SystemExit and KeyboardInterrupt too: the namespace must survive them
            error = exc
        finally:
            # The code may have closed a stream it wrapped (a TextIOWrapper over sys.stdout.buffer that was dropped closes
            # that buffer), so a flush can fail. The descriptors are restored in any case.
            with contextlib.suppress(OSError, ValueError):
                out_stream.flush()
            with contextlib.suppress(OSError, ValueError):
                err_stream.flush()
            os.dup2(saved_out, 1)
            os.dup2(saved_err, 2)
            os.close(saved_out)
            os.close(saved_err)
        stdout = read_capture(out_file)
        stderr = read_capture(err_file)
    if error is None:
        return {"id": request_id, "success": True, "stdout": stdout, "stderr": stderr, "error": None}
    tb = error.__traceback__
    if tb is not None and tb.tb_next is not None:
        tb = tb.tb_next  # skip the frame of run_code, keep the frames of the user code
    return {
        "id": request_id,
        "success": False,
        "stdout": stdout,
        "stderr": stderr,
        "error": {
            "name": type(error).__name__,
            "message": clip(str(error)),
            "traceback": clip("".join(traceback.format_exception(type(error), error, tb))),
        },
    }


def main():
    # Python puts the directory of this script first on sys.path. The imports of the code must find the project folder.
    sys.path[0] = os.getcwd()
    protocol = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
    # Writes that the user code makes to file descriptor 1 (also from subprocesses) go to stderr, never to the protocol.
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    # The requests come on a private copy of file descriptor 0. Descriptor 0 and sys.stdin lead to the null device, so
    # input(), a subprocess of the code, exit() and quit() cannot read or close the protocol.
    protocol_in = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.close(null)
    sys.stdin = open(0, "r", encoding="utf-8", closefd=False)  # closing this object leaves descriptor 0 open
    # The code runs as the __main__ module, as in a script, so the functions and classes it defines can be pickled.
    main_module = types.ModuleType("__main__")
    sys.modules["__main__"] = main_module
    namespace = main_module.__dict__
    for raw in protocol_in:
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
