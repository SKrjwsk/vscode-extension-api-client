const fs = require('fs');
const path = require('path');

// O_NOFOLLOW makes `open` fail on a symlink planted between the check and the open; it is 0 where the
// platform lacks it (Windows), where the lstat check alone applies. O_NONBLOCK keeps a FIFO from hanging the open.
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NON_BLOCKING = fs.constants.O_NONBLOCK ?? 0;

/**
 * File access that never follows symlinks out of a root directory (the `.requests` folder).
 * The extension host runs as the user, possibly outside the sandbox of a coding agent, so a symlink
 * planted inside `.requests` must not turn a read or a write into access to files elsewhere.
 */

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** Real path of the closest ancestor of `target` that exists (the target itself when it exists). */
function realpathOfClosestExisting(target) {
  let current = path.resolve(target);
  while (lstatOrNull(current) === null && path.dirname(current) !== current) {
    current = path.dirname(current);
  }
  return fs.realpathSync(current);
}

/** A root that is itself a symlink would move the whole barrier (realpath against realpath) to its target. */
function assertRootIsNotSymlink(root) {
  if (lstatOrNull(root)?.isSymbolicLink()) {
    throw new Error(`Refusing to use a symlinked directory: ${root}`);
  }
}

function isInsideRoot(root, target) {
  assertRootIsNotSymlink(root);
  const realRoot = fs.realpathSync(root);
  const realTarget = realpathOfClosestExisting(target);
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

/** Throws unless `file` lies inside `root` and is not a symlink or another non-regular file. */
function assertSafeFile(root, file) {
  if (!isInsideRoot(root, path.dirname(file))) {
    throw new Error(`Refusing to access a path outside ${root}: ${file}`);
  }
  const stat = lstatOrNull(file);
  if (stat !== null && !stat.isFile()) {
    throw new Error(`Refusing to follow a symlink or non-regular file: ${file}`);
  }
}

/** Opens `file` without following a symlink in its last component and checks that a regular file was opened. */
function openRegularFile(file, flags) {
  const descriptor = fs.openSync(file, flags | NO_FOLLOW | NON_BLOCKING, 0o666);
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new Error(`Refusing to follow a symlink or non-regular file: ${file}`);
    }
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

function readTextFile(root, file) {
  assertSafeFile(root, file);
  const descriptor = openRegularFile(file, fs.constants.O_RDONLY);
  try {
    return fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

/** The first `bytes` bytes of `file` as text, with the same checks as `readTextFile`. */
function readTextHead(root, file, bytes) {
  assertSafeFile(root, file);
  const descriptor = openRegularFile(file, fs.constants.O_RDONLY);
  try {
    const head = Buffer.alloc(bytes);
    return head.toString('utf8', 0, fs.readSync(descriptor, head, 0, bytes, 0));
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Names of the regular files directly in `directory` inside `root` (symlinks skipped); empty when it does not exist. */
function listRegularFiles(root, directory) {
  if (lstatOrNull(directory) === null || !isInsideRoot(root, directory)) {
    return [];
  }
  return fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
}

/** Contents of `file`, or null when it does not exist; throws for symlinks and paths outside `root`. */
function readTextFileIfExists(root, file) {
  if (lstatOrNull(file) === null) {
    return null;
  }
  return readTextFile(root, file);
}

/** Writes `file`; with `exclusive` the write fails when the file already exists. */
function writeTextFile(root, file, content, { exclusive = false } = {}) {
  assertSafeFile(root, file);
  const { O_WRONLY, O_CREAT, O_EXCL, O_TRUNC } = fs.constants;
  const descriptor = openRegularFile(file, O_WRONLY | O_CREAT | (exclusive ? O_EXCL : O_TRUNC));
  try {
    fs.writeFileSync(descriptor, content);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Creates `file` with `content` unless it already exists; returns whether it was created. */
function createTextFileIfMissing(root, file, content) {
  if (lstatOrNull(file) !== null) {
    return false;
  }
  writeTextFile(root, file, content, { exclusive: true });
  return true;
}

/**
 * Creates `directory` (and parents) inside `root`. The check runs before anything is created,
 * so a symlinked parent cannot make `mkdir` build folders outside `root`.
 */
function ensureDirectory(root, directory) {
  assertRootIsNotSymlink(root);
  if (lstatOrNull(root) === null) {
    fs.mkdirSync(root, { recursive: true });
  }
  if (!isInsideRoot(root, directory)) {
    throw new Error(`Refusing to use a directory outside ${root}: ${directory}`);
  }
  fs.mkdirSync(directory, { recursive: true });
}

module.exports = { readTextFile, readTextHead, listRegularFiles, readTextFileIfExists, writeTextFile, createTextFileIfMissing, ensureDirectory, lstatOrNull };
