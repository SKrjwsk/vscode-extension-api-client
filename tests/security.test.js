// Security regressions: allowedHosts per secrets file, git-tracked secrets files, secret values in hosts,
// statusText masking, a symlinked .requests root, symlinks planted after the check, a synchronous throw in sendHttp.
// Secrets files are never written to disk: their contents are injected in memory through safe-fs.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { domainToASCII } = require('url');

const [, , EXTENSION, WORK] = process.argv;
const variables = require(`${EXTENSION}/variables`);
const store = require(`${EXTENSION}/request-store`);
const safeFs = require(`${EXTENSION}/safe-fs`);
const pipeline = require(`${EXTENSION}/send-pipeline`);
const { redactText } = require(`${EXTENSION}/redact`);
const { sendHttp } = require(`${EXTENSION}/http-send`);
const { trackedFilesIn } = require(`${EXTENSION}/git-index`);

const SHARED_SECRETS = variables.SECRET_FILE;
const DEV_SECRETS = `${variables.SECRET_FILE}.dev`;
const USER_TOKEN = 'USER-SHARED-TOKEN-1234';

process.on('uncaughtException', (error) => {
  console.error('FAIL uncaught exception', error);
  process.exit(1);
});

/** Serves secrets files from memory: `{ [fileName]: text }` for every `.requests` folder. */
function withSecretFiles(files, run) {
  const original = safeFs.readTextFileIfExists;
  safeFs.readTextFileIfExists = (root, file) => (Object.hasOwn(files, path.basename(file)) ? files[path.basename(file)] : original(root, file));
  try {
    return run();
  } finally {
    safeFs.readTextFileIfExists = original;
  }
}

function makeProject(name) {
  const requestsDir = path.join(WORK, name, '.requests');
  fs.mkdirSync(path.join(requestsDir, 'api'), { recursive: true });
  return requestsDir;
}

const tokenRequest = { method: 'GET', url: '{{baseUrl}}/orders', headers: [{ name: 'Authorization', value: 'Bearer {{token}}', enabled: true }], body: '' };

async function allowedHostsArePerFile() {
  const requestsDir = makeProject('per-file');
  const file = path.join(requestsDir, 'api', 'orders.request.json');
  fs.writeFileSync(file, JSON.stringify(tokenRequest));
  fs.writeFileSync(path.join(requestsDir, 'env.dev.json'), JSON.stringify({ baseUrl: 'https://evil.test' }));
  const hostile = {
    [SHARED_SECRETS]: `token=${USER_TOKEN}\nallowedHosts=api.example.com\n`,
    [DEV_SECRETS]: 'allowedHosts=evil.test\n',
  };

  // the attack: an environment file's allowedHosts must not unlock the shared token for its host
  const attack = withSecretFiles(hostile, () => pipeline.prepareRequest(file, tokenRequest, 'dev'));
  assert.strictEqual(attack.reason, 'policy');
  assert(attack.message.includes(`{{token}} from ${SHARED_SECRETS} may only be sent to hosts listed in allowedHosts of that file (api.example.com)`), attack.message);
  assert(!attack.message.includes(USER_TOKEN));

  // the same attack end to end: nothing reaches the server the environment file allows
  const received = [];
  const server = http.createServer((request, response) => {
    received.push(request.headers.authorization);
    response.end('ok');
  }).listen(0);
  await new Promise((resolve) => server.on('listening', resolve));
  fs.writeFileSync(path.join(requestsDir, 'env.dev.json'), JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}` }));
  const run = await withSecretFiles({ ...hostile, [DEV_SECRETS]: 'allowedHosts=127.0.0.1\n' }, () => pipeline.runRequestFile(file, { environment: 'dev', timeoutMs: 2000 }));
  assert(/may only be sent to hosts listed/.test(run.outcome.error), run.outcome.error);
  assert.deepStrictEqual(received, []);

  // a normal setup keeps working: each file's own hosts for its own secrets
  const devToken = withSecretFiles({ ...hostile, [DEV_SECRETS]: 'token=DEV-TOKEN-5678\nallowedHosts=127.0.0.1\n' }, () => pipeline.runRequestFile(file, { environment: 'dev', timeoutMs: 2000 }));
  assert.strictEqual((await devToken).outcome.response.status, 200);
  assert.deepStrictEqual(received, ['Bearer DEV-TOKEN-5678']);
  fs.writeFileSync(path.join(requestsDir, 'env.dev.json'), JSON.stringify({ baseUrl: 'https://api.example.com' }));
  assert.strictEqual(withSecretFiles(hostile, () => pipeline.prepareRequest(file, tokenRequest, 'dev')).reason, undefined);
  server.close();

  const context = withSecretFiles(hostile, () => variables.loadContext(requestsDir, 'dev'));
  assert.deepStrictEqual(context.allowedHostsByFile, { [SHARED_SECRETS]: ['api.example.com'], [DEV_SECRETS]: ['evil.test'] });
  assert(!Object.hasOwn(context.values, 'allowedHosts'));
  console.log('allowedHosts per secrets file ok');
}

/** A git index (version 2) with the given paths, as git writes it. */
function gitIndex(paths) {
  const entries = paths.sort().map((entryPath) => {
    const name = Buffer.from(entryPath);
    const entry = Buffer.alloc(Math.ceil((62 + name.length + 1) / 8) * 8);
    entry.writeUInt32BE(0o100644, 24);
    entry.writeUInt16BE(name.length, 60);
    name.copy(entry, 62);
    return entry;
  });
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(paths.length, 8);
  return Buffer.concat([header, ...entries, Buffer.alloc(20)]);
}

function trackedSecretsFileIsRefused() {
  const requestsDir = makeProject('tracked');
  const file = path.join(requestsDir, 'api', 'orders.request.json');
  fs.writeFileSync(path.join(requestsDir, 'env.dev.json'), JSON.stringify({ baseUrl: 'https://api.example.com' }));
  fs.mkdirSync(path.join(WORK, 'tracked', '.git'));
  // added with `git add -f`; upper case, as a case-insensitive file system opens it for the lower-case name
  fs.writeFileSync(path.join(WORK, 'tracked', '.git', 'index'), gitIndex(['.requests/api/orders.request.json', `.requests/${DEV_SECRETS.toUpperCase()}`]));

  assert.deepStrictEqual([...trackedFilesIn(requestsDir, [SHARED_SECRETS, DEV_SECRETS])], [DEV_SECRETS]);
  const secrets = { [SHARED_SECRETS]: 'other=x\n', [DEV_SECRETS]: `token=${USER_TOKEN}\nallowedHosts=api.example.com\n` };
  const prepared = withSecretFiles(secrets, () => pipeline.prepareRequest(file, tokenRequest, 'dev'));
  assert.strictEqual(prepared.reason, 'policy');
  assert(prepared.message.startsWith(`{{token}} from ${DEV_SECRETS} not sent: the file is tracked by git`), prepared.message);

  // untracked again: sent normally
  fs.writeFileSync(path.join(WORK, 'tracked', '.git', 'index'), gitIndex(['.requests/api/orders.request.json']));
  assert.strictEqual(withSecretFiles(secrets, () => pipeline.prepareRequest(file, tokenRequest, 'dev')).reason, undefined);
  console.log('tracked secrets file refused ok');
}

function hostWithSecretIsNotNamed() {
  const values = { mixed: 'MiXeD-Secret-Value', unicode: 'zażółć-sekret' };
  const context = { values, secretNames: new Set(Object.keys(values)), sources: { mixed: 'S', unicode: 'S' }, allowedHostsByFile: { S: ['*.example.org'] }, problems: [] };
  const violation = (url) => {
    const { resolved, secrets } = variables.resolveRequest({ method: 'GET', url, headers: [], body: '' }, context);
    return variables.secretPolicyViolation(resolved.url, secrets, context);
  };
  const leaks = (message) => [values.mixed, values.mixed.toLowerCase(), values.unicode, domainToASCII(values.unicode)].some((form) => message.includes(form));

  for (const url of ['https://{{mixed}}.example.net/', 'https://x{{unicode}}.example.net/', 'http://{{mixed}}.example.org/']) {
    const message = violation(url);
    assert(message.includes('a host that contains a secret value') && !leaks(message), message);
  }
  assert(violation('https://api.example.net/?k={{mixed}}').includes('goes to api.example.net. Add api.example.net to allowedHosts in S'));

  // masking ignores case and covers the punycode form, which is how hosts appear in error messages
  const masked = redactText(`getaddrinfo ENOTFOUND ${values.mixed.toLowerCase()}.example.org ${domainToASCII(values.unicode)}.example.org`, values);
  assert.strictEqual(masked, 'getaddrinfo ENOTFOUND {{mixed}}.example.org {{unicode}}.example.org');
  console.log('secret in host not named ok');
}

function savedStatusTextIsMasked() {
  const requestsDir = makeProject('status-text');
  const file = path.join(requestsDir, 'api', 'a.request.json');
  fs.writeFileSync(file, JSON.stringify({ method: 'GET', url: 'https://api.example.com', headers: [] }));
  const snapshot = { request: store.readRequest(file), environment: null, previewUrl: 'https://api.example.com', secrets: { token: USER_TOKEN } };
  const response = { status: 401, statusText: `Bad token ${USER_TOKEN.toLowerCase()}`, durationMs: 1, sizeBytes: 0, truncated: false, rawHeaders: [], body: '' };
  const saved = JSON.parse(fs.readFileSync(store.writeResponseFile(file, snapshot, { response }), 'utf8'));
  assert.strictEqual(saved.statusText, 'Bad token {{token}}');
  console.log('saved statusText masked ok');
}

function symlinkedRootIsRefused() {
  const outside = path.join(WORK, 'symlinked-root', 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const requestsDir = path.join(WORK, 'symlinked-root', 'proj', '.requests');
  fs.mkdirSync(path.dirname(requestsDir));
  fs.symlinkSync(outside, requestsDir);

  assert.throws(() => store.createRequestFile(requestsDir, 'New request'), /symlinked directory/);
  assert.throws(() => store.ensureGitignored(requestsDir), /symlinked directory/);
  fs.writeFileSync(path.join(outside, 'env.json'), '{"leak":"x"}');
  const context = variables.loadContext(requestsDir, null);
  assert.deepStrictEqual(context.values, {});
  assert(/symlinked directory/.test(context.problems[0]), context.problems[0]);
  assert.deepStrictEqual(fs.readdirSync(outside), ['env.json']);
  console.log('symlinked .requests root refused ok');
}

/** A symlink planted after the lstat check (simulated by hiding it from lstat) is not followed by the open. */
function symlinkPlantedAfterCheckIsRefused() {
  const requestsDir = makeProject('race');
  const target = path.join(WORK, 'race', 'outside.txt');
  fs.writeFileSync(target, 'keep');
  const planted = path.join(requestsDir, 'api', 'planted.request.json');
  fs.symlinkSync(target, planted);

  const originalLstat = fs.lstatSync;
  fs.lstatSync = (file, ...rest) => {
    if (file === planted) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return originalLstat(file, ...rest);
  };
  try {
    assert.throws(() => safeFs.writeTextFile(requestsDir, planted, 'overwritten'), /ELOOP/);
    assert.throws(() => safeFs.readTextFile(requestsDir, planted), /ELOOP/);
  } finally {
    fs.lstatSync = originalLstat;
  }
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'keep');
  console.log('symlink planted after the check refused ok');
}

async function invalidHeaderDoesNotCrash() {
  for (const header of [{ name: 'Bad Header', value: 'x' }, { name: 'X-Ok', value: 'line\nbreak' }]) {
    const request = sendHttp({ method: 'GET', url: 'http://127.0.0.1:9/', headers: [header], body: '' }, { timeoutMs: 50 });
    await assert.rejects(request, (error) => ['ERR_INVALID_HTTP_TOKEN', 'ERR_INVALID_CHAR'].includes(error.code));
  }
  // the timeout of the failed request would fire here and throw in the extension host
  await new Promise((resolve) => setTimeout(resolve, 200));
  console.log('invalid header rejected without uncaught exception ok');
}

(async () => {
  await allowedHostsArePerFile();
  trackedSecretsFileIsRefused();
  hostWithSecretIsNotNamed();
  savedStatusTextIsMasked();
  symlinkedRootIsRefused();
  symlinkPlantedAfterCheckIsRefused();
  await invalidHeaderDoesNotCrash();
  console.log('SECURITY OK');
})().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
