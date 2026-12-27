#!/usr/bin/env python3
"""Gyoshu Python Bridge - JSON-RPC 2.0 over Unix Socket (or TCP on Windows).

This bridge provides a protocol-based interface for executing Python code
from the Scientist agent. Communication happens over Unix socket (or TCP
localhost on platforms without AF_UNIX) using Newline-Delimited JSON (NDJSON)
with JSON-RPC 2.0 message format.

Protocol Format (JSON-RPC 2.0):
  Request:  {"jsonrpc": "2.0", "id": "req_001", "method": "execute", "params": {...}}
  Response: {"jsonrpc": "2.0", "id": "req_001", "result": {...}}
  Error:    {"jsonrpc": "2.0", "id": "req_001", "error": {"code": -32600, "message": "..."}}

Methods:
- execute(code, timeout) - Execute Python code in persistent namespace
- interrupt() - Stop running execution; session state is kept
- reset() - Clear execution namespace
- get_state() - Get memory and variable info
- ping() - Health check
"""

import sys
import os
import json
import time
import io
import re
import signal
import contextlib
import traceback
import threading
import _thread
import gc
import argparse
import ctypes
import queue
import ast
import socket as socket_module
import stat
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Callable, Tuple

# =============================================================================
# JSON-RPC 2.0 PROTOCOL
# =============================================================================

JSON_RPC_VERSION = "2.0"
PARENT_WATCH_INTERVAL_S = max(
    float(os.environ.get("OMC_PARENT_POLL_INTERVAL_MS", "1000")) / 1000.0, 0.25
)

_HAS_SIGALRM = hasattr(signal, "SIGALRM")

# JSON-RPC 2.0 Error Codes
ERROR_PARSE = -32700  # Invalid JSON
ERROR_INVALID_REQUEST = -32600  # Not a valid Request object
ERROR_METHOD_NOT_FOUND = -32601  # Method does not exist
ERROR_INVALID_PARAMS = -32602  # Invalid method parameters
ERROR_INTERNAL = -32603  # Internal JSON-RPC error
ERROR_EXECUTION = -32000  # Application-specific: execution error
ERROR_TIMEOUT = -32001  # Application-specific: timeout

class _Channel:
    """Response stream of one client connection.

    The executor thread and the reader thread of a connection can both answer on it,
    so writes are serialized.
    """

    def __init__(self, stream: io.TextIOWrapper) -> None:
        self.stream = stream
        self.lock = threading.Lock()


# Channel the current thread answers on. Set per thread: the executor thread sets it
# for each queued request, each reader thread once for its connection.
_channel = threading.local()


def _send_protocol(data: dict) -> None:
    """Write NDJSON message to the current thread's connection."""
    channel: Optional[_Channel] = getattr(_channel, "current", None)
    if channel is None:
        return
    line = json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    with channel.lock:
        channel.stream.write(line)
        channel.stream.flush()


def send_response(
    id: Optional[str], result: Optional[Dict] = None, error: Optional[Dict] = None
) -> None:
    """Send JSON-RPC 2.0 response via protocol channel."""
    response: Dict[str, Any] = {
        "jsonrpc": JSON_RPC_VERSION,
        "id": id,
    }

    if error is not None:
        response["error"] = error
    else:
        response["result"] = result

    _send_protocol(response)


def make_error(code: int, message: str, data: Optional[Any] = None) -> Dict:
    """Create a JSON-RPC 2.0 error object."""
    error = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return error


# =============================================================================
# MARKER PARSING
# =============================================================================

# Marker pattern for structured output
# Examples:
#   [OBJECTIVE] Loading data...
#   [STAT:mean] 0.95
#   [DATA] Shape: (100, 5)
MARKER_REGEX = re.compile(
    r"^\s*\[([A-Z][A-Z0-9_-]*)(?::([^\]]+))?\]\s*(.*)$", re.MULTILINE
)

# Scientific marker taxonomy
MARKER_CATEGORIES = {
    # Research Process
    "OBJECTIVE": "research_process",
    "HYPOTHESIS": "research_process",
    "EXPERIMENT": "research_process",
    "OBSERVATION": "research_process",
    "ANALYSIS": "research_process",
    "CONCLUSION": "research_process",
    # Data Operations
    "DATA": "data_operations",
    "SHAPE": "data_operations",
    "DTYPE": "data_operations",
    "RANGE": "data_operations",
    "MISSING": "data_operations",
    "MEMORY": "data_operations",
    # Calculations
    "CALC": "calculations",
    "METRIC": "calculations",
    "STAT": "calculations",
    "CORR": "calculations",
    # Artifacts
    "PLOT": "artifacts",
    "ARTIFACT": "artifacts",
    "TABLE": "artifacts",
    "FIGURE": "artifacts",
    # Insights
    "FINDING": "insights",
    "INSIGHT": "insights",
    "PATTERN": "insights",
    # Workflow
    "STEP": "workflow",
    "STAGE": "workflow",
    "CHECKPOINT": "workflow",
    "CHECK": "workflow",
    "INFO": "workflow",
    "WARNING": "workflow",
    "ERROR": "workflow",
    "DEBUG": "workflow",
    # Scientific
    "CITATION": "scientific",
    "LIMITATION": "scientific",
    "NEXT_STEP": "scientific",
    "DECISION": "scientific",
}


def parse_markers(text: str) -> List[Dict[str, Any]]:
    """Extract markers from output text.

    Args:
        text: Raw output text potentially containing markers

    Returns:
        List of marker dicts with type, subtype, content, line_number, category, valid
    """
    markers = []

    for match in MARKER_REGEX.finditer(text):
        raw_type = match.group(1)
        marker_type = raw_type.replace("-", "_")
        subtype_str = match.group(2)  # May be None
        content = match.group(3).strip()

        # Calculate line number (1-indexed)
        line_number = text[: match.start()].count("\n") + 1

        # Classify marker and check validity
        category = MARKER_CATEGORIES.get(marker_type, "unknown")
        valid = marker_type in MARKER_CATEGORIES

        markers.append(
            {
                "type": marker_type,
                "subtype": subtype_str,
                "content": content,
                "line_number": line_number,
                "category": category,
                "valid": valid,
            }
        )

    return markers


# =============================================================================
# BOUNDED STRING IO
# =============================================================================

MAX_CAPTURE_CHARS = 1048576  # 1MB default


class BoundedStringIO:
    """StringIO wrapper that caps capture size to prevent memory exhaustion."""

    def __init__(self, max_size: int = MAX_CAPTURE_CHARS):
        self._buffer: List[str] = []
        self._size = 0
        self._max_size = max_size
        self._truncated = False

    def write(self, s: str) -> int:
        if self._truncated:
            return len(s)
        new_size = self._size + len(s)
        if new_size > self._max_size:
            remaining = self._max_size - self._size
            if remaining > 0:
                self._buffer.append(s[:remaining])
            self._truncated = True
        else:
            self._buffer.append(s)
            self._size = new_size
        return len(s)

    def getvalue(self) -> str:
        result = "".join(self._buffer)
        if self._truncated:
            result += "\n[OUTPUT TRUNCATED - exceeded 1MB limit]"
        return result

    @property
    def truncated(self) -> bool:
        return self._truncated

    def flush(self) -> None:
        """No-op for compatibility with sys.stdout interface."""
        pass


# =============================================================================
# MEMORY UTILITIES
# =============================================================================


def get_memory_usage() -> Dict[str, float]:
    """Get current process memory usage in MB.

    Returns:
        Dict with rss_mb (resident set size) and vms_mb (virtual memory size)
    """
    try:
        import psutil

        process = psutil.Process()
        mem = process.memory_info()
        return {
            "rss_mb": round(mem.rss / (1024 * 1024), 2),
            "vms_mb": round(mem.vms / (1024 * 1024), 2),
        }
    except ImportError:
        # Fallback: use resource module
        try:
            import resource

            usage = resource.getrusage(resource.RUSAGE_SELF)
            # maxrss is in KB on Linux, bytes on macOS
            rss_kb = usage.ru_maxrss
            if sys.platform == "darwin":
                rss_kb = rss_kb / 1024  # Convert bytes to KB on macOS
            return {
                "rss_mb": round(rss_kb / 1024, 2),
                "vms_mb": 0.0,  # Not available via resource
            }
        except ImportError:
            # Final fallback: read from /proc on Linux
            try:
                with open(f"/proc/{os.getpid()}/status", "r") as f:
                    status = f.read()

                rss = 0.0
                vms = 0.0
                for line in status.split("\n"):
                    if line.startswith("VmRSS:"):
                        rss = int(line.split()[1]) / 1024  # kB to MB
                    elif line.startswith("VmSize:"):
                        vms = int(line.split()[1]) / 1024

                return {"rss_mb": round(rss, 2), "vms_mb": round(vms, 2)}
            except Exception:
                return {"rss_mb": 0.0, "vms_mb": 0.0}


def clean_memory() -> Dict[str, float]:
    """Run garbage collection and return memory after cleanup."""
    gc.collect()
    return get_memory_usage()


# =============================================================================
# EXECUTION SANDBOX
# =============================================================================

# The bridge executes JSON-RPC supplied Python in-process.  CPython's object
# model is not a complete security sandbox, but the execution namespace must not
# expose ambient process capabilities by default.  Keep this list intentionally
# small: normal calculation/printing/stateful REPL code works, while imports,
# file I/O, dynamic code execution, and object-model dunder escapes fail before
# user code runs.
SAFE_EXEC_BUILTINS = frozenset(
    {
        "ArithmeticError",
        "AssertionError",
        "AttributeError",
        "BaseException",
        "BufferError",
        "BytesWarning",
        "DeprecationWarning",
        "EOFError",
        "Exception",
        "False",
        "FloatingPointError",
        "FutureWarning",
        "GeneratorExit",
        "ImportError",
        "ImportWarning",
        "IndentationError",
        "IndexError",
        "KeyError",
        "KeyboardInterrupt",
        "LookupError",
        "MemoryError",
        "NameError",
        "None",
        "NotImplemented",
        "NotImplementedError",
        "OverflowError",
        "PendingDeprecationWarning",
        "ReferenceError",
        "ResourceWarning",
        "RuntimeError",
        "RuntimeWarning",
        "StopAsyncIteration",
        "StopIteration",
        "SyntaxError",
        "SyntaxWarning",
        "SystemError",
        "TabError",
        "TimeoutError",
        "True",
        "TypeError",
        "UnboundLocalError",
        "UnicodeDecodeError",
        "UnicodeEncodeError",
        "UnicodeError",
        "UnicodeTranslateError",
        "UnicodeWarning",
        "UserWarning",
        "ValueError",
        "Warning",
        "ZeroDivisionError",
        "__build_class__",
        "abs",
        "all",
        "any",
        "ascii",
        "bin",
        "bool",
        "bytearray",
        "bytes",
        "callable",
        "chr",
        "classmethod",
        "complex",
        "dict",
        "divmod",
        "enumerate",
        "filter",
        "float",
        "format",
        "frozenset",
        "hash",
        "hex",
        "int",
        "isinstance",
        "issubclass",
        "iter",
        "len",
        "list",
        "map",
        "max",
        "min",
        "next",
        "oct",
        "ord",
        "pow",
        "print",
        "property",
        "range",
        "repr",
        "reversed",
        "round",
        "set",
        "slice",
        "sorted",
        "staticmethod",
        "str",
        "sum",
        "super",
        "tuple",
        "zip",
    }
)

# Names that should remain unavailable even if a future builtins allowlist change
# accidentally includes them.
SANDBOX_BLOCKED_BUILTINS = frozenset(
    {
        "__import__",
        "breakpoint",
        "compile",
        "delattr",
        "dir",
        "eval",
        "exec",
        "getattr",
        "globals",
        "help",
        "input",
        "locals",
        "open",
        "setattr",
        "type",
        "vars",
    }
)

class GyoshuSecurityError(Exception):
    """Raised when submitted code uses blocked bridge execution features."""

    pass


class _SafeBridgeHelper:
    """Callable wrapper that does not expose the wrapped function globals."""

    __slots__ = ("_fn",)

    def __init__(self, fn: Callable[[], Dict[str, float]]):
        object.__setattr__(self, "_fn", fn)

    def __call__(self) -> Dict[str, float]:
        return object.__getattribute__(self, "_fn")()

    def __getattribute__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        return object.__getattribute__(self, name)

    def __setattr__(self, name: str, value: Any) -> None:
        raise AttributeError("bridge helpers are read-only")


def _blocked_import(name, *args, **kwargs):
    """Import hook for user code: imports are unavailable in bridge execution."""
    raise ImportError(
        f"Import '{name}' is not available in the Gyoshu bridge execution namespace. "
        "Bridge code runs with a restricted builtins allowlist."
    )


# Backward-compatible alias for tests and any local imports of the old hook name.
_sandbox_import = _blocked_import


def get_safe_builtins() -> Dict[str, Any]:
    """Build the restricted builtins mapping used for all bridge execution."""
    import builtins as _builtins_mod

    safe_builtins = {
        name: getattr(_builtins_mod, name)
        for name in SAFE_EXEC_BUILTINS
        if hasattr(_builtins_mod, name) and name not in SANDBOX_BLOCKED_BUILTINS
    }
    # Keep import statements deterministic: they fail with ImportError instead
    # of falling through to a confusing "__import__ not found" NameError.
    safe_builtins["__import__"] = _blocked_import
    return safe_builtins


def get_sandbox_namespace() -> Dict[str, Any]:
    """Build a restricted namespace for JSON-RPC supplied execution."""
    return {"__builtins__": get_safe_builtins()}


def validate_user_code_ast(tree: ast.AST) -> None:
    """Reject syntax that can reach ambient process state or dynamic code exec."""
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            raise GyoshuSecurityError(
                "Import statements are not available in the Gyoshu bridge execution namespace"
            )
        if isinstance(node, ast.Attribute) and node.attr.startswith("__"):
            raise GyoshuSecurityError(
                "Dunder attribute access is not available in the Gyoshu bridge execution namespace"
            )
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in {"format", "format_map"}
        ):
            raise GyoshuSecurityError(
                "String format field traversal is not available in the Gyoshu bridge execution namespace"
            )
        if isinstance(node, ast.Name) and node.id in SANDBOX_BLOCKED_BUILTINS:
            raise GyoshuSecurityError(
                f"Builtin '{node.id}' is not available in the Gyoshu bridge execution namespace"
            )


# =============================================================================
# EXECUTION STATE
# =============================================================================


class ExecutionState:
    """Manages persistent execution namespace and interrupt handling."""

    def __init__(self):
        self._namespace: Dict[str, Any] = {}
        self._execution_lock = threading.Lock()

        # Initialize the restricted execution namespace.
        self._initialize_namespace()

    def _initialize_namespace(self):
        """Set up default namespace with helper functions."""
        self._namespace = {
            "__name__": "__gyoshu__",
            "__doc__": "Gyoshu execution namespace",
            # Provide helper functions without exposing their function globals.
            "clean_memory": _SafeBridgeHelper(clean_memory),
            "get_memory": _SafeBridgeHelper(get_memory_usage),
        }
        # Always restrict JSON-RPC supplied execution; OMC_PYTHON_SANDBOX no
        # longer gates builtin safety.
        self._namespace.update(get_sandbox_namespace())

    def reset(self) -> Dict[str, Any]:
        """Clear namespace and reset state."""
        with self._execution_lock:
            self._namespace.clear()
            self._initialize_namespace()
            gc.collect()

        return {
            "status": "reset",
            "memory": get_memory_usage(),
        }

    def get_state(self) -> Dict[str, Any]:
        """Return current state information."""
        # Get user-defined variables (exclude dunder and builtins)
        user_vars = [
            k
            for k in self._namespace.keys()
            if not k.startswith("_") and k not in ("clean_memory", "get_memory")
        ]

        return {
            "memory": get_memory_usage(),
            "variables": user_vars,
            "variable_count": len(user_vars),
        }

    @property
    def namespace(self) -> Dict[str, Any]:
        return self._namespace


# Global execution state
_state = ExecutionState()


INTERRUPT_WAIT_S = 2.0

# POSIX interrupts arrive as this signal, which the bridge sends to its own executor thread.
# Nothing else signals the bridge with it: the bridge's other handlers use SIGALRM (timeout)
# and SIGINT/SIGTERM (shutdown), and tool.ts and bridge-manager.ts send only SIGINT, SIGTERM
# and SIGKILL.
_USE_SIGNAL_INTERRUPT = hasattr(signal, "pthread_kill") and hasattr(signal, "SIGUSR1")
_INTERRUPT_SIGNAL = signal.SIGUSR1 if _USE_SIGNAL_INTERRUPT else None


class _InterruptGate:
    """Stops the code running on the executor thread.

    The executor thread arms the gate just before exec() and disarms it right after.
    Each arm() starts a new execution number, and an interrupt names the execution it is
    for. A signal or exception that arrives after that execution ended matches no running
    execution, so it cannot reach the next one.

    POSIX: interrupt() sends _INTERRUPT_SIGNAL to the executor thread, and on_signal()
    raises KeyboardInterrupt there. A blocking call (sleep, socket read, waiting for a child
    process) returns EINTR, and CPython runs the handler before the call resumes, so the
    exception leaves the call. on_signal() never takes self._lock: the executor thread may
    hold it when the signal arrives.

    Windows: there are no per-thread signals, so interrupt() queues KeyboardInterrupt with
    PyThreadState_SetAsyncExc. It takes effect at the next bytecode, not inside a blocking call.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._running = False
        self._seq = 0  # number of the latest execution
        self._target: Optional[int] = None  # execution the pending interrupt is for
        self._executor_id: Optional[int] = None
        self._done = threading.Event()
        self._done.set()

    def arm(self) -> None:
        with self._lock:
            self._seq += 1
            self._executor_id = threading.get_ident()
            self._done = threading.Event()
            self._running = True

    def disarm(self) -> None:
        # Clear _running first: from here on on_signal() raises nothing.
        self._running = False
        with self._lock:
            self._target = None
            if not _USE_SIGNAL_INTERRUPT:
                # Cancel a KeyboardInterrupt that was queued but not raised yet.
                ctypes.pythonapi.PyThreadState_SetAsyncExc(
                    ctypes.c_ulong(threading.get_ident()), None
                )
            self._executor_id = None
            self._done.set()

    def on_signal(self) -> None:
        """Signal handler, runs on the executor thread. Must not take self._lock."""
        if self._running and self._target == self._seq:
            self._target = None
            raise KeyboardInterrupt

    def interrupt(self) -> str:
        """Return idle when nothing runs, interrupted when the code stopped in time,
        still_running when it did not stop within INTERRUPT_WAIT_S.
        """
        with self._lock:
            if not self._running:
                return "idle"
            done = self._done
            if _USE_SIGNAL_INTERRUPT:
                self._target = self._seq
                signal.pthread_kill(self._executor_id, _INTERRUPT_SIGNAL)
            else:
                ctypes.pythonapi.PyThreadState_SetAsyncExc(
                    ctypes.c_ulong(self._executor_id), ctypes.py_object(KeyboardInterrupt)
                )
        return "interrupted" if done.wait(INTERRUPT_WAIT_S) else "still_running"


_interrupt_gate = _InterruptGate()


def _on_interrupt_signal(signum, frame) -> None:
    _interrupt_gate.on_signal()


# =============================================================================
# CODE EXECUTION
# =============================================================================


class ExecutionTimeoutError(BaseException):
    """Raised when code execution exceeds timeout.

    BaseException, so `except Exception` in user code cannot swallow the timeout.
    """

    pass


def _timeout_handler(signum, frame):
    """Signal handler for execution timeout."""
    raise ExecutionTimeoutError("Code execution timed out")


class _ThreadTimeout:
    """Execution timeout for platforms without SIGALRM (Windows).

    A timer thread calls _thread.interrupt_main(), which runs the SIGINT handler
    on the main thread at the next bytecode boundary. That handler raises
    ExecutionTimeoutError only while the timer is armed, so a timer that fires
    after the code has finished cannot leak an exception. A blocking C call is
    interrupted only when it returns.
    """

    def __init__(self, seconds: float) -> None:
        self._lock = threading.Lock()
        self._armed = False
        self._posted = False
        self._delivered = threading.Event()
        self._timer = threading.Timer(seconds, self._fire)
        self._timer.daemon = True

    def start(self) -> None:
        self._armed = True
        self._timer.start()

    def _fire(self) -> None:
        with self._lock:
            if self._armed:
                self._posted = True
                _thread.interrupt_main()

    def on_sigint(self, signum, frame) -> None:
        # Runs on the main thread and must not take self._lock: stop() may hold it.
        self._delivered.set()
        if self._armed:
            raise ExecutionTimeoutError("Code execution timed out")

    def stop(self) -> None:
        """Disarm the timer. Afterwards no interrupt raises ExecutionTimeoutError."""
        with self._lock:
            self._armed = False
            posted = self._posted
        self._timer.cancel()
        if posted:
            # An interrupt may still be queued. Wait until on_sigint consumes it
            # while it is still installed, so it cannot arrive after restore.
            deadline = time.monotonic() + 1.0
            while not self._delivered.is_set() and time.monotonic() < deadline:
                time.sleep(0.001)


def execute_code(
    code: str,
    namespace: Dict[str, Any],
    timeout: Optional[float] = None,
) -> Dict[str, Any]:
    """Execute Python code and capture output.

    Args:
        code: Python code to execute
        namespace: Execution namespace (modified in place)
        timeout: Maximum execution time in seconds (None = no limit)

    Returns:
        Dict with success, stdout, stderr, exception info
    """
    stdout_capture = BoundedStringIO()
    stderr_capture = BoundedStringIO()

    result = {
        "success": False,
        "stdout": "",
        "stderr": "",
        "stdout_truncated": False,
        "stderr_truncated": False,
        "exception": None,
        "exception_type": None,
        "traceback": None,
    }

    # Set up timeout: SIGALRM on Unix, a timer thread where SIGALRM does not exist.
    # The timeout is disarmed in the inner finally, which runs before any except
    # clause. A limit that expires while an error is being handled cannot
    # interrupt the handler, so the bridge survives and the session keeps state.
    old_alarm_handler = None
    timer: Optional[_ThreadTimeout] = None
    old_sigint_handler = None
    try:
        try:
            if timeout and _HAS_SIGALRM:
                old_alarm_handler = signal.signal(signal.SIGALRM, _timeout_handler)
                signal.alarm(int(timeout))
            elif timeout:
                timer = _ThreadTimeout(timeout)
                old_sigint_handler = signal.signal(signal.SIGINT, timer.on_sigint)
                timer.start()

            # Redirect stdout/stderr for user code
            with contextlib.redirect_stdout(stdout_capture), contextlib.redirect_stderr(
                stderr_capture
            ):
                # Parse and validate before compiling so blocked operations fail
                # without running any user code.
                tree = ast.parse(code, "<gyoshu>", "exec")
                validate_user_code_ast(tree)

                # Compile code for better error messages
                compiled = compile(tree, "<gyoshu>", "exec")

                # Execute in provided namespace; interrupt() can stop it only inside this block
                try:
                    _interrupt_gate.arm()
                    exec(compiled, namespace)
                finally:
                    _interrupt_gate.disarm()

            result["success"] = True
        finally:
            if timer is not None:
                timer.stop()
            if timeout and _HAS_SIGALRM:
                signal.alarm(0)

    except ExecutionTimeoutError as e:
        result["exception"] = str(e)
        result["exception_type"] = "TimeoutError"
        result["traceback"] = "Execution timed out"

    except KeyboardInterrupt:
        result["exception"] = "Execution interrupted"
        result["exception_type"] = "KeyboardInterrupt"
        result["traceback"] = "Interrupted by user"

    except SyntaxError as e:
        result["exception"] = str(e)
        result["exception_type"] = "SyntaxError"
        result["traceback"] = "".join(
            traceback.format_exception(type(e), e, e.__traceback__)
        )

    except Exception as e:
        result["exception"] = str(e)
        result["exception_type"] = type(e).__name__
        result["traceback"] = "".join(
            traceback.format_exception(type(e), e, e.__traceback__)
        )

    finally:
        if old_sigint_handler is not None:
            signal.signal(signal.SIGINT, old_sigint_handler)
        if old_alarm_handler is not None:
            signal.signal(signal.SIGALRM, old_alarm_handler)

        # Runs on every path. An interrupt or SIGALRM that landed inside the inner finally
        # may have left the gate open; disarm() closes it.
        _interrupt_gate.disarm()

        result["stdout"] = stdout_capture.getvalue()
        result["stderr"] = stderr_capture.getvalue()
        result["stdout_truncated"] = stdout_capture.truncated
        result["stderr_truncated"] = stderr_capture.truncated

    return result


# =============================================================================
# REQUEST HANDLERS
# =============================================================================


def handle_execute(id: str, params: Dict[str, Any]) -> None:
    """Handle 'execute' method - run Python code.

    Params:
        code (str): Python code to execute
        timeout (float, optional): Timeout in seconds (default: 300)
    """
    code = params.get("code")
    if not code:
        send_response(
            id,
            error=make_error(ERROR_INVALID_PARAMS, "Missing required parameter: code"),
        )
        return

    if not isinstance(code, str):
        send_response(
            id,
            error=make_error(ERROR_INVALID_PARAMS, "Parameter 'code' must be a string"),
        )
        return

    timeout = params.get("timeout", 300)  # Default 5 minutes
    if not isinstance(timeout, (int, float)) or timeout <= 0:
        timeout = 300

    # Record start time
    start_time = time.time()
    started_at = datetime.now(timezone.utc).isoformat()

    # Execute the code
    exec_result = execute_code(
        code=code,
        namespace=_state.namespace,
        timeout=timeout,
    )

    # Calculate duration
    duration_ms = round((time.time() - start_time) * 1000, 2)

    # Parse markers from stdout
    markers = parse_markers(exec_result["stdout"])

    # Build response
    response = {
        "success": exec_result["success"],
        "stdout": exec_result["stdout"],
        "stderr": exec_result["stderr"],
        "stdout_truncated": exec_result.get("stdout_truncated", False),
        "stderr_truncated": exec_result.get("stderr_truncated", False),
        "markers": markers,
        "timing": {
            "started_at": started_at,
            "duration_ms": duration_ms,
        },
        "memory": get_memory_usage(),
    }

    # Add error info if failed
    if not exec_result["success"]:
        response["error"] = {
            "type": exec_result["exception_type"],
            "message": exec_result["exception"],
            "traceback": exec_result["traceback"],
        }

    send_response(id, result=response)


def handle_interrupt(id: str, params: Dict[str, Any]) -> None:
    """Handle 'interrupt' method - stop the running execute, keeping session state.

    Runs on a reader thread, so it is answered while execute holds the executor thread.
    """
    send_response(id, result={"status": _interrupt_gate.interrupt()})


def handle_reset(id: str, params: Dict[str, Any]) -> None:
    """Handle 'reset' method - clear namespace and state."""
    result = _state.reset()
    send_response(id, result=result)


def handle_get_state(id: str, params: Dict[str, Any]) -> None:
    """Handle 'get_state' method - return current state info."""
    result = _state.get_state()
    send_response(id, result=result)


def handle_ping(id: str, params: Dict[str, Any]) -> None:
    """Handle 'ping' method - health check."""
    send_response(
        id,
        result={
            "status": "ok",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        },
    )


# Method registry
HANDLERS: Dict[str, Callable[[str, Dict[str, Any]], None]] = {
    "execute": handle_execute,
    "interrupt": handle_interrupt,
    "reset": handle_reset,
    "get_state": handle_get_state,
    "ping": handle_ping,
}


# =============================================================================
# REQUEST PROCESSING
# =============================================================================

# Cap JSON-RPC request line size to prevent DoS (10MB)
MAX_REQUEST_LINE_BYTES = 10 * 1024 * 1024


def read_bounded_line(stream, max_bytes: int) -> Tuple[Optional[bytes], bool]:
    """Read a line with bounded byte count.

    Returns:
        Tuple of (line_bytes or None if EOF, was_oversized)
        - If EOF with no data: (None, False)
        - If line fits in limit: (bytes, False)
        - If line exceeded limit: (truncated_bytes, True)
    """
    data = bytearray()
    while len(data) < max_bytes:
        char = stream.read(1)
        if not char:
            # EOF - return what we have
            return (bytes(data) if data else None, False)
        if char == b"\n":
            # Normal line termination
            return (bytes(data), False)
        data.extend(char)

    # Limit exceeded - drain rest of line
    while True:
        char = stream.read(1)
        if not char or char == b"\n":
            break
    return (bytes(data[:max_bytes]), True)


def process_request(line: str) -> None:
    """Parse and handle a single JSON-RPC request."""
    request_id: Optional[str] = None

    try:
        # Parse JSON
        try:
            request = json.loads(line)
        except json.JSONDecodeError as e:
            send_response(None, error=make_error(ERROR_PARSE, f"Parse error: {e}"))
            return

        # Validate request structure
        if not isinstance(request, dict):
            send_response(
                None,
                error=make_error(
                    ERROR_INVALID_REQUEST, "Request must be a JSON object"
                ),
            )
            return

        # Extract id (may be null for notifications, but we require it)
        request_id = request.get("id")

        # Check jsonrpc version
        if request.get("jsonrpc") != JSON_RPC_VERSION:
            send_response(
                request_id,
                error=make_error(
                    ERROR_INVALID_REQUEST,
                    f"Invalid jsonrpc version, expected '{JSON_RPC_VERSION}'",
                ),
            )
            return

        # Extract method
        method = request.get("method")
        if not method or not isinstance(method, str):
            send_response(
                request_id,
                error=make_error(ERROR_INVALID_REQUEST, "Missing or invalid 'method'"),
            )
            return

        # Extract params (optional, default to empty dict)
        params = request.get("params", {})
        if not isinstance(params, dict):
            send_response(
                request_id,
                error=make_error(
                    ERROR_INVALID_PARAMS, "Parameter 'params' must be an object"
                ),
            )
            return

        # Find handler
        handler = HANDLERS.get(method)
        if not handler:
            send_response(
                request_id,
                error=make_error(ERROR_METHOD_NOT_FOUND, f"Method not found: {method}"),
            )
            return

        # Execute handler
        handler(request_id, params)

    except Exception as e:
        # Catch-all for unexpected errors
        send_response(
            request_id,
            error=make_error(
                ERROR_INTERNAL, f"Internal error: {e}", data=traceback.format_exc()
            ),
        )


# =============================================================================
# SOCKET SERVER
# =============================================================================


HAS_AF_UNIX = hasattr(socket_module, "AF_UNIX")


def safe_unlink_socket(socket_path: str) -> None:
    """Safely unlink a socket file, handling races and verifying type."""
    if not HAS_AF_UNIX:
        # No Unix sockets on this platform; just remove if exists
        try:
            os.unlink(socket_path)
        except OSError:
            pass
        return
    try:
        st = os.lstat(socket_path)
        if stat.S_ISSOCK(st.st_mode):
            os.unlink(socket_path)
    except FileNotFoundError:
        pass  # Already removed
    except OSError:
        pass  # Best effort


def _get_port_file(socket_path: str) -> str:
    """Return the path of the TCP port file derived from the socket path."""
    return os.path.join(os.path.dirname(socket_path), "bridge.port")


def _get_expected_parent_pid() -> Optional[int]:
    """Return the expected parent PID provided by the spawning Node process."""
    raw_value = os.environ.get("OMC_PARENT_PID")
    if not raw_value:
        return None

    try:
        parent_pid = int(raw_value)
    except ValueError:
        return None

    return parent_pid if parent_pid > 1 else None


def _bind_unix(server: socket_module.socket, socket_path: str) -> None:
    """Bind a Unix socket with umask and post-bind security checks."""
    safe_unlink_socket(socket_path)

    old_umask = os.umask(0o177)
    try:
        server.bind(socket_path)

        # Post-bind verification: ensure socket has expected ownership and mode
        try:
            st = os.lstat(socket_path)
            if not stat.S_ISSOCK(st.st_mode):
                raise RuntimeError(
                    f"Post-bind check failed: {socket_path} is not a socket"
                )
            if st.st_uid != os.getuid():
                raise RuntimeError(
                    f"Post-bind check failed: {socket_path} not owned by us"
                )
            mode = st.st_mode & 0o777
            if mode != 0o600:
                raise RuntimeError(
                    f"Post-bind check failed: {socket_path} has mode {oct(mode)}, expected 0o600"
                )
        except Exception:
            server.close()
            raise
    finally:
        os.umask(old_umask)


_WIN_SYNCHRONIZE = 0x00100000
_WIN_WAIT_TIMEOUT = 0x00000102


def _load_windows_kernel32() -> Any:
    """Load kernel32 with the process-synchronization signatures we need."""
    import ctypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    kernel32.WaitForSingleObject.restype = ctypes.c_uint32
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = ctypes.c_int
    return kernel32


def _watch_parent_windows(
    expected_parent_pid: int,
    stop_event: threading.Event,
    kernel32: Optional[Any] = None,
) -> bool:
    """Wait for a Windows parent process to exit.

    Returns True when the expected parent has exited (or cannot be opened or
    queried), and False when stop_event stopped the watcher. Windows does not
    update getppid() when a parent dies, and a venv launcher makes getppid()
    differ from OMC_PARENT_PID, so liveness is checked through a process handle.
    """
    if kernel32 is None:
        kernel32 = _load_windows_kernel32()

    handle = kernel32.OpenProcess(_WIN_SYNCHRONIZE, 0, int(expected_parent_pid))
    if not handle:
        return True

    try:
        while not stop_event.wait(PARENT_WATCH_INTERVAL_S):
            wait_result = kernel32.WaitForSingleObject(handle, 0)
            if wait_result == _WIN_WAIT_TIMEOUT:
                continue
            # WAIT_OBJECT_0 means the process exited; anything else means
            # liveness could not be confirmed, so fail closed and shut down.
            return True
        return False
    finally:
        kernel32.CloseHandle(handle)


def _watch_parent_posix(
    expected_parent_pid: int, stop_event: threading.Event
) -> bool:
    """Poll getppid() until the original parent is gone or stop_event is set."""
    while not stop_event.wait(PARENT_WATCH_INTERVAL_S):
        current_parent_pid = os.getppid()
        if current_parent_pid <= 1 or current_parent_pid != expected_parent_pid:
            return True
    return False


def run_socket_server(socket_path: str) -> None:
    """Run the JSON-RPC server over Unix socket or TCP localhost fallback."""
    port_file: Optional[str] = None
    stop_event = threading.Event()
    expected_parent_pid = _get_expected_parent_pid()

    if HAS_AF_UNIX:
        server = socket_module.socket(socket_module.AF_UNIX, socket_module.SOCK_STREAM)
        _bind_unix(server, socket_path)
        server.settimeout(PARENT_WATCH_INTERVAL_S)
        server.listen(1)
        print(
            f"[gyoshu_bridge] Socket server started at {socket_path}, PID={os.getpid()}",
            file=sys.stderr,
        )
    else:
        # TCP localhost fallback (Windows / platforms without AF_UNIX)
        server = socket_module.socket(socket_module.AF_INET, socket_module.SOCK_STREAM)
        server.setsockopt(socket_module.SOL_SOCKET, socket_module.SO_REUSEADDR, 1)
        server.settimeout(PARENT_WATCH_INTERVAL_S)
        server.bind(("127.0.0.1", 0))
        port = server.getsockname()[1]
        server.listen(1)
        port_file = _get_port_file(socket_path)
        with open(port_file, "w") as f:
            f.write(str(port))
        print(
            f"[gyoshu_bridge] TCP server started on 127.0.0.1:{port}, PID={os.getpid()}",
            file=sys.stderr,
        )

    sys.stderr.flush()

    def request_shutdown(message: str) -> None:
        if stop_event.is_set():
            return
        stop_event.set()
        print(message, file=sys.stderr)
        sys.stderr.flush()

        try:
            server.close()
        except OSError:
            pass

    def shutdown_handler(signum, frame):
        request_shutdown("[gyoshu_bridge] Shutdown signal received")

    signal.signal(signal.SIGTERM, shutdown_handler)
    signal.signal(signal.SIGINT, shutdown_handler)
    if _USE_SIGNAL_INTERRUPT:
        signal.signal(_INTERRUPT_SIGNAL, _on_interrupt_signal)

    if expected_parent_pid is not None:

        def watch_parent() -> None:
            if os.name == "nt":
                parent_exited = _watch_parent_windows(expected_parent_pid, stop_event)
            else:
                parent_exited = _watch_parent_posix(expected_parent_pid, stop_event)
            if parent_exited:
                request_shutdown(
                    "[gyoshu_bridge] Parent process exited; shutting down bridge"
                )
                return

        parent_watch = threading.Thread(target=watch_parent, daemon=True)
        parent_watch.start()

    def accept_connections() -> None:
        try:
            while not stop_event.is_set():
                try:
                    conn, addr = server.accept()
                except socket_module.timeout:
                    continue
                except OSError:
                    if stop_event.is_set():
                        break
                    raise
                # TCP security: only accept connections from localhost
                if not HAS_AF_UNIX and addr and addr[0] != "127.0.0.1":
                    conn.close()
                    continue
                threading.Thread(target=_serve_connection, args=(conn,), daemon=True).start()
        except Exception as e:
            if not stop_event.is_set():
                print(f"[gyoshu_bridge] Server error: {e}", file=sys.stderr)
                traceback.print_exc(file=sys.stderr)
            request_shutdown("[gyoshu_bridge] Accept failed; shutting down bridge")

    threading.Thread(target=accept_connections, daemon=True).start()

    try:
        # Requests run on this thread, so the SIGALRM timeout keeps working.
        while not stop_event.is_set():
            try:
                channel, conn, kind, line = _work.get(timeout=PARENT_WATCH_INTERVAL_S)
            except queue.Empty:
                continue
            if kind == _CLOSE:
                try:
                    conn.close()
                except OSError:
                    pass
                continue
            _channel.current = channel
            try:
                if kind == _OVERSIZED:
                    send_response(
                        None, error=make_error(ERROR_INVALID_REQUEST, "Request too large")
                    )
                else:
                    process_request(line)
            except KeyboardInterrupt:
                # An interrupt that landed after its execute had ended; nothing is running to stop.
                pass
            except Exception as e:
                print(f"[gyoshu_bridge] Connection error: {e}", file=sys.stderr)
                traceback.print_exc(file=sys.stderr)
    except Exception as e:
        if not stop_event.is_set():
            print(f"[gyoshu_bridge] Server error: {e}", file=sys.stderr)
            traceback.print_exc(file=sys.stderr)
    finally:
        server.close()
        if HAS_AF_UNIX:
            safe_unlink_socket(socket_path)
        elif port_file:
            try:
                os.unlink(port_file)
            except OSError:
                pass


# Work for the executor thread, in arrival order: (channel, conn, kind, line).
_REQUEST = "request"
_OVERSIZED = "oversized"
_CLOSE = "close"
_work: "queue.Queue" = queue.Queue()


def _is_interrupt_request(line: str) -> bool:
    """True when the line is an interrupt request. Checked on the reader thread."""
    if '"interrupt"' not in line:
        return False
    try:
        request = json.loads(line)
    except ValueError:
        return False
    return isinstance(request, dict) and request.get("method") == "interrupt"


def _serve_connection(conn: socket_module.socket) -> None:
    """Read one client connection on its own thread.

    interrupt is answered on this thread, so it reaches the gate while the executor
    thread is busy. Every other request is queued for the executor thread, which answers
    in arrival order. The executor closes the connection after the queued answers.
    """
    channel = _Channel(conn.makefile("w", buffering=1, encoding="utf-8"))
    _channel.current = channel
    try:
        reader = conn.makefile("rb")
        while True:
            line_bytes, was_oversized = read_bounded_line(
                reader, MAX_REQUEST_LINE_BYTES
            )
            if line_bytes is None:
                break
            if was_oversized:
                _work.put((channel, conn, _OVERSIZED, None))
                continue
            line = line_bytes.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            if _is_interrupt_request(line):
                process_request(line)
            else:
                _work.put((channel, conn, _REQUEST, line))
    except Exception as e:
        print(f"[gyoshu_bridge] Connection error: {e}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
    finally:
        _work.put((channel, conn, _CLOSE, None))


# =============================================================================
# MAIN
# =============================================================================


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Gyoshu Python Bridge - JSON-RPC 2.0 over Unix Socket / TCP"
    )
    parser.add_argument(
        "socket_path",
        nargs="?",
        help="Unix socket path (or base path for TCP port file on Windows)",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()

    if not args.socket_path:
        print("Usage: gyoshu_bridge.py <socket_path>", file=sys.stderr)
        print("Example: gyoshu_bridge.py /tmp/gyoshu.sock", file=sys.stderr)
        sys.exit(1)

    run_socket_server(args.socket_path)


if __name__ == "__main__":
    main()
