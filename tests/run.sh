#!/usr/bin/env bash
# Run the full self-test suite. Requires a running server for the e2e parts.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== unit tests (pure core) =="
node tests/core.test.js

echo
echo "== end-to-end tests (Playwright): reader behavior =="
BASE_URL="${BASE_URL:-http://127.0.0.1:8000}" node tests/e2e.test.js

echo
echo "== end-to-end tests (Playwright): local resume / multi-tab / storage =="
BASE_URL="${BASE_URL:-http://127.0.0.1:8000}" node tests/resume.test.js
