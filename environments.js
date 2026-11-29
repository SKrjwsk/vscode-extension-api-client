const vscode = require('vscode');
const path = require('path');
const store = require('./request-store');
const safeFs = require('./safe-fs');
const { listEnvironments } = require('./variables');

/** Active environment per `.requests` directory, remembered in the workspace state. */
class Environments {
  constructor(context) {
    this.state = context.workspaceState;
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
    context.subscriptions.push(this.emitter);
  }

  names(requestsDir) {
    return listEnvironments(requestsDir);
  }

  /** The chosen environment, or null when none is chosen or its files no longer exist. */
  active(requestsDir) {
    const name = this.state.get(`apiClient.environment:${requestsDir}`);
    return name && this.names(requestsDir).includes(name) ? name : null;
  }

  async set(requestsDir, name) {
    await this.state.update(`apiClient.environment:${requestsDir}`, name ?? undefined);
    this.emitter.fire(requestsDir);
  }

  /** Creates the shared and the secrets file of a new environment; returns both paths. */
  create(requestsDir, name) {
    store.ensureGitignored(requestsDir);
    const shared = path.join(requestsDir, `env.${name}.json`);
    const secrets = path.join(requestsDir, `.env.${name}`);
    safeFs.createTextFileIfMissing(requestsDir, shared, '{\n  \n}\n');
    safeFs.createTextFileIfMissing(
      requestsDir,
      secrets,
      `# Secrets of the ${name} environment, one per line: name=value\n# allowedHosts=api.example.com   (hosts the secrets of this file may be sent to)\n`,
    );
    return { shared, secrets };
  }
}

module.exports = { Environments };
