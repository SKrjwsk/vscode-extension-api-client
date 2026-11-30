<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/logo-dark.svg">
  <img src="media/logo-light.svg" alt="API Client logo" width="72">
</picture>

# API Client

**A small HTTP client for VS Code that keeps requests as `.request.json` files next to your code and keeps secrets out of the repository and masks them in the request tab and in saved responses.**

[![CI](https://github.com/SKrjwsk/vscode-extension-api-client/actions/workflows/ci.yml/badge.svg)](https://github.com/SKrjwsk/vscode-extension-api-client/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-lightgrey.svg)](package.json)

## Why

Big API clients keep your collections in their own app or cloud account. The requests drift away from the code they test, a teammate cannot review them in a pull request, and a coding agent working in the repository cannot read or add them.

Plain `.http` files fix that, but the token usually ends up in the same folder: one careless commit, one agent that reads the file, one saved response with the `Authorization` header, and it is gone.

API Client stores every request as a small JSON file in `.requests/` inside the project. Public variables sit in committed `env*.json` files, secrets in gitignored dotenv files. A secret is sent only to the hosts its own secrets file allows, the request tab shows `{{token}}` instead of the value (also where a response echoes it back), and saved responses are masked before they touch the disk.

![A synthetic VS Code window: the Endpoints tree with requests and saved responses, and a request tab whose headers and preview show the secret as {{token}}](media/request-tab.svg)

## Install

**1. Install the ready-made file.** Download [`skrjwsk.api-client-0.2.0.vsix`](https://github.com/SKrjwsk/vscode-extension-api-client/raw/master/skrjwsk.api-client-0.2.0.vsix) from this repository and run:

```bash
code --install-extension skrjwsk.api-client-0.2.0.vsix
```

**2. Build it yourself.** You need `node`, `bash` and `zip`; there is nothing to `npm install`:

```bash
git clone https://github.com/SKrjwsk/vscode-extension-api-client.git
cd vscode-extension-api-client
./tests/run-tests.sh   # prints ALL OK, then SMOKE OK
./build.sh             # writes skrjwsk.api-client-0.2.0.vsix to the repository root
code --install-extension skrjwsk.api-client-0.2.0.vsix
```

Or paste this to your agent: *Install the VS Code extension from `https://github.com/SKrjwsk/vscode-extension-api-client`: clone it, run `./tests/run-tests.sh` and stop if it does not end with SMOKE OK, then run `./build.sh` and install the printed `.vsix` with `code --install-extension`. Tell me to run Developer: Reload Window.*

Then run **Developer: Reload Window**.

## First use

1. Open a project folder and click the arrows icon in the activity bar. Click **+** in the **Endpoints** view, name the request, and a `.requests/` folder with the request file appears.
2. Type `https://api.example.com/v1/orders` (any API you can reach) and press **Enter**. The response shows up below, JSON indented and colored.
3. Click the environment button on the project, choose **+ New environment…** and call it `dev`. Two files open: put public values in `env.dev.json` (`{ "baseUrl": "https://api.example.com" }`) and the secret in the gitignored secrets file (`token=…` and `allowedHosts=api.example.com`). Use `{{baseUrl}}` and `Bearer {{token}}` in the request.

## Everyday use cases

- **Requests reviewed with the code.** A new endpoint lands in a pull request together with `.requests/orders/create-order.request.json`. The reviewer clicks it and sends it against their own `dev` environment.
- **A coding agent writes the requests.** The format is plain JSON, so an agent can generate a folder of requests from your routes. It works with `{{token}}` placeholders and never needs the secret value; the extension fills it in at send time.
- **Dev, staging, production.** One request, several environments. Production gets a red frame, and anything that can change data (POST, PUT, DELETE, a method override header) asks before it goes out.
- **Keeping evidence.** **Save response** writes a timestamped JSON file under `.requests/.responses/` with what was sent and what came back, secrets replaced by `{{name}}`. **Run all requests** on a folder sends the whole set and saves every result with one timestamp, so a run is easy to compare with the previous one.

## How it works

![How API Client works](media/how-it-works.svg)

- **The host does everything, the webview only displays.** Reading files, resolving variables, sending and saving run in the extension host. The request tab receives variable names and states (`public`, `secret`, `missing`) instead of secret values, and responses and errors with secret values replaced by `{{name}}`.
- **Nothing literal reaches the server.** An undefined `{{variable}}`, an invalid placeholder or a placeholder inside a variable value stops the send, and the tab lists what is missing and which environment defines it.
- **Secrets follow the allow list, not the URL.** `allowedHosts` lives in the same gitignored file as the secret and applies only to the secrets of that file. Changing `baseUrl` in a committed `env.json` cannot redirect the token to another host, secrets from a secrets file the git index lists as tracked are not sent (best effort, see Limitations), and plain `http` is refused except for loopback.
- **Responses stay as the server sent them.** JSON is re-indented without parsing, so large integers, `1.10` and duplicate keys are not altered. Headers are shown raw, in their original order.
- **No symlink escapes.** Every read and write inside `.requests` refuses symlinks, a symlinked `.requests` folder and paths that resolve outside it, so a planted link cannot make the extension touch other files.
- **Trusted workspaces only.** The extension is disabled in Restricted Mode and in virtual workspaces.
- **Logic without VS Code.** File access, variables, masking, formatting and sending are plain Node modules tested with `node`; the VS Code layer is covered by a smoke test with a stubbed `vscode` module.

The file format and the full behavior are in [SPEC.md](SPEC.md).

## Settings

- `apiClient.maxDepth` (default `5`): how many folder levels below the workspace are searched for `.requests`
- `apiClient.timeoutMs` (default `30000`): limit for the whole request
- `apiClient.excludeDirs` (default `node_modules`, `vendor`, `var`, `dist`, `build`): folder names that are not searched

## Limitations

- HTTP only: no redirect following, no auth other than headers, no body other than text, no import from other clients
- Self-signed certificates are rejected
- Dotenv values cannot span several lines
- Masking covers the plain, URL-encoded, base64, JSON-escaped and punycode forms of a secret, ignoring case; an API can still return it in another form, and then it reaches the request tab and a saved response
- Requests without secrets can go to any host, including the local network
- Detecting a secrets file tracked by git is best effort: a split index, an index above 64 MB or an unreadable index counts as not tracked (see [SPEC.md](SPEC.md))
- Developed and tested on macOS; Linux and Windows are not tested

## License

[MIT](LICENSE) · [Changelog](CHANGELOG.md)
