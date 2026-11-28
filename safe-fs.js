const fs = require('fs');
const path = require('path');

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

function isInsideRoot(root, target) {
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

function readTextFile(root, file) {
  assertSafeFile(root, file);
  return fs.readFileSync(file, 'utf8');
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
  fs.writeFileSync(file, content, exclusive ? { flag: 'wx' } : undefined);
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
  if (lstatOrNull(root) === null) {
    fs.mkdirSync(root, { recursive: true });
  }
  if (!isInsideRoot(root, directory)) {
    throw new Error(`Refusing to use a directory outside ${root}: ${directory}`);
  }
  fs.mkdirSync(directory, { recursive: true });
}

module.exports = { readTextFile, readTextFileIfExists, writeTextFile, createTextFileIfMissing, ensureDirectory, lstatOrNull };
