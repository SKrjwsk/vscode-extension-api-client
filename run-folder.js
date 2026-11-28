const vscode = require('vscode');
const path = require('path');
const store = require('./request-store');
const { isProductionEnvironment } = require('./variables');
const { runRequestFile, READ_ONLY_METHODS } = require('./send-pipeline');
const { requestsUnder } = require('./request-tree');
const { INVALID_REQUEST_METHOD } = require('./request-model');
const { settings } = require('./settings');

function describeNonReadOnly(requests) {
  const counts = {};
  for (const request of requests) {
    counts[request.method] = (counts[request.method] ?? 0) + 1;
  }
  return Object.entries(counts).map(([method, count]) => `${method} ×${count}`).join(', ');
}

/** One confirmation before a batch: needed for non-GET requests and for any batch on a production environment. */
async function confirmRun(requests, environment) {
  const risky = requests.filter((request) => !READ_ONLY_METHODS.has(request.method));
  if (risky.length === 0 && !isProductionEnvironment(environment)) {
    return true;
  }

  const where = environment ? ` in the ${environment} environment` : '';
  const detail = risky.length > 0 ? `Not read-only: ${describeNonReadOnly(risky)}.` : undefined;
  const answer = await vscode.window.showWarningMessage(`Run ${requests.length} requests${where}?`, { modal: true, detail }, 'Run');
  return answer === 'Run';
}

function summarize(tally) {
  const parts = [`${tally.ok} ok`];
  if (tally.failed > 0) {
    parts.push(`${tally.failed} failed`);
  }
  if (tally.skipped > 0) {
    parts.push(`${tally.skipped} not run`);
  }
  return parts.join(', ');
}

/**
 * Sends every request of a project or folder one after another on the active environment and saves
 * each result (also errors) with the same timestamp, so one run is easy to find and compare.
 */
async function runFolder(element, { model, environments }) {
  const { project } = element;
  const folder = element.kind === 'folder' ? element.dir : '';
  const requests = requestsUnder(project, folder).filter((request) => request.method !== INVALID_REQUEST_METHOD);
  if (requests.length === 0) {
    vscode.window.showInformationMessage('No requests to run here.');
    return;
  }

  const environment = environments.active(project.requestsDir);
  if (!(await confirmRun(requests, environment))) {
    return;
  }

  const startedAt = new Date();
  const tally = { ok: 0, failed: 0, skipped: 0 };
  const controller = new AbortController();

  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Running requests', cancellable: true }, async (progress, token) => {
    token.onCancellationRequested(() => controller.abort());

    for (const [index, request] of requests.entries()) {
      if (controller.signal.aborted) {
        tally.skipped = requests.length - index;
        return;
      }
      progress.report({ message: `${index + 1}/${requests.length} ${request.label}`, increment: 100 / requests.length });

      const result = await runRequestFile(request.file, { environment, timeoutMs: settings().timeoutMs, signal: controller.signal });
      if (result.cancelled) {
        tally.skipped = requests.length - index;
        return;
      }
      if (result.snapshot !== null) {
        store.writeResponseFile(request.file, result.snapshot, result.outcome, { now: startedAt });
      }
      const succeeded = result.outcome.response !== undefined && result.outcome.response.status < 400;
      tally[succeeded ? 'ok' : 'failed']++;
    }
  });

  await model.refreshDir(project.requestsDir);
  vscode.window.showInformationMessage(`${path.basename(path.dirname(project.requestsDir))}${folder ? ` › ${folder}` : ''}: ${summarize(tally)}`);
}

module.exports = { runFolder };
