#!/bin/bash
# 构建 FPK（本地调试未签名包）：先确保 app/server 存在，再执行 fnpack build --nosign
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [ ! -x app/server/bin/orca-ide ]; then
  bash scripts/fetch-orca-server.sh
fi
chmod +x cmd/* scripts/*.sh
fnpack build --nosign
ls -la Orca.fpk
