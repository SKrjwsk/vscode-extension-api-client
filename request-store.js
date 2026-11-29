const fs = require('fs');
const path = require('path');
const safeFs = require('./safe-fs');
const { redactText, redactHeaderPairs } = require('./redact');

const REQUESTS_DIR_NAME = '.requests';
const REQUEST_SUFFIX = '.request.json';
const RESPONSES_DIR_NAME = '.responses';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const GITIGNORED_ENTRIES = ['.env', '.env.*', `${RESPONSES_DIR_NAME}/`];
const KNOWN_REQUEST_KEYS = ['name', 'method', 'url', 'headers', 'body'];
const SUMMARY_BYTES = 600;

/** The `.requests` directory that contains `file`. */
function requestsDirOf(file) {
  let dir = path.dirname(file);
  while (path.basename(dir) !== REQUESTS_DIR_NAME && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  return dir;
}

/**
 * Finds every `.requests` directory below `root` (including `root` itself).
 * Hidden directories other than `.requests` and `excludeDirs` are skipped; symlinks are not followed.
 */
async function findRequestsDirs(root, { excludeDirs, maxDepth }) {
  const excluded = new Set(excludeDirs);
  const found = [];

  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === REQUESTS_DIR_NAME) {
        found.push(path.join(dir, entry.name));
      } else if (depth < maxDepth && !entry.name.startsWith('.') && !excluded.has(entry.name)) {
        await walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  await walk(root, 0);
  return found;
}

/** Request files below a `.requests` directory (subfolders included), sorted; symlinks and `.responses` are skipped. */
async function listRequestFiles(requestsDir) {
  const files = [];

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== RESPONSES_DIR_NAME) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith(REQUEST_SUFFIX)) {
        files.push(full);
      }
    }
  }

  await walk(requestsDir);
  return files.sort();
}

function bodyText(body) {
  if (typeof body === 'string') {
    return body;
  }
  return body === undefined || body === null ? '' : JSON.stringify(body, null, 2);
}

/** Coerces parsed JSON into a well-formed request; an object `body` becomes its JSON text. */
function normalizeRequest(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const method = typeof source.method === 'string' ? source.method.toUpperCase() : 'GET';
  const headers = Array.isArray(source.headers) ? source.headers : [];
  return {
    name: typeof source.name === 'string' ? source.name : '',
    method: METHODS.includes(method) ? method : 'GET',
    url: typeof source.url === 'string' ? source.url : '',
    headers: headers
      .filter((header) => header && typeof header.name === 'string' && header.name.trim() !== '')
      .map((header) => ({
        name: header.name.trim(),
        value: typeof header.value === 'string' ? header.value : '',
        enabled: header.enabled !== false,
      })),
    body: bodyText(source.body),
  };
}

function readRawRequest(file) {
  const parsed = JSON.parse(safeFs.readTextFile(requestsDirOf(file), file));
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function readRequest(file) {
  return normalizeRequest(readRawRequest(file));
}

/**
 * Writes the request, keeping fields this extension does not know (an agent may add `description`).
 * An empty `name` is not written, so the displayed name keeps following the file name.
 * Returns false and leaves the file untouched when nothing changed (no formatting churn in git).
 */
function writeRequest(file, request) {
  const normalized = normalizeRequest(request);

  let existing = null;
  try {
    existing = readRawRequest(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  if (existing !== null && JSON.stringify(normalizeRequest(existing)) === JSON.stringify(normalized)) {
    return false;
  }

  const { name, ...rest } = normalized;
  const unknown = Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) => !KNOWN_REQUEST_KEYS.includes(key)));
  const content = { ...(name === '' ? {} : { name }), ...rest, ...unknown };
  safeFs.writeTextFile(requestsDirOf(file), file, JSON.stringify(content, null, 2) + '\n');
  return true;
}

/** Name for the tree: `name` field, else the file name without the suffix. */
function displayName(file, request) {
  return request.name || path.basename(file, REQUEST_SUFFIX);
}

function slugify(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'request';
}

/** Appends missing entries (secrets, saved responses) to `.requests/.gitignore`, creating the file if needed. */
function ensureGitignored(requestsDir) {
  safeFs.ensureDirectory(requestsDir, requestsDir);
  const gitignore = path.join(requestsDir, '.gitignore');
  const existing = safeFs.readTextFileIfExists(requestsDir, gitignore) ?? '';
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = GITIGNORED_ENTRIES.filter((entry) => !present.has(entry));
  if (missing.length > 0) {
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
    safeFs.writeTextFile(requestsDir, gitignore, `${existing}${separator}${missing.join('\n')}\n`);
  }
}

/** Local time as `YYYY-MM-DD_HH-MM-SS`, used in saved response file names. */
function fileTimestamp(date) {
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/** Node's flat `[name, value, name, value, ...]` list as `[[name, value], ...]`, original order and case. */
function headerPairs(rawHeaders) {
  const pairs = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    pairs.push([rawHeaders[index], rawHeaders[index + 1]]);
  }
  return pairs;
}

/** Folder with the saved responses of one request: `.requests/.responses/<folders of the request>/<request>/`. */
function responsesDirOf(requestFile) {
  const requestsDir = requestsDirOf(requestFile);
  return path.join(
    requestsDir,
    RESPONSES_DIR_NAME,
    path.relative(requestsDir, path.dirname(requestFile)),
    path.basename(requestFile, REQUEST_SUFFIX),
  );
}

/** Saved responses of a request, newest first (file names start with the timestamp). */
function listResponseFiles(requestFile) {
  const directory = responsesDirOf(requestFile);
  try {
    return fs.readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort()
      .reverse()
      .map((name) => path.join(directory, `${name}.json`));
  } catch {
    return [];
  }
}

/**
 * HTTP status and environment of a saved response, read from the first bytes only
 * (both are written before request, headers and body); `null` when absent or unreadable.
 */
function readResponseSummary(file) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'r');
    const head = Buffer.alloc(SUMMARY_BYTES);
    const text = head.toString('utf8', 0, fs.readSync(descriptor, head, 0, head.length, 0));
    const status = /"status":\s*(\d+)/.exec(text);
    const environment = /"environment":\s*"([^"]*)"/.exec(text);
    return { status: status ? Number(status[1]) : null, environment: environment ? environment[1] : null };
  } catch {
    return { status: null, environment: null };
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
}

/**
 * Saves the outcome of one send next to the requests: `.requests/.responses/<api>/<request>/<timestamp>.json`.
 * `snapshot` is what was sent (request with its `{{variables}}` unresolved, the environment, the preview URL
 * and the secret values); `outcome` is `{ response }` or `{ error }`. Secret values are masked everywhere.
 */
function writeResponseFile(requestFile, snapshot, outcome, { now = new Date() } = {}) {
  const requestsDir = requestsDirOf(requestFile);
  ensureGitignored(requestsDir);

  const directory = responsesDirOf(requestFile);
  safeFs.ensureDirectory(requestsDir, directory);

  const timestamp = fileTimestamp(now);
  let file = path.join(directory, `${timestamp}.json`);
  for (let suffix = 2; safeFs.lstatOrNull(file) !== null; suffix++) {
    file = path.join(directory, `${timestamp}-${suffix}.json`);
  }

  const { secrets } = snapshot;
  const { request } = snapshot;
  const sent = {
    name: request.name,
    method: request.method,
    url: request.url,
    resolvedUrl: snapshot.previewUrl,
    headers: request.headers,
    body: request.body,
  };

  const result = outcome.response
    ? {
      status: outcome.response.status,
      statusText: redactText(outcome.response.statusText, secrets),
      durationMs: outcome.response.durationMs,
      sizeBytes: outcome.response.sizeBytes,
      truncated: outcome.response.truncated,
      request: sent,
      headers: redactHeaderPairs(headerPairs(outcome.response.rawHeaders), secrets),
      body: redactText(outcome.response.body, secrets),
    }
    : { status: null, error: redactText(outcome.error, secrets), request: sent };

  const saved = { savedAt: now.toISOString(), environment: snapshot.environment, ...result };
  safeFs.writeTextFile(requestsDir, file, JSON.stringify(saved, null, 2) + '\n', { exclusive: true });
  return file;
}

/** Creates an empty request file in `folder` (default: `.requests` itself) and returns its path. */
function createRequestFile(requestsDir, name, folder = requestsDir) {
  ensureGitignored(requestsDir);
  safeFs.ensureDirectory(requestsDir, folder);

  const base = slugify(name);
  let file = path.join(folder, base + REQUEST_SUFFIX);
  for (let suffix = 2; safeFs.lstatOrNull(file) !== null; suffix++) {
    file = path.join(folder, `${base}-${suffix}${REQUEST_SUFFIX}`);
  }
  writeRequest(file, { name, method: 'GET', url: '', headers: [], body: '' });
  return file;
}

module.exports = {
  REQUESTS_DIR_NAME,
  REQUEST_SUFFIX,
  RESPONSES_DIR_NAME,
  METHODS,
  findRequestsDirs,
  listRequestFiles,
  normalizeRequest,
  readRequest,
  writeRequest,
  displayName,
  createRequestFile,
  ensureGitignored,
  writeResponseFile,
  listResponseFiles,
  readResponseSummary,
  requestsDirOf,
};
