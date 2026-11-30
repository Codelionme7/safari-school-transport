#!/usr/bin/env bash
set -euo pipefail

# Activate pnpm 9.15.4 via corepack (with npm fallback for environments without corepack shims).
if ! pnpm --version 2>/dev/null | grep -q "^9\.15\.4$"; then
  if command -v corepack >/dev/null 2>&1; then
    sudo corepack enable || corepack enable || true
    corepack prepare pnpm@9.15.4 --activate || npm install -g pnpm@9.15.4
  else
    npm install -g pnpm@9.15.4
  fi
fi

# Bootstrap local .env from template if missing.
if [[ ! -f .env && -f .env.example ]]; then
  cp .env.example .env
fi

# Install workspace dependencies.
pnpm install

cat <<'EOF'

Codespaces setup complete. Next commands:
  pnpm verify
  pnpm infra:up
  pnpm db:migrate
  REQUIRE_DB_TESTS=true pnpm test:db
  pnpm healthcheck
  pnpm telemetry:dry-run

EOF
