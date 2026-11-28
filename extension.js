const vscode = require('vscode');
const path = require('path');
const store = require('./request-store');
const { RequestModel } = require('./request-model');
const { RequestTree } = require('./request-tree');
const { Environments } = require('./environments');
const { RequestPanels } = require('./request-panels');
const { registerCommands } = require('./commands');

const WATCH_DEBOUNCE_MS = 500;

/** Refreshes only the `.requests` directory a changed file belongs to, and keeps open tabs in step with the disk. */
function watchRequestFiles(context, model, panels) {
  const timers = new Map();
  context.subscriptions.push({ dispose: () => timers.forEach((timer) => clearTimeout(timer)) });

  const scheduleRefresh = (requestsDir) => {
    clearTimeout(timers.get(requestsDir));
    timers.set(requestsDir, setTimeout(() => model.refreshDir(requestsDir), WATCH_DEBOUNCE_MS));
  };

  const onEvent = (uri, deleted) => {
    const requestsDir = store.requestsDirOf(uri.fsPath);
    if (path.basename(requestsDir) !== store.REQUESTS_DIR_NAME) {
      return;
    }
    scheduleRefresh(requestsDir);
    if (uri.fsPath.endsWith(store.REQUEST_SUFFIX)) {
      if (deleted) {
        panels.close(uri.fsPath);
      } else {
        panels.onFileChanged(uri.fsPath);
      }
    }
  };

  const watcher = vscode.workspace.createFileSystemWatcher('**/.requests/**');
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate((uri) => onEvent(uri, false)),
    watcher.onDidChange((uri) => onEvent(uri, false)),
    watcher.onDidDelete((uri) => onEvent(uri, true)),
  );
}

function activate(context) {
  const model = new RequestModel();
  const environments = new Environments(context);
  const panels = new RequestPanels(context, model, environments);

  context.subscriptions.push({ dispose: () => model.dispose() });
  context.subscriptions.push(vscode.window.createTreeView('apiClientRequests', {
    treeDataProvider: new RequestTree(model, environments, context),
  }));

  registerCommands({ context, model, environments, panels });
  watchRequestFiles(context, model, panels);

  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => model.rescan()));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('apiClient')) {
      model.rescan();
    }
  }));
}

function deactivate() {}

module.exports = { activate, deactivate };
