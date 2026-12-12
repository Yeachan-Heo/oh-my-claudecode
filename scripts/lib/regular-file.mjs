/**
 * The reads and writes of the Jev state files: a file is read or written only when it is a regular file.
 *
 * A named pipe (FIFO), a device or a directory at the path is not read or written. Opening a FIFO for reading or for writing
 * waits for the other end, so a blocking open would hang the command or the hook. Every open here is made without waiting
 * (O_NONBLOCK, where the platform defines it), and the descriptor is checked with fstat after the open: a symbolic link is
 * followed and its target decides. A file that is not regular is closed and the call throws with the code ENOTREG; a missing
 * file throws ENOENT, as the open does. A writer that finds no reader on a FIFO fails at once (ENXIO) and writes nothing. A read whose
 * open is refused (ENXIO, for a device with no terminal behind it) is ENOTREG too when the path, followed through links, names
 * something that is not a regular file.
 * A directory is refused by the open itself for writing (EISDIR).
 */

import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";

/**
 * The open flags of a read: O_RDONLY, O_NONBLOCK and O_NOCTTY where the platform defines them (Windows does not define the first
 * and the last one). O_NOCTTY keeps a terminal at the path from becoming the controlling terminal of this process. Read at each
 * open, not when the module loads, so that loading the module never reads a constant of node:fs (a node:fs mock may not provide it).
 */
function readFlags() {
  return constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
}

/** The open flags of a write: O_WRONLY and O_CREAT, O_NONBLOCK and O_NOCTTY where defined, and O_APPEND for an append. */
function writeFlags(append) {
  return constants.O_WRONLY | constants.O_CREAT | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0) | (append ? constants.O_APPEND : 0);
}

function notRegular(path) {
  const error = new Error(`${path} is not a regular file`);
  error.code = "ENOTREG";
  return error;
}

/** The descriptor of a regular file, opened for reading without waiting for a writer. The caller closes it. */
export function openRegularFile(path) {
  let fd;
  try {
    fd = openSync(path, readFlags());
  } catch (error) {
    // A device can refuse the open itself (ENXIO for a terminal device with no controlling terminal): what the path names decides.
    if (error?.code !== "ENOENT" && namesOtherThanRegularFile(path)) throw notRegular(path);
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw notRegular(path);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// True when the path, followed through links, names an entry that is not a regular file. False for a regular file, a missing path, or
// a path that cannot be stat'ed. stat does not open the entry, so it never waits for a writer.
function namesOtherThanRegularFile(path) {
  try {
    return !statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The UTF-8 text of a regular file. Fails as openRegularFile does. */
export function readRegularFile(path) {
  const fd = openRegularFile(path);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Open a regular file for writing without waiting for a reader. A missing file is created with `mode`. Closed on refusal. */
function openRegularForWrite(path, mode, append) {
  const fd = openSync(path, writeFlags(append), mode);
  try {
    if (!fstatSync(fd).isFile()) throw notRegular(path);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Append `text` to a regular file (created with `mode` when missing, 0o666 as appendFileSync). Fails as openRegularFile does, and writes nothing then. */
export function appendRegularFile(path, text, mode = 0o666) {
  const fd = openRegularForWrite(path, mode, true);
  try {
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Replace the content of a regular file with `text` (created with `mode` when missing, 0o666 as writeFileSync). Fails as openRegularFile does. */
export function writeRegularFile(path, text, mode = 0o666) {
  const fd = openRegularForWrite(path, mode, false);
  try {
    ftruncateSync(fd, 0);
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}
