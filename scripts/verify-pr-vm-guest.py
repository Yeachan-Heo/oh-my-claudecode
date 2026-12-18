#!/usr/bin/env python3
"""Guest side of a verify-pr VM round. Standard library only.

`fetch-inputs` connects to the host input channel and receives three frames: the manifest
(`verify-pr-input-v1`), the scenario script and the git bundle. Each frame is an `OK <length>` line
followed by the payload. The manifest is checked before the bundle is requested. Nothing is promoted
into the output directory until every frame has been checked, so a refused transfer leaves no file.

Endpoints: `unix:<path>` or `vsock:<cid>:<port>`.
The protocol follows qwen-code's docs/design/2026-11-25-verify-pr-round-input-hardening.md (Apache-2.0).
"""
import argparse
import hashlib
import json
import os
import re
import socket
import sys
import tempfile

INPUT_SCHEMA = "verify-pr-input-v1"
MAX_BUNDLE_BYTES = 512 * 1024 * 1024
MAX_MANIFEST_BYTES = 64 * 1024
MAX_SCENARIO_BYTES = 1024 * 1024
CHUNK = 256 * 1024
HEADER_MAX = 32
IDLE_TIMEOUT_S = 60

MANIFEST_KEYS = {
    "schemaVersion", "runId", "repository", "pr", "baseOid", "headOid",
    "bundleSha256", "bundleBytes", "entropyHex",
}
RUN_ID = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
REPOSITORY = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SHA40 = re.compile(r"^[0-9a-f]{40}$")
SHA64 = re.compile(r"^[0-9a-f]{64}$")
FRAME_HEADER = re.compile(rb"OK ([0-9]{1,12})")


class ProtocolError(Exception):
    pass


def connect(endpoint):
    kind, _, rest = endpoint.partition(":")
    if kind == "unix" and rest:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.connect(rest)
    elif kind == "vsock":
        cid, _, port = rest.partition(":")
        if not (cid.isdigit() and port.isdigit()):
            raise ProtocolError("vsock endpoint must be vsock:<cid>:<port>")
        sock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        sock.connect((int(cid), int(port)))
    else:
        raise ProtocolError("endpoint must be unix:<path> or vsock:<cid>:<port>")
    sock.settimeout(IDLE_TIMEOUT_S)
    return sock


def check_budget(max_bundle_bytes):
    if not isinstance(max_bundle_bytes, int) or max_bundle_bytes <= 0:
        raise ProtocolError("--max-bundle-bytes must be a positive integer")
    if max_bundle_bytes > MAX_BUNDLE_BYTES:
        raise ProtocolError(
            f"--max-bundle-bytes {max_bundle_bytes} is above the 512 MiB guest limit ({MAX_BUNDLE_BYTES} bytes)"
        )


def read_header(sock):
    raw = bytearray()
    while True:
        byte = sock.recv(1)
        if not byte:
            raise ProtocolError("connection closed before a frame header")
        if byte == b"\n":
            break
        raw.extend(byte)
        if len(raw) > HEADER_MAX:
            raise ProtocolError("bad frame header: too long")
    match = FRAME_HEADER.fullmatch(bytes(raw))
    if not match:
        raise ProtocolError("bad frame header")
    return int(match.group(1))


def read_exact(sock, size, sink):
    got = 0
    while got < size:
        chunk = sock.recv(min(CHUNK, size - got))
        if not chunk:
            raise ProtocolError(f"truncated frame: got {got} of {size} bytes")
        sink(chunk)
        got += len(chunk)


def read_frame(sock, max_len):
    size = read_header(sock)
    if size == 0 or size > max_len:
        raise ProtocolError(f"frame of {size} bytes is outside 1..{max_len}")
    body = bytearray()
    read_exact(sock, size, body.extend)
    return bytes(body)


def reject_duplicates(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ProtocolError(f"manifest repeats the field {key}")
        value[key] = item
    return value


def reject_constant(name):
    raise ProtocolError(f"manifest contains {name}, which is not JSON")


def positive_int(value, name):
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0 or value > (2 ** 53 - 1):
        raise ProtocolError(f"manifest {name} must be a positive integer")
    return value


def parse_manifest(raw):
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=reject_duplicates, parse_constant=reject_constant)
    except (UnicodeDecodeError, ValueError) as error:
        raise ProtocolError("manifest is not valid UTF-8 JSON") from error
    if not isinstance(value, dict):
        raise ProtocolError("manifest must be a JSON object")
    for key in value:
        if key not in MANIFEST_KEYS:
            raise ProtocolError(f"manifest has an unknown field {key}")
    for key in sorted(MANIFEST_KEYS):
        if key not in value:
            raise ProtocolError(f"manifest is missing {key}")
    if value["schemaVersion"] != INPUT_SCHEMA:
        raise ProtocolError(f"manifest schemaVersion must be {INPUT_SCHEMA}")
    for field, pattern in (("runId", RUN_ID), ("repository", REPOSITORY)):
        if not isinstance(value[field], str) or not pattern.match(value[field]):
            raise ProtocolError(f"manifest {field} has the wrong format")
    for field in ("baseOid", "headOid"):
        if not isinstance(value[field], str) or not SHA40.match(value[field]):
            raise ProtocolError(f"manifest {field} must be 40 lowercase hex characters")
    for field in ("bundleSha256", "entropyHex"):
        if not isinstance(value[field], str) or not SHA64.match(value[field]):
            raise ProtocolError(f"manifest {field} must be 64 lowercase hex characters")
    value["pr"] = positive_int(value["pr"], "pr")
    value["bundleBytes"] = positive_int(value["bundleBytes"], "bundleBytes")
    if value["bundleBytes"] > MAX_BUNDLE_BYTES:
        raise ProtocolError("manifest bundleBytes is above the 512 MiB guest limit")
    return value


def write_temp(directory, data):
    fd, path = tempfile.mkstemp(dir=directory, prefix=".verify-input.", suffix=".tmp")
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    return path


def receive_bundle(sock, manifest, directory):
    declared = read_header(sock)
    if declared != manifest["bundleBytes"]:
        raise ProtocolError(
            f"bundle frame of {declared} bytes does not match the manifest bundleBytes {manifest['bundleBytes']}"
        )
    fd, path = tempfile.mkstemp(dir=directory, prefix=".round.bundle.", suffix=".tmp")
    digest = hashlib.sha256()
    try:
        with os.fdopen(fd, "wb") as handle:
            def sink(chunk):
                handle.write(chunk)
                digest.update(chunk)

            read_exact(sock, declared, sink)
            if sock.recv(1):
                raise ProtocolError("trailing bytes after the declared bundle payload")
            handle.flush()
            on_fd = os.fstat(handle.fileno())
            on_path = os.lstat(path)
            if (on_fd.st_dev, on_fd.st_ino) != (on_path.st_dev, on_path.st_ino) or on_fd.st_size != declared:
                raise ProtocolError("bundle file changed while it was written")
        if digest.hexdigest() != manifest["bundleSha256"]:
            raise ProtocolError("bundle sha256 does not match the manifest")
        return path
    except BaseException:
        remove_quietly(path)
        raise


def remove_quietly(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def fetch_inputs(endpoint, out_dir, max_bundle_bytes):
    check_budget(max_bundle_bytes)
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    staged = []
    try:
        sock = connect(endpoint)
        with sock:
            manifest_bytes = read_frame(sock, MAX_MANIFEST_BYTES)
            manifest = parse_manifest(manifest_bytes)
            if manifest["bundleBytes"] > max_bundle_bytes:
                raise ProtocolError(
                    f"manifest declares {manifest['bundleBytes']} bundle bytes, above the {max_bundle_bytes} budget"
                )
            scenario = read_frame(sock, MAX_SCENARIO_BYTES)
            staged.append((write_temp(out_dir, manifest_bytes), os.path.join(out_dir, "manifest.json")))
            staged.append((write_temp(out_dir, scenario), os.path.join(out_dir, "scenario.sh")))
            staged.append((receive_bundle(sock, manifest, out_dir), os.path.join(out_dir, "round.bundle")))
        for temp, final in staged:
            os.replace(temp, final)
        return manifest
    except BaseException:
        for temp, _ in staged:
            remove_quietly(temp)
        raise


def build_parser():
    parser = argparse.ArgumentParser(description="verify-pr VM guest client")
    commands = parser.add_subparsers(dest="command", required=True)
    fetch = commands.add_parser("fetch-inputs", help="receive and check the round inputs")
    fetch.add_argument("--input", required=True, help="unix:<path> or vsock:<cid>:<port>")
    fetch.add_argument("--out", required=True, help="directory for manifest.json, scenario.sh and round.bundle")
    fetch.add_argument("--max-bundle-bytes", type=int, default=MAX_BUNDLE_BYTES)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "fetch-inputs":
            fetch_inputs(args.input, args.out, args.max_bundle_bytes)
        return 0
    except (ProtocolError, OSError) as error:
        print(f"verify-pr-vm-guest: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
