const vscode = require('vscode');
const path = require('path');
const store = require('./request-store');
const { isProductionEnvironment } = require('./variables');
const { prepareRequestFile, runPrepared, READ_ONLY_METHODS } = require('./send-pipeline');
const { requestsUnder } = require('./request-tree');
const { INVALID_REQUEST_METHOD } = require('./request-model');
const { settings } = require('./settings');

/** `POST ×2, GET with method override ×1` for the requests that can change data. */
function describeRisky(risky) {
  const counts = {};
  for (const prepared of risky) {
    const { method } = prepared.resolved;
    const label = READ_ONLY_METHODS.has(method) ? `${method} with method override` : method;
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return Object.entries(counts).map(([label, count]) => `${label} ×${count}`).join(', ');
}

/**
 * One confirmation before a batch: needed for requests that can change data and for any batch on a
 * production environment. It describes the prepared requests, which are then sent without reading the files again.
 */
async function confirmRun(preparedList, environment) {
  const risky = preparedList.filter((prepared) => prepared.changesData);
  if (risky.length === 0 && !isProductionEnvironment(environment)) {
    return true;
  }

  const where = environment ? ` in the ${environment} environment` : '';
  const detail = risky.length > 0 ? `Not read-only: ${describeRisky(risky)}.` : undefined;
  const answer = await vscode.window.showWarningMessage(`Run ${preparedList.length} requests${where}?`, { modal: true, detail }, 'Run');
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
 * each result (also errors) with the same timestamp, so one run is easy to find and compare. Each file is
 * read once, before the confirmation, so a file changed afterwards cannot send something that was not confirmed.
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
  const preparedList = requests.map((request) => prepareRequestFile(request.file, environment));
  if (!(await confirmRun(preparedList, environment))) {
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

      const result = await runPrepared(preparedList[index], { timeoutMs: settings().timeoutMs, signal: controller.signal });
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
