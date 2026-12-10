#!/bin/bash
# Nightshift server CLI wrapper (`nightshift`). Reuses the bundled Electron
# binary as the Node runtime so the CLI runs directly from app.asar without
# shipping a second Node binary.
set -euo pipefail

export ELECTRON_RUN_AS_NODE=1
exec /usr/lib/nightshift/nightshift /usr/lib/nightshift/resources/app.asar/apps/server/dist/bin.mjs "$@"
