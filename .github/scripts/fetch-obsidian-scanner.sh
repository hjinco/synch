#!/usr/bin/env bash
set -euo pipefail
cd "${RUNNER_TEMP:?}"
curl -fsSL --retry 3 https://raw.githubusercontent.com/obsidianmd/obsidian-workflows/8167caed39664214d82c86fdfa32e06d8d55f61d/dist/index.js -o obsidian-workflows.mjs
echo '0cefb01db0012943ac14b67e1f19b780a73a104aa3ab34b908ddc44bd82b49c1  obsidian-workflows.mjs' | shasum -a 256 -c -
