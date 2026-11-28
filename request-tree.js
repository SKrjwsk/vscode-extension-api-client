const vscode = require('vscode');
const path = require('path');
const store = require('./request-store');
const { INVALID_REQUEST_METHOD } = require('./request-model');

/** Saved responses never change after they are written, so their summaries are read once. */
const summaryCache = new Map();

function isInside(dir, folder) {
  return folder === '' || dir === folder || dir.startsWith(`${folder}/`);
}

/** Requests of a project that lie in `folder` or below it (`''` = the whole project). */
function requestsUnder(project, folder) {
  return project.requests.filter((request) => isInside(request.dir, folder));
}

/** Direct children of `dir` in a project: subfolders first (sorted), then the requests that lie in `dir` itself. */
function childrenOf(project, dir) {
  const prefix = dir === '' ? '' : `${dir}/`;
  const folderNames = new Set();
  const requests = [];

  for (const request of project.requests) {
    if (request.dir === dir) {
      requests.push({ kind: 'request', request });
    } else if (request.dir.startsWith(prefix)) {
      folderNames.add(request.dir.slice(prefix.length).split('/')[0]);
    }
  }

  const folders = [...folderNames].sort().map((name) => ({ kind: 'folder', project, dir: `${prefix}${name}`, name }));
  return [...folders, ...requests];
}

/** `2026-11-25_11-32-23.json` → `2026-11-25 11:32:23` (a `-2` suffix for same-second saves is kept after it). */
function responseLabel(file) {
  const match = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})(-\d+)?\.json$/.exec(path.basename(file));
  if (!match) {
    return path.basename(file);
  }
  const [, date, hours, minutes, seconds, suffix = ''] = match;
  return `${date} ${hours}:${minutes}:${seconds}${suffix}`;
}

function statusColor(status) {
  if (status === null || status >= 400) {
    return 'testing.iconFailed';
  }
  return status >= 300 ? 'editorWarning.foreground' : 'testing.iconPassed';
}

function responseSummary(file) {
  if (!summaryCache.has(file)) {
    summaryCache.set(file, store.readResponseSummary(file));
  }
  return summaryCache.get(file);
}

/** Saved response as a tree leaf: time and environment as label, HTTP status as description and icon color; click opens the file. */
function responseTreeItem(file) {
  const { status, environment } = responseSummary(file);
  const label = environment ? `${responseLabel(file)} · ${environment}` : responseLabel(file);
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.id = file;
  item.description = status === null ? '' : String(status);
  item.tooltip = file;
  item.iconPath = new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(statusColor(status)));
  item.contextValue = 'apiClientResponse';
  item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(file)] };
  return item;
}

function projectTreeItem(project, environment) {
  const item = new vscode.TreeItem(project.name, vscode.TreeItemCollapsibleState.Expanded);
  item.id = project.requestsDir;
  item.description = environment ? `${project.requests.length} · ${environment}` : String(project.requests.length);
  item.tooltip = project.requestsDir;
  item.iconPath = new vscode.ThemeIcon('globe');
  item.contextValue = 'apiClientProject';
  return item;
}

function folderTreeItem(element) {
  const { project, dir, name } = element;
  const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.Expanded);
  item.id = `${project.requestsDir}/${dir}`;
  item.description = String(requestsUnder(project, dir).length);
  item.tooltip = path.join(project.requestsDir, dir);
  item.iconPath = new vscode.ThemeIcon('folder');
  item.contextValue = 'apiClientFolder';
  return item;
}

function requestTreeItem(request) {
  const collapsible = request.responses.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
  const item = new vscode.TreeItem(request.label, collapsible);
  item.id = request.file;
  item.description = request.method;
  item.tooltip = request.error ?? request.file;
  item.iconPath = new vscode.ThemeIcon(request.method === INVALID_REQUEST_METHOD ? 'warning' : 'arrow-right');
  item.contextValue = 'apiClientRequest';
  item.command = { command: 'apiClient.openRequest', title: 'Open', arguments: [request.file] };
  return item;
}

/** Sidebar tree: project → folders → requests → saved responses. Clicking a request opens it as a tab in the editor area. */
class RequestTree {
  constructor(model, environments, context) {
    this.model = model;
    this.environments = environments;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    context.subscriptions.push(
      this.emitter,
      model.onDidChange(() => this.emitter.fire()),
      environments.onDidChange(() => this.emitter.fire()),
    );
  }

  getChildren(element) {
    this.model.ensureStarted();
    if (!element) {
      return this.model.projects.map((project) => ({ kind: 'project', project }));
    }
    if (element.kind === 'request') {
      return element.request.responses.map((file) => ({ kind: 'response', file }));
    }
    return childrenOf(element.project, element.kind === 'folder' ? element.dir : '');
  }

  getTreeItem(element) {
    switch (element.kind) {
      case 'project': return projectTreeItem(element.project, this.environments.active(element.project.requestsDir));
      case 'folder': return folderTreeItem(element);
      case 'response': return responseTreeItem(element.file);
      default: return requestTreeItem(element.request);
    }
  }
}

module.exports = { RequestTree, requestsUnder };
