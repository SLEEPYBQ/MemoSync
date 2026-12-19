#!/bin/bash
# Idempotent Cloud Agent bootstrap for macOS. Runs under /bin/bash 3.2.
set -euo pipefail

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! command -v bun >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    brew install bun
  else
    curl -fsSL https://bun.sh/install | bash
  fi
fi

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:$PATH"
bun --version

bun install --frozen-lockfile
bun run build
bun install --cwd mobile --frozen-lockfile
