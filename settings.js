const vscode = require('vscode');

function settings() {
  const config = vscode.workspace.getConfiguration('apiClient');
  return {
    excludeDirs: config.get('excludeDirs'),
    maxDepth: config.get('maxDepth'),
    timeoutMs: config.get('timeoutMs'),
  };
}

module.exports = { settings };
