const fs = require('fs');
const path = require('path');
const { domainToASCII, domainToUnicode } = require('url');
const safeFs = require('./safe-fs');

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;
const ANY_PLACEHOLDER = /\{\{[^{}]*\}\}/g;
const DYNAMIC_PLACEHOLDER = /\{\{\s*\$[\w.-]+\s*\}\}/g;
const ANY_PLACEHOLDER_ONCE = /\{\{[^{}]*\}\}/;
const DYNAMIC_PLACEHOLDER_ONCE = /\{\{\s*\$[\w.-]+\s*\}\}/;
const NAMED_PLACEHOLDER = /^\{\{\s*([\w.-]+)\s*\}\}$/;
const VARIABLE_NAME = /^[\w.-]+$/;
const PLACEHOLDER_IN_VALUE = '{{...}} inside a variable value';
const SHARED_FILE = 'env.json';
const SECRET_FILE = '.env';
const ALLOWED_HOSTS_KEY = 'allowedHosts';
const ENVIRONMENT_NAME = /^[\w-]+$/;
const ENVIRONMENT_SHARED_FILE = /^env\.([\w-]+)\.json$/;
const ENVIRONMENT_SECRET_FILE = /^\.env\.([\w-]+)$/;
const PRODUCTION_NAME = /^(prod|production|prd|live)\d*$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Dotenv subset: `NAME=value` lines, `#` comments (also after a value), optional `export`, optional quotes. */
function parseDotenv(text) {
  const variables = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, '');
    const separator = line.indexOf('=');
    if (line === '' || line.startsWith('#') || separator < 1) {
      continue;
    }
    const rawValue = line.slice(separator + 1).trim();
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(rawValue);
    const value = quoted ? quoted[2] : rawValue.replace(/\s+#.*$/, '');
    variables[line.slice(0, separator).trim()] = value;
  }
  return variables;
}

/** Variables of a flat JSON file; a broken file is reported through `problems` instead of silently ignored. */
function readJsonVariables(requestsDir, fileName, problems) {
  try {
    const text = safeFs.readTextFileIfExists(requestsDir, path.join(requestsDir, fileName));
    if (text === null) {
      return {};
    }
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      problems.push(`${fileName}: expected a JSON object`);
      return {};
    }
    return Object.fromEntries(Object.entries(parsed).map(([name, value]) => [name, String(value)]));
  } catch (error) {
    problems.push(`${fileName}: ${error instanceof SyntaxError ? 'invalid JSON' : error.message}`);
    return {};
  }
}

function readDotenvVariables(requestsDir, fileName, problems) {
  try {
    const text = safeFs.readTextFileIfExists(requestsDir, path.join(requestsDir, fileName));
    return text === null ? {} : parseDotenv(text);
  } catch (error) {
    problems.push(`${fileName}: ${error.message}`);
    return {};
  }
}

function splitHosts(text) {
  return text.split(/[\s,]+/).map((host) => host.trim().toLowerCase()).filter(Boolean);
}

/** Environment names found next to the requests: from `env.<name>.json` and `.env.<name>` files, sorted. */
function listEnvironments(requestsDir) {
  let names;
  try {
    names = fs.readdirSync(requestsDir);
  } catch {
    return [];
  }
  const found = new Set();
  for (const name of names) {
    const match = ENVIRONMENT_SHARED_FILE.exec(name) ?? ENVIRONMENT_SECRET_FILE.exec(name);
    if (match) {
      found.add(match[1]);
    }
  }
  return [...found].sort();
}

function isProductionEnvironment(name) {
  return name !== null && PRODUCTION_NAME.test(name);
}

/**
 * Variables of a project; a later source overrides an earlier one:
 * `env.json` → `env.<environment>.json` (committed, public) → `.env` → `.env.<environment>` (gitignored secrets).
 * Names that come from a secrets file are secrets; `sources` names the file each value comes from.
 * The reserved `allowedHosts` entry of each secrets file lists the hosts the secrets of that same file
 * may be sent to (`allowedHostsByFile`), so one file can never widen the hosts of another file's secrets.
 */
function loadContext(requestsDir, environment = null) {
  const problems = [];
  const named = environment !== null && ENVIRONMENT_NAME.test(environment) ? environment : null;
  const values = {};
  const sources = {};
  const secretNames = new Set();
  const allowedHostsByFile = {};
  const addLayer = (fileName, layer, secret) => {
    for (const [name, value] of Object.entries(layer)) {
      values[name] = value;
      sources[name] = fileName;
      if (secret) {
        secretNames.add(name);
      }
    }
  };
  const addSecretsLayer = (fileName) => {
    const layer = readDotenvVariables(requestsDir, fileName, problems);
    allowedHostsByFile[fileName] = splitHosts(layer[ALLOWED_HOSTS_KEY] ?? '');
    delete layer[ALLOWED_HOSTS_KEY];
    addLayer(fileName, layer, true);
  };

  addLayer(SHARED_FILE, readJsonVariables(requestsDir, SHARED_FILE, problems), false);
  if (named) {
    addLayer(`env.${named}.json`, readJsonVariables(requestsDir, `env.${named}.json`, problems), false);
  }
  addSecretsLayer(SECRET_FILE);
  if (named) {
    addSecretsLayer(`${SECRET_FILE}.${named}`);
  }

  return { values, secretNames, sources, allowedHostsByFile, problems };
}

/** Secret variables as `{ name: value }`, used to mask saved responses. */
function secretValuesOf(context) {
  return Object.fromEntries([...context.secretNames].map((name) => [name, context.values[name]]));
}

function substitute(text, context, usage) {
  return text.replace(PLACEHOLDER, (placeholder, name) => {
    if (!Object.hasOwn(context.values, name)) {
      usage.missing.add(name);
      return placeholder;
    }
    if (context.secretNames.has(name)) {
      usage.secrets.add(name);
    }
    return context.values[name];
  });
}

/**
 * One `{{...}}` placeholder with its state: `public` (shown with its value), `secret` (value hidden),
 * `missing` (no value in the active sources) or `invalid` (not a variable name, e.g. `{{$guid}}`).
 * Secrets keep their `{{name}}` text, so a secret value never leaves this function.
 */
function placeholderSegment(placeholder, context) {
  const named = NAMED_PLACEHOLDER.exec(placeholder);
  if (!named) {
    return { text: placeholder, state: 'invalid' };
  }
  const name = named[1];
  if (!Object.hasOwn(context.values, name)) {
    return { text: placeholder, name, state: 'missing' };
  }
  if (context.secretNames.has(name)) {
    return { text: placeholder, name, state: 'secret', source: context.sources[name] };
  }
  return { text: context.values[name], name, state: 'public', source: context.sources[name] };
}

/** The URL split into plain text and placeholder segments; joined, their texts give `previewUrl`. */
function urlSegments(url, context) {
  const segments = [];
  let last = 0;
  for (const match of url.matchAll(ANY_PLACEHOLDER)) {
    if (match.index > last) {
      segments.push({ text: url.slice(last, match.index) });
    }
    segments.push(placeholderSegment(match[0], context));
    last = match.index + match[0].length;
  }
  if (last < url.length) {
    segments.push({ text: url.slice(last) });
  }
  return segments;
}

/** URL with public variables filled in and secrets left as `{{name}}`: safe to show and to save. */
function previewUrl(url, context) {
  return urlSegments(url, context).map((segment) => segment.text).join('');
}

/**
 * Replaces `{{name}}` in URL, enabled headers and body. `missing` lists each undefined variable once by
 * name, plus placeholders that can never resolve: invalid ones in URL or headers and `{{$dynamic}}` ones
 * in the body. A placeholder that only appears after substitution (inside a variable value) is reported
 * as a fixed marker, so no part of a value is ever listed. `secrets` lists the secret variables used.
 */
function resolveRequest(request, context) {
  const usage = { missing: new Set(), secrets: new Set() };
  const enabledHeaders = request.headers.filter((header) => header.enabled);
  const resolved = {
    method: request.method,
    url: substitute(request.url, context, usage),
    headers: enabledHeaders.map((header) => ({
      name: substitute(header.name, context, usage),
      value: substitute(header.value, context, usage),
    })),
    body: substitute(request.body, context, usage),
  };

  const templates = [request.url, ...enabledHeaders.flatMap((header) => [header.name, header.value])];
  templates
    .flatMap((text) => text.match(ANY_PLACEHOLDER) ?? [])
    .filter((placeholder) => !NAMED_PLACEHOLDER.test(placeholder))
    .forEach((placeholder) => usage.missing.add(placeholder));
  (request.body.match(DYNAMIC_PLACEHOLDER) ?? []).forEach((placeholder) => usage.missing.add(placeholder));

  const sendable = [resolved.url, ...resolved.headers.flatMap((header) => [header.name, header.value])];
  const leftover = sendable.some((text) => ANY_PLACEHOLDER_ONCE.test(text)) || DYNAMIC_PLACEHOLDER_ONCE.test(resolved.body);
  if (usage.missing.size === 0 && leftover) {
    usage.missing.add(PLACEHOLDER_IN_VALUE);
  }

  return { resolved, missing: [...usage.missing], secrets: [...usage.secrets] };
}

/**
 * Hints for undefined variables: the environments that define each one and whether it is a secret
 * there. Only names and flags are returned, never values, so the result may go to the webview.
 */
function describeMissing(requestsDir, missing) {
  const defined = listEnvironments(requestsDir).map((environment) => ({ environment, context: loadContext(requestsDir, environment) }));
  return missing.map((name) => {
    const environments = defined
      .filter(({ context }) => Object.hasOwn(context.values, name))
      .map(({ environment, context }) => ({
        name: environment,
        secret: context.secretNames.has(name),
        production: isProductionEnvironment(environment),
      }));
    return {
      name,
      valid: VARIABLE_NAME.test(name),
      secret: environments.some((environment) => environment.secret),
      environments,
    };
  });
}

function isHostAllowed(host, allowedHosts) {
  return allowedHosts.some((allowed) => (allowed.startsWith('*.') ? host.endsWith(allowed.slice(1)) : host === allowed));
}

function comparable(text) {
  return text.normalize('NFKC').toLowerCase();
}

function percentDecoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Whether a secret value went into the host. The URL parser lowercases the host, decodes `%xx` and turns
 * non-ASCII labels into punycode, so the value is compared ignoring case, decoded and in punycode.
 */
function hostContainsSecret(host, secretValues) {
  const hostForms = [host, domainToUnicode(host)].map(comparable);
  return secretValues.some((value) => [value, percentDecoded(value), domainToASCII(value)]
    .filter(Boolean)
    .map(comparable)
    .some((valueForm) => hostForms.some((hostForm) => hostForm.includes(valueForm))));
}

function placeholdersOf(names) {
  return names.map((name) => `{{${name}}}`).join(', ');
}

/** Used secrets grouped by the secrets file they come from: `[[fileName, [name, ...]], ...]`. */
function secretsBySource(secrets, context) {
  const groups = new Map();
  for (const name of secrets) {
    const fileName = context.sources[name];
    groups.set(fileName, [...(groups.get(fileName) ?? []), name]);
  }
  return [...groups];
}

/** Why the secrets of one file may not go to `host`, or null. */
function sourceViolation(fileName, names, host, shownHost, context, trackedFiles) {
  const used = placeholdersOf(names);
  if (trackedFiles.has(fileName)) {
    return `${used} from ${fileName} not sent: the file is tracked by git, so anyone who can change the repository `
      + `can change its ${ALLOWED_HOSTS_KEY}. Remove it from git (git rm --cached) and check ${ALLOWED_HOSTS_KEY} in it`;
  }
  const allowedHosts = context.allowedHostsByFile[fileName] ?? [];
  if (isHostAllowed(host, allowedHosts)) {
    return null;
  }
  const configured = allowedHosts.length > 0 ? allowedHosts.join(', ') : 'none configured';
  const hint = shownHost === host ? `. Add ${host} to ${ALLOWED_HOSTS_KEY} in ${fileName} if that is intended` : '';
  return `${used} from ${fileName} may only be sent to hosts listed in ${ALLOWED_HOSTS_KEY} of that file (${configured}), `
    + `but this request goes to ${shownHost}${hint}`;
}

/**
 * Secrets may only leave for the hosts listed in `allowedHosts` of the secrets file each secret comes from
 * (a file coding agents should be blocked from reading or writing), and only over https except to loopback.
 * Secrets from a file in `trackedFiles` (tracked by git) are not sent at all. The message names the host
 * only when no secret value went into it. Returns the reason to refuse, or null.
 */
function secretPolicyViolation(url, secrets, context, { trackedFiles = new Set() } = {}) {
  if (secrets.length === 0) {
    return null;
  }
  let target;
  try {
    target = new URL(url);
  } catch {
    return 'The URL is invalid, so the target host of the secrets cannot be verified';
  }

  const host = target.hostname.toLowerCase();
  const shownHost = hostContainsSecret(host, secrets.map((name) => context.values[name])) ? 'a host that contains a secret value' : host;
  const reasons = secretsBySource(secrets, context)
    .map(([fileName, names]) => sourceViolation(fileName, names, host, shownHost, context, trackedFiles))
    .filter((reason) => reason !== null);
  if (reasons.length > 0) {
    return reasons.join('\n');
  }
  if (target.protocol !== 'https:' && !LOOPBACK_HOSTS.has(host)) {
    return `${placeholdersOf(secrets)} would be sent over plain http to ${shownHost}; use https`;
  }
  return null;
}

module.exports = {
  SECRET_FILE,
  ALLOWED_HOSTS_KEY,
  ENVIRONMENT_NAME,
  parseDotenv,
  listEnvironments,
  isProductionEnvironment,
  loadContext,
  secretValuesOf,
  previewUrl,
  urlSegments,
  resolveRequest,
  describeMissing,
  secretPolicyViolation,
};
