const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const store = require('./request-store');
const safeFs = require('./safe-fs');
const { SECRET_FILE, ENVIRONMENT_NAME } = require('./variables');
const { runFolder } = require('./run-folder');

const NEW_ENVIRONMENT = '+ New environment…';
const NO_ENVIRONMENT = 'No environment';

async function pickRequestsDir(model) {
  const known = model.projects.map((project) => ({ label: project.name, detail: project.requestsDir, requestsDir: project.requestsDir }));
  const knownDirs = new Set(known.map((entry) => entry.requestsDir));
  const fresh = (vscode.workspace.workspaceFolders ?? [])
    .map((folder) => path.join(folder.uri.fsPath, store.REQUESTS_DIR_NAME))
    .filter((dir) => !knownDirs.has(dir))
    .map((dir) => ({ label: `${path.basename(path.dirname(dir))} (new .requests)`, detail: dir, requestsDir: dir }));

  const choices = [...known, ...fresh];
  if (choices.length === 0) {
    vscode.window.showInformationMessage('Open a folder first.');
    return undefined;
  }
  if (choices.length === 1) {
    return choices[0].requestsDir;
  }
  return (await vscode.window.showQuickPick(choices, { placeHolder: 'API for the new request', matchOnDetail: true }))?.requestsDir;
}

async function newRequest(element, { model, panels }) {
  const requestsDir = element?.project?.requestsDir ?? await pickRequestsDir(model);
  if (!requestsDir) {
    return;
  }
  const name = await vscode.window.showInputBox({ prompt: 'Request name', placeHolder: 'List orders' });
  if (!name) {
    return;
  }
  const folder = path.join(requestsDir, element?.kind === 'folder' ? element.dir : '');
  const file = store.createRequestFile(requestsDir, name, folder);
  await model.refreshDir(requestsDir);
  panels.open(file);
}

async function confirmDelete(message) {
  return (await vscode.window.showWarningMessage(message, { modal: true }, 'Delete')) === 'Delete';
}

async function deleteRequest(element, { model, panels }) {
  const { file, label } = element.request;
  if (await confirmDelete(`Delete request "${label}"?`)) {
    panels.close(file);
    fs.unlinkSync(file);
    await model.refreshDir(store.requestsDirOf(file));
  }
}

async function deleteResponse(element, { model }) {
  if (await confirmDelete(`Delete saved response "${path.basename(element.file)}"?`)) {
    fs.unlinkSync(element.file);
    await model.refreshDir(store.requestsDirOf(element.file));
  }
}

/** Creates the files of a new environment, selects it and opens both: shared values and secrets. */
async function createEnvironment(requestsDir, environments) {
  const name = await vscode.window.showInputBox({
    prompt: 'Environment name',
    placeHolder: 'dev',
    validateInput: (value) => (ENVIRONMENT_NAME.test(value) ? undefined : 'Letters, digits, _ and - only'),
  });
  if (!name) {
    return;
  }
  const { shared, secrets } = environments.create(requestsDir, name);
  await environments.set(requestsDir, name);
  await vscode.window.showTextDocument(vscode.Uri.file(shared));
  await vscode.window.showTextDocument(vscode.Uri.file(secrets), { viewColumn: vscode.ViewColumn.Beside, preview: false });
}

async function selectEnvironment(element, { environments }) {
  const { requestsDir } = element.project;
  const active = environments.active(requestsDir);
  const choices = [NO_ENVIRONMENT, ...environments.names(requestsDir), NEW_ENVIRONMENT]
    .map((label) => ({ label, description: label === (active ?? NO_ENVIRONMENT) ? 'active' : '' }));

  const picked = (await vscode.window.showQuickPick(choices, { placeHolder: 'Environment for this API' }))?.label;
  if (picked === undefined) {
    return;
  }
  if (picked === NEW_ENVIRONMENT) {
    await createEnvironment(requestsDir, environments);
  } else {
    await environments.set(requestsDir, picked === NO_ENVIRONMENT ? null : picked);
  }
}

/** A valid environment name passed by the request card, else null (the tree passes none). */
function environmentOf(element) {
  return typeof element.environment === 'string' && ENVIRONMENT_NAME.test(element.environment) ? element.environment : null;
}

/** Opens the secrets file of the active environment (from the card) or the shared one (from the tree), creating it when missing. */
async function editSecrets(element) {
  const { requestsDir } = element.project;
  const environment = environmentOf(element);
  const file = path.join(requestsDir, environment ? `${SECRET_FILE}.${environment}` : SECRET_FILE);
  const owner = environment ? `the ${environment} environment` : '{{name}} placeholders';
  safeFs.createTextFileIfMissing(
    requestsDir,
    file,
    `# Secrets for ${owner}, one per line: name=value\n# allowedHosts=api.example.com   (hosts the secrets of this file may be sent to)\n`,
  );
  store.ensureGitignored(requestsDir);
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

/** Opens the public variables file of the active environment, or the shared `env.json`, creating it when missing. */
async function openEnvFile(element) {
  const { requestsDir } = element.project;
  const environment = environmentOf(element);
  const file = path.join(requestsDir, environment ? `env.${environment}.json` : 'env.json');
  safeFs.createTextFileIfMissing(requestsDir, file, '{\n  \n}\n');
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

function registerCommands(services) {
  const { context, model, panels } = services;
  const command = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  command('apiClient.refresh', () => model.rescan());
  command('apiClient.openRequest', (file) => panels.open(file));
  command('apiClient.newRequest', (element) => newRequest(element, services));
  command('apiClient.deleteRequest', (element) => deleteRequest(element, services));
  command('apiClient.deleteResponse', (element) => deleteResponse(element, services));
  command('apiClient.selectEnvironment', (element) => selectEnvironment(element, services));
  command('apiClient.editSecrets', (element) => editSecrets(element));
  command('apiClient.openEnvFile', (element) => openEnvFile(element));
  command('apiClient.runFolder', (element) => runFolder(element, services));
}

module.exports = { registerCommands };
