const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const store = require('./request-store');
const { settings } = require('./settings');

const INVALID_REQUEST_METHOD = '!';

/** `dir` is the folder path below `.requests` with `/` separators (`api/test-agent-4`), empty for requests at the root. */
function describeRequest(file, requestsDir) {
  const dir = path.relative(requestsDir, path.dirname(file)).split(path.sep).filter(Boolean).join('/');
  const responses = store.listResponseFiles(file);
  try {
    const request = store.readRequest(file);
    return { file, dir, label: store.displayName(file, request), method: request.method, responses };
  } catch (error) {
    return { file, dir, label: path.basename(file), method: INVALID_REQUEST_METHOD, error: error.message, responses };
  }
}

async function buildProject(requestsDir, name) {
  const files = await store.listRequestFiles(requestsDir);
  return { requestsDir, name, requests: files.map((file) => describeRequest(file, requestsDir)) };
}

/**
 * `.requests` directories found under the workspace folders, with their request files.
 * Scans run one at a time (a queue), so a slow older scan can never overwrite a newer result.
 */
class RequestModel {
  constructor() {
    this.projects = [];
    this.started = false;
    this.queue = Promise.resolve();
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
  }

  ensureStarted() {
    if (!this.started) {
      this.started = true;
      this.rescan();
    }
  }

  enqueue(task) {
    this.queue = this.queue.then(task).catch((error) => {
      vscode.window.showErrorMessage(`API Client: ${error.message}`);
    });
    return this.queue;
  }

  /** Full scan of the workspace folders (start, workspace or settings change, Refresh button). */
  rescan() {
    return this.enqueue(() => this.scanAll());
  }

  /** Cheap refresh of one `.requests` directory; falls back to a full scan for an unknown or vanished one. */
  refreshDir(requestsDir) {
    return this.enqueue(() => this.scanDir(requestsDir));
  }

  async scanAll() {
    const { excludeDirs, maxDepth } = settings();
    const found = new Map();

    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      for (const requestsDir of await store.findRequestsDirs(folder.uri.fsPath, { excludeDirs, maxDepth })) {
        if (!found.has(requestsDir)) {
          found.set(requestsDir, projectLabel(folder.uri.fsPath, requestsDir, folders.length > 1));
        }
      }
    }

    const projects = [];
    for (const [requestsDir, name] of found) {
      projects.push(await buildProject(requestsDir, name));
    }
    this.projects = projects.sort((a, b) => a.name.localeCompare(b.name));
    this.emitter.fire();
  }

  async scanDir(requestsDir) {
    const index = this.projects.findIndex((project) => project.requestsDir === requestsDir);
    if (index < 0 || !fs.existsSync(requestsDir)) {
      await this.scanAll();
      return;
    }
    this.projects[index] = await buildProject(requestsDir, this.projects[index].name);
    this.emitter.fire();
  }

  dispose() {
    this.emitter.dispose();
  }
}

/** Project path below the workspace folder; the folder's own name is repeated only for the root itself and in multi-root windows. */
function projectLabel(workspaceFolder, requestsDir, multiRoot) {
  const relative = path.relative(workspaceFolder, path.dirname(requestsDir));
  if (relative === '') {
    return path.basename(workspaceFolder);
  }
  return multiRoot ? path.join(path.basename(workspaceFolder), relative) : relative;
}

module.exports = { RequestModel, INVALID_REQUEST_METHOD };
