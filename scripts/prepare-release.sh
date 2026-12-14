#!/usr/bin/env bash
#
# MoroJS Stacks Release Preparation Script
#
# Validation-only: confirms the package is releasable. Does NOT touch the
# version or git in any way. Use this before `npm run publish-release`, or
# run them together via `npm run release`.
#
# Steps:
#   - Clean previous build
#   - Reinstall deps (npm ci)
#   - Typecheck
#   - Lint
#   - Build
#   - Unit tests (the integration suites need databases and sibling checkouts,
#     so they are not part of release preparation)
#   - CLI smoke test, including a registry build
#   - npm audit of the shipped dependencies (fails the run), then of the whole
#     tree including development dependencies (printed, never fails the run)
#   - Pack dry-run

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

step() {
  echo ""
  echo "==> $*"
}

step "Cleaning previous build"
npm run clean

step "Installing dependencies (npm ci)"
npm ci

step "Type checking"
npm run typecheck

step "Running linter"
npm run lint

# Built before the tests: some unit tests run against dist/.
step "Building project"
npm run build

step "Running unit tests"
npm run test:unit

step "Verifying CLI"
node bin/stacks.js --version
node bin/stacks.js --help > /dev/null

SMOKE_DIR="$(mktemp -d)"
trap 'rm -rf "$SMOKE_DIR"' EXIT
REGISTRY_OUT="$(node bin/stacks.js registry build --from registry --out "$SMOKE_DIR")"
echo "$REGISTRY_OUT"
if ! echo "$REGISTRY_OUT" | grep -q 'Built a registry with 22 modules and 2 stacks'; then
  echo "Registry build did not report 22 modules and 2 stacks." >&2
  exit 1
fi

step "Checking shipped dependencies for known vulnerabilities"
npm audit --omit=dev --audit-level=moderate

step "Whole-tree npm audit, development dependencies included (information only)"
npm audit || true

step "Verifying package contents"
npm pack --dry-run

echo ""
echo "Release preparation complete."
echo ""
echo "Next:"
echo "  1. Bump the version in package.json"
echo "  2. Stage your release changes:   git add -A"
echo "  3. Publish:                      npm run publish-release"
echo ""
echo "  (preview first with: npm run publish-release -- --dry-run)"
