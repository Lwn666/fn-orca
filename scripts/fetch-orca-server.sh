#!/bin/bash
# 下载官方 Orca 服务端包（orca-server-linux-<arch>.tar.gz）到 app/server
# 用法：scripts/fetch-orca-server.sh [版本号，如 1.4.324；留空取最新]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/app/server"
VERSION="${1:-}"
ARCH="$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')"
BASE="https://github.com/stablyai/orca/releases"

if [ -n "$VERSION" ]; then
  TAG="v${VERSION#v}"
else
  TAG="$(curl -fsSI "$BASE/latest" | awk -F/ 'tolower($1) ~ /^location:/ {gsub(/\r/,"",$NF); print $NF}' | tail -1)"
fi
[ -n "$TAG" ] || { echo "无法获取 Orca 最新版本号" >&2; exit 1; }

ASSET="orca-server-linux-${ARCH}.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "下载 Orca $TAG ($ARCH) ..."
curl -fSL --retry 3 -o "$TMP/$ASSET" "$BASE/download/$TAG/$ASSET"
curl -fSL --retry 3 -o "$TMP/sums" "$BASE/download/$TAG/orca-server-sha256sums.txt"
( cd "$TMP" && grep " ${ASSET}\$" sums | sha256sum -c - )

rm -rf "$DEST"
mkdir -p "$DEST"
tar -xzf "$TMP/$ASSET" -C "$DEST" --strip-components=1
echo "Orca 服务端 $TAG 已解压到 $DEST"
