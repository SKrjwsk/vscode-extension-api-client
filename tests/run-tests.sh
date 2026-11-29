#!/usr/bin/env bash
# Runs unit and security tests (modules without vscode) and the smoke test (vscode stub) in a temp folder outside the source.
# Usage: ./tests/run-tests.sh
set -euo pipefail

EXTENSION="$(cd "$(dirname "$0")/.." && pwd)"
# explicit template: macOS mktemp without one ignores TMPDIR
WORK="$(mktemp -d "${TMPDIR:-/tmp}/api-client-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/unit/proj/.requests/api" "$WORK/unit/outside" "$WORK/security" \
         "$WORK/smoke/proj/.requests/api/base" "$WORK/smoke/proj/.requests/api/test-agent-1"
node "$EXTENSION/tests/unit.test.js" "$EXTENSION" "$WORK/unit"
node "$EXTENSION/tests/security.test.js" "$EXTENSION" "$WORK/security"
node "$EXTENSION/tests/smoke.test.js" "$EXTENSION" "$WORK/smoke"
