const fs = require('fs');
const path = require('path');

/**
 * Tells whether files are tracked by git, by reading the repository's index file (`.git/index`) directly.
 * No git process is started: running git in an untrusted repository can execute commands from its config.
 * Covers index versions 2 to 4 and sparse directory entries; a split index, an index larger than
 * MAX_INDEX_BYTES or an unreadable one (also an entry path above MAX_PATH_BYTES) counts as "not tracked".
 */

const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_GITFILE_BYTES = 4096;
const HEADER_BYTES = 12;
const ENTRY_FIXED_BYTES = 62;
const EXTENDED_FLAG = 0x4000;
const NAME_LENGTH_MASK = 0xfff;
// PATH_MAX on Linux; a longer entry path means a crafted index, and v4 prefix compression would let it grow without bound
const MAX_PATH_BYTES = 4096;

function regularFileSize(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** The git directory and work tree root for `startDir`: the closest `.git` folder, or a `.git` file (`gitdir: …`) of a worktree or submodule. */
function findRepository(startDir) {
  for (let dir = path.resolve(startDir); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    let stat = null;
    try {
      stat = fs.statSync(dotGit);
    } catch {
      // no .git here
    }
    if (stat?.isDirectory()) {
      return { gitDir: dotGit, workTree: dir };
    }
    if (stat?.isFile() && stat.size <= MAX_GITFILE_BYTES) {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      return pointer ? { gitDir: path.resolve(dir, pointer[1]), workTree: dir } : null;
    }
    if (path.dirname(dir) === dir) {
      return null;
    }
  }
}

/** Git's offset varint (index v4 path prefix lengths): returns `[value, nextOffset]`. */
function readVarint(buffer, offset) {
  let byte = buffer[offset++];
  let value = byte & 0x7f;
  while (byte & 0x80) {
    byte = buffer[offset++];
    value = ((value + 1) * 128) + (byte & 0x7f);
  }
  return [value, offset];
}

/**
 * Paths of the entries in an index file, `/`-separated and relative to the work tree, one at a time
 * (only the previous path is kept, which v4 prefix compression needs). Throws for a path above MAX_PATH_BYTES.
 */
function* indexPaths(buffer) {
  if (buffer.length < HEADER_BYTES || buffer.toString('latin1', 0, 4) !== 'DIRC') {
    return;
  }
  const version = buffer.readUInt32BE(4);
  const count = buffer.readUInt32BE(8);
  if (version < 2 || version > 4) {
    return;
  }

  let offset = HEADER_BYTES;
  let previous = Buffer.alloc(0);
  for (let index = 0; index < count && offset + ENTRY_FIXED_BYTES <= buffer.length; index++) {
    const entryStart = offset;
    const flags = buffer.readUInt16BE(offset + ENTRY_FIXED_BYTES - 2);
    offset += ENTRY_FIXED_BYTES + (version >= 3 && flags & EXTENDED_FLAG ? 2 : 0);

    let name;
    if (version === 4) {
      const [strip, nameStart] = readVarint(buffer, offset);
      const end = buffer.indexOf(0, nameStart);
      if (end < 0) {
        return;
      }
      if (Math.max(previous.length - strip, 0) + (end - nameStart) > MAX_PATH_BYTES) {
        throw new Error('Index entry path too long');
      }
      name = Buffer.concat([previous.subarray(0, Math.max(previous.length - strip, 0)), buffer.subarray(nameStart, end)]);
      offset = end + 1;
    } else {
      const length = flags & NAME_LENGTH_MASK;
      const end = length < NAME_LENGTH_MASK ? offset + length : buffer.indexOf(0, offset);
      if (end < 0 || end > buffer.length) {
        return;
      }
      if (end - offset > MAX_PATH_BYTES) {
        throw new Error('Index entry path too long');
      }
      name = buffer.subarray(offset, end);
      // v2/v3 entries are NUL-padded to a multiple of 8 bytes
      offset = entryStart + Math.ceil((end - entryStart + 1) / 8) * 8;
    }
    previous = name;
    yield name.toString('utf8');
  }
}

/**
 * The names in `fileNames` (files directly in `dir`) that are tracked by git. Compared ignoring case,
 * because on a case-insensitive file system a tracked `.ENV.DEV` is read when `.env.dev` is opened.
 */
function trackedFilesIn(dir, fileNames) {
  try {
    return trackedFilesInRepository(dir, fileNames);
  } catch {
    return new Set();
  }
}

function trackedFilesInRepository(dir, fileNames) {
  const repository = findRepository(dir);
  if (repository === null) {
    return new Set();
  }
  const indexFile = path.join(repository.gitDir, 'index');
  const size = regularFileSize(indexFile);
  if (size === null || size > MAX_INDEX_BYTES) {
    return new Set();
  }

  const prefix = path.relative(repository.workTree, path.resolve(dir)).split(path.sep).filter(Boolean).join('/');
  const wanted = new Map(fileNames.map((name) => [(prefix ? `${prefix}/${name}` : name).toLowerCase(), name]));
  const tracked = new Set();
  for (const entryPath of indexPaths(fs.readFileSync(indexFile))) {
    const entry = entryPath.toLowerCase();
    for (const [wantedPath, name] of wanted) {
      // a sparse index stores a whole directory outside the sparse cone as one `dir/` entry
      if (entry === wantedPath || (entry.endsWith('/') && wantedPath.startsWith(entry))) {
        tracked.add(name);
      }
    }
  }
  return tracked;
}

module.exports = { trackedFilesIn, indexPaths };
