#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "JamCast needs Node.js 20 or newer. Install it from https://nodejs.org/."
  exit 1
fi
if [ ! -f node_modules/express/package.json ]; then
  echo "Installing dependencies..."
  npm install
fi
exec node host.js "$@"
