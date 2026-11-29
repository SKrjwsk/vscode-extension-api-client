const store = require('./request-store');
const variables = require('./variables');
const { sendHttp } = require('./http-send');
const { formatJsonText } = require('./format-json');
const { trackedFilesIn } = require('./git-index');

const READ_ONLY_METHODS = new Set(['GET', 'HEAD']);
const METHOD_OVERRIDE_HEADER = /method-override$/i;

/** Plain-text form of the undefined-variables failure: shown by "Run all requests" and kept in saved responses. */
function undefinedVariablesMessage(missing, problems, environment) {
  const publicFiles = environment ? `env.json or env.${environment}.json` : 'env.json';
  const secretFiles = environment ? `${variables.SECRET_FILE}.${environment}` : variables.SECRET_FILE;
  const lines = [`Undefined variables: ${missing.join(', ')}. Define public values in ${publicFiles}, secrets in ${secretFiles} (next to the requests)`];
  return [...lines, ...problems].join('\n');
}

/** A request that can change data on the server: not GET/HEAD, or a GET asking for another method. */
function changesData(resolved) {
  const overridden = resolved.headers.some((header) => METHOD_OVERRIDE_HEADER.test(header.name));
  return !READ_ONLY_METHODS.has(resolved.method) || overridden;
}

/**
 * Resolves a request for sending. The snapshot records what is being sent (templates, environment,
 * the URL with public variables filled in, the secret values for masking); `message` is set when the
 * request must not be sent, with `reason` `missing` (undefined variables, listed in `missing` with the
 * source `problems`) or `policy` (a secret bound for a host that is not allowed).
 */
function prepareRequest(file, rawRequest, environment) {
  const request = store.normalizeRequest(rawRequest);
  const requestsDir = store.requestsDirOf(file);
  const context = variables.loadContext(requestsDir, environment);
  const snapshot = {
    request,
    environment,
    previewUrl: variables.previewUrl(request.url, context),
    secrets: variables.secretValuesOf(context),
  };

  const { resolved, missing, secrets } = variables.resolveRequest(request, context);
  if (missing.length > 0) {
    return {
      snapshot,
      reason: 'missing',
      missing,
      problems: context.problems,
      message: undefinedVariablesMessage(missing, context.problems, environment),
    };
  }
  const trackedFiles = secrets.length > 0 ? trackedFilesIn(requestsDir, secrets.map((name) => context.sources[name])) : new Set();
  const violation = variables.secretPolicyViolation(resolved.url, secrets, context, { trackedFiles });
  if (violation !== null) {
    return { snapshot, reason: 'policy', message: violation };
  }
  return { snapshot, resolved, changesData: changesData(resolved) };
}

/** Sends a prepared request; the response gets a `pretty` JSON rendering for display (the body stays as received). */
async function sendPrepared(prepared, { timeoutMs, signal }) {
  const response = await sendHttp(prepared.resolved, { timeoutMs, signal });
  return { ...response, pretty: formatJsonText(response.body) };
}

function errorMessage(error) {
  return error.message || error.code || String(error);
}

/** Reads and prepares one request file; a file that cannot be read gives a `message` without a snapshot. */
function prepareRequestFile(file, environment) {
  try {
    return prepareRequest(file, store.readRequest(file), environment);
  } catch (error) {
    return { snapshot: null, message: errorMessage(error) };
  }
}

/**
 * Sends a prepared request exactly as prepared (the file is not read again). Never throws for a failed
 * send: the outcome is `{ response }` or `{ error }`, so a run over many requests can save every result.
 */
async function runPrepared(prepared, { timeoutMs, signal }) {
  if (prepared.message) {
    return { snapshot: prepared.snapshot, outcome: { error: prepared.message } };
  }
  try {
    return { snapshot: prepared.snapshot, outcome: { response: await sendPrepared(prepared, { timeoutMs, signal }) } };
  } catch (error) {
    return { snapshot: prepared.snapshot, outcome: { error: errorMessage(error) }, cancelled: error.name === 'AbortError' };
  }
}

/** Reads, prepares and sends one request file. */
async function runRequestFile(file, { environment, timeoutMs, signal }) {
  return runPrepared(prepareRequestFile(file, environment), { timeoutMs, signal });
}

module.exports = { prepareRequest, prepareRequestFile, sendPrepared, runPrepared, runRequestFile, errorMessage, READ_ONLY_METHODS };
