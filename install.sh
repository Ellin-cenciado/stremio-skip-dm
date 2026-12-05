#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22 or newer is required." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node.js 22 or newer is required (found $(node -v))." >&2
  exit 1
fi

chmod +x "$ROOT/bin/stremio-dm.js"
node "$ROOT/bin/stremio-dm.js" install

cat <<'EOF'

Installed.

Next steps:
  1. Start Stremio from the "Stremio" application launcher.
     (It now runs through stremio-dm launch and enables the download bridge.)
  2. If Stremio is already open, run:
       stremio-dm restart --yes
     once to restart it with the bridge.
  3. Right-click any stream and choose "Download".

Useful commands:
  stremio-dm status
  stremio-dm doctor
  stremio-dm list
  stremio-dm open
EOF
