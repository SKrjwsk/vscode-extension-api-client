# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-11-28

First public release.

### Added
- Endpoints view in the activity bar: project → folders → requests → saved responses, with methods, counters, status dots and the active environment
- Request tab: method and URL bar, preview line with variable states, Params / Headers / Body tabs, response with indented and colored JSON and raw headers, Send / Cancel with keyboard shortcuts
- Requests stored as `.requests/**/*.request.json` next to the code; edits saved by the host without formatting churn, unknown fields kept, external changes reload the tab
- Variables from `env.json`, `env.<name>.json` and gitignored dotenv secrets files; environments with production warnings and confirmations for requests that can change data
- Secret rules: secrets sent only to `allowedHosts` over https (or loopback), secret values never sent to the webview, undefined variables stop the send
- Save response and Run all requests: timestamped JSON files under `.requests/.responses/` with secrets masked
- Symlink barrier for every read and write inside `.requests`
- Settings `apiClient.maxDepth`, `apiClient.timeoutMs`, `apiClient.excludeDirs`
