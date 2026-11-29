const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');
const store = require('./request-store');
const { loadContext, urlSegments, resolveRequest, describeMissing, isProductionEnvironment } = require('./variables');
const pipeline = require('./send-pipeline');
const { redactText } = require('./redact');
const { settings } = require('./settings');

const EDIT_SAVE_DELAY_MS = 600;

/** Buttons of the card that run a command of the tree, for the `.requests` folder of this request. */
const CARD_ACTIONS = {
  selectEnvironment: 'apiClient.selectEnvironment',
  editSecrets: 'apiClient.editSecrets',
  openEnvFile: 'apiClient.openEnvFile',
};

function webviewHtml(webview, extensionUri) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const asset = (file) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${asset('webview.css')}">
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
}

/** Breadcrumb prefix: the folder path below `.requests` (`api › test-agent-4`), else the project folder. */
function breadcrumbPrefix(file) {
  const requestsDir = store.requestsDirOf(file);
  const folders = path.relative(requestsDir, path.dirname(file)).split(path.sep).filter(Boolean);
  return folders.length > 0 ? folders.join(' › ') : path.basename(path.dirname(requestsDir));
}

/**
 * The response as the webview gets it: secret values in status text, headers and body replaced by `{{name}}`
 * (the same masking as saved responses). Credential headers stay visible, as they are not the user's secrets.
 */
function redactedResponse(response, secrets) {
  return {
    ...response,
    statusText: redactText(response.statusText, secrets),
    rawHeaders: response.rawHeaders.map((text) => redactText(text, secrets)),
    body: redactText(response.body, secrets),
    pretty: response.pretty === null ? null : redactText(response.pretty, secrets),
  };
}

function fingerprint(request) {
  return JSON.stringify(store.normalizeRequest(request));
}

/**
 * One editor tab per request file. The host owns everything that touches files or the network
 * (saving edits, sending, saving responses); the webview only displays and reports edits.
 */
class RequestPanels {
  constructor(context, model, environments) {
    this.context = context;
    this.model = model;
    this.environments = environments;
    this.panels = new Map();
    this.lastOutcomes = new Map();
    this.pendingEdits = new Map();
    this.knownContent = new Map();
    this.inFlight = new Map();

    context.subscriptions.push(
      environments.onDidChange((requestsDir) => this.postEnvironmentToPanelsIn(requestsDir)),
      model.onDidChange(() => this.postEnvironmentToPanelsIn(null)),
    );
  }

  open(file) {
    const existing = this.panels.get(file);
    if (existing) {
      existing.reveal();
      return;
    }

    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel('apiClientRequest', path.basename(file, store.REQUEST_SUFFIX), vscode.ViewColumn.Active, {
      enableScripts: true,
      enableFindWidget: true,
      retainContextWhenHidden: true,
      localResourceRoots: [mediaRoot],
    });
    panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri);
    this.panels.set(file, panel);

    panel.onDidDispose(() => this.forget(file));
    panel.webview.onDidReceiveMessage((message) => this.handle(panel, file, message));
  }

  close(file) {
    this.pendingEdits.delete(file);
    this.panels.get(file)?.dispose();
  }

  /** Called for a changed request file (also after this extension's own writes, which are ignored). */
  onFileChanged(file) {
    const panel = this.panels.get(file);
    if (!panel) {
      return;
    }
    let request;
    try {
      request = store.readRequest(file);
    } catch {
      return;
    }
    if (fingerprint(request) === this.knownContent.get(file)) {
      return;
    }

    this.dropPendingEdit(file);
    this.knownContent.set(file, fingerprint(request));
    panel.title = store.displayName(file, request);
    panel.webview.postMessage({ type: 'reload', request, title: panel.title });
  }

  forget(file) {
    this.inFlight.get(file)?.abort();
    try {
      this.flushEdit(file);
    } catch (error) {
      vscode.window.showErrorMessage(`API Client: could not save ${path.basename(file)}: ${error.message}`);
    }
    for (const map of [this.panels, this.lastOutcomes, this.knownContent, this.inFlight]) {
      map.delete(file);
    }
  }

  async handle(panel, file, message) {
    try {
      await this.dispatch(panel, file, message);
    } catch (error) {
      this.post(file, panel, { type: 'failed', message: pipeline.errorMessage(error) });
    }
  }

  async dispatch(panel, file, message) {
    switch (message.type) {
      case 'ready': this.load(panel, file); break;
      case 'edit': this.scheduleEdit(file, message.request); break;
      case 'send': await this.send(panel, file, message.request); break;
      case 'cancel': this.inFlight.get(file)?.abort(); break;
      case 'saveResponse': await this.saveResponse(file); break;
      case 'setEnvironment': await this.setEnvironment(file, message.name); break;
      case 'preview': this.preview(panel, file, message.request); break;
      case 'action': await this.runAction(file, message.action); break;
    }
  }

  /** The command gets the same element shape as from the tree, plus the active environment. */
  async runAction(file, action) {
    if (!Object.hasOwn(CARD_ACTIONS, action)) {
      return;
    }
    const requestsDir = store.requestsDirOf(file);
    const element = { project: { requestsDir }, environment: this.environments.active(requestsDir) };
    await vscode.commands.executeCommand(CARD_ACTIONS[action], element);
  }

  /** Posts to a panel only while it is still open (a late reply to a closed tab would throw). */
  post(file, panel, message) {
    if (this.panels.get(file) === panel) {
      panel.webview.postMessage(message);
    }
  }

  load(panel, file) {
    try {
      const request = store.readRequest(file);
      this.knownContent.set(file, fingerprint(request));
      panel.title = store.displayName(file, request);
      panel.webview.postMessage({ type: 'load', request, title: panel.title, breadcrumb: breadcrumbPrefix(file) });
      this.postEnvironment(panel, file);
    } catch (error) {
      panel.webview.postMessage({ type: 'fatal', message: `Cannot read ${file}: ${error.message}` });
    }
  }

  postEnvironment(panel, file) {
    const requestsDir = store.requestsDirOf(file);
    const active = this.environments.active(requestsDir);
    panel.webview.postMessage({
      type: 'environment',
      active,
      names: this.environments.names(requestsDir),
      production: isProductionEnvironment(active),
    });
  }

  postEnvironmentToPanelsIn(requestsDir) {
    for (const [file, panel] of this.panels) {
      if (requestsDir === null || store.requestsDirOf(file) === requestsDir) {
        this.postEnvironment(panel, file);
      }
    }
  }

  async setEnvironment(file, name) {
    const requestsDir = store.requestsDirOf(file);
    await this.environments.set(requestsDir, this.environments.names(requestsDir).includes(name) ? name : null);
  }

  /**
   * The URL with public variables filled in (secrets stay as `{{name}}`) split into segments with the
   * state of each variable, and the variables that would stop a send. Never carries a secret value.
   */
  preview(panel, file, rawRequest) {
    const requestsDir = store.requestsDirOf(file);
    const context = loadContext(requestsDir, this.environments.active(requestsDir));
    const request = store.normalizeRequest(rawRequest);
    const segments = urlSegments(request.url, context);
    this.post(file, panel, {
      type: 'preview',
      url: segments.map((segment) => segment.text).join(''),
      segments,
      missing: describeMissing(requestsDir, resolveRequest(request, context).missing),
    });
  }

  /** `failed` for a request that was not sent; undefined variables come with hints for the card. */
  notSentMessage(file, prepared) {
    const message = { type: 'failed', message: redactText(prepared.message, prepared.snapshot.secrets), kind: prepared.reason };
    if (prepared.reason === 'missing') {
      message.missing = describeMissing(store.requestsDirOf(file), prepared.missing);
      message.problems = prepared.problems;
    }
    return message;
  }

  /** Edits are written shortly after the last change; closing the tab flushes the pending one. */
  scheduleEdit(file, request) {
    this.dropPendingEdit(file);
    const timer = setTimeout(() => {
      try {
        this.flushEdit(file);
      } catch (error) {
        vscode.window.showErrorMessage(`API Client: could not save ${path.basename(file)}: ${error.message}`);
      }
    }, EDIT_SAVE_DELAY_MS);
    this.pendingEdits.set(file, { request, timer });
  }

  dropPendingEdit(file) {
    clearTimeout(this.pendingEdits.get(file)?.timer);
    this.pendingEdits.delete(file);
  }

  flushEdit(file) {
    const pending = this.pendingEdits.get(file);
    if (!pending) {
      return;
    }
    this.dropPendingEdit(file);
    this.writeRequest(file, pending.request);
  }

  writeRequest(file, rawRequest) {
    const request = store.normalizeRequest(rawRequest);
    store.writeRequest(file, request);
    this.knownContent.set(file, fingerprint(request));
    const panel = this.panels.get(file);
    if (panel) {
      panel.title = store.displayName(file, request);
    }
  }

  async send(panel, file, rawRequest) {
    const controller = new AbortController();
    this.inFlight.set(file, controller);
    let snapshot = null;

    try {
      this.dropPendingEdit(file);
      this.writeRequest(file, rawRequest);

      const environment = this.environments.active(store.requestsDirOf(file));
      const prepared = pipeline.prepareRequest(file, rawRequest, environment);
      snapshot = prepared.snapshot;
      if (prepared.message) {
        this.lastOutcomes.set(file, { snapshot: prepared.snapshot, outcome: { error: prepared.message } });
        this.post(file, panel, this.notSentMessage(file, prepared));
        return;
      }
      if (!(await this.confirmProduction(prepared, environment)) || controller.signal.aborted) {
        this.post(file, panel, { type: 'cancelled' });
        return;
      }

      const response = await pipeline.sendPrepared(prepared, { timeoutMs: settings().timeoutMs, signal: controller.signal });
      if (this.panels.get(file) === panel) {
        this.lastOutcomes.set(file, { snapshot: prepared.snapshot, outcome: { response } });
        this.post(file, panel, { type: 'response', response: redactedResponse(response, prepared.snapshot.secrets) });
      }
    } catch (error) {
      this.reportSendFailure(file, panel, error, snapshot);
    } finally {
      if (this.inFlight.get(file) === controller) {
        this.inFlight.delete(file);
      }
    }
  }

  async confirmProduction(prepared, environment) {
    if (!prepared.changesData || !isProductionEnvironment(environment)) {
      return true;
    }
    const target = `${prepared.resolved.method} ${prepared.snapshot.previewUrl}`;
    const answer = await vscode.window.showWarningMessage(`Send ${target} to the ${environment} environment?`, { modal: true }, 'Send');
    return answer === 'Send';
  }

  /** A failed send is a result too: it can be saved, so the agent sees the error as well. */
  reportSendFailure(file, panel, error, snapshot) {
    if (this.panels.get(file) !== panel) {
      return;
    }
    if (error.name === 'AbortError') {
      this.post(file, panel, { type: 'cancelled' });
      return;
    }
    const message = pipeline.errorMessage(error);
    if (snapshot !== null) {
      this.lastOutcomes.set(file, { snapshot, outcome: { error: message } });
    }
    this.post(file, panel, { type: 'failed', message: redactText(message, snapshot?.secrets ?? {}), kind: 'network' });
  }

  /** Saves the last outcome (response or error) of this request: what was sent, kept in the host, not taken from the webview. */
  async saveResponse(file) {
    const last = this.lastOutcomes.get(file);
    if (!last) {
      vscode.window.showInformationMessage('Nothing to save yet: send the request first.');
      return;
    }
    const saved = store.writeResponseFile(file, last.snapshot, last.outcome);
    await this.model.refreshDir(store.requestsDirOf(file));
    const answer = await vscode.window.showInformationMessage(`Response saved: ${path.basename(saved)}`, 'Open');
    if (answer === 'Open') {
      vscode.window.showTextDocument(vscode.Uri.file(saved), { viewColumn: vscode.ViewColumn.Beside });
    }
  }
}

module.exports = { RequestPanels };
