#!/bin/bash
# 下载官方 Orca 服务端包（orca-server-linux-<arch>.tar.gz）到 app/server
# 用法：scripts/fetch-orca-server.sh [版本号，如 1.4.324；留空取最新]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/app/server"
VERSION="${1:-}"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "不支持的系统架构：$RAW_ARCH" >&2; exit 1 ;;
esac
BASE="https://github.com/stablyai/orca/releases"

if [ -n "$VERSION" ]; then
  V="${VERSION#v}"
  if [[ ! "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]]; then
    echo "版本号格式不正确：$VERSION" >&2
    exit 1
  fi
  TAG="v${V}"
else
  TAG="$(curl --proto '=https' --tlsv1.2 -fsSI "$BASE/latest" \
    | tr -d '\r' \
    | awk 'tolower($1) == "location:" { sub(/[?#].*$/, "", $2); sub(/\/+$/, "", $2); sub(/.*\//, "", $2); tag=$2 } END { print tag }')"
fi
[ -n "$TAG" ] || { echo "无法获取 Orca 最新版本号" >&2; exit 1; }

ASSET="orca-server-linux-${ARCH}.tar.gz"
TMP="$(mktemp -d)"
STAGE=""
OLD=""
cleanup() {
  rm -rf "$TMP"
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then rm -rf "$STAGE"; fi
}
trap cleanup EXIT

echo "下载 Orca $TAG ($ARCH) ..."
curl --proto '=https' --tlsv1.2 --proto-redir '=https' -fSL --retry 3 -o "$TMP/$ASSET" "$BASE/download/$TAG/$ASSET"
curl --proto '=https' --tlsv1.2 --proto-redir '=https' -fSL --retry 3 -o "$TMP/sums" "$BASE/download/$TAG/orca-server-sha256sums.txt"
(
  cd "$TMP"
  MATCH="$(awk -v f="$ASSET" '{ sub(/\r$/, "") } NF == 2 && length($1) == 64 && $1 ~ /^[0-9a-fA-F]+$/ && ($2 == f || $2 == "*"f) { print; exit }' sums)"
  [ -n "$MATCH" ] || { echo "校验文件中未找到 $ASSET" >&2; exit 1; }
  printf '%s\n' "$MATCH" | sha256sum -c -
)

mkdir -p "$ROOT/app"
STAGE="$(mktemp -d "$ROOT/app/.server-stage.XXXXXX")"
# 解压前拒绝绝对路径、.. 穿越与符号/硬链接条目
tar -tzf "$TMP/$ASSET" > "$TMP/entries"
if grep -Eq '^/|(^|/)\.\.(/|$)' "$TMP/entries"; then
  echo "错误：更新包包含不安全的路径条目" >&2
  exit 1
fi
tar -tvzf "$TMP/$ASSET" > "$TMP/entries"
if grep -Eq '^[lh]' "$TMP/entries"; then
  echo "错误：更新包包含符号链接或硬链接条目" >&2
  exit 1
fi
tar -xzf "$TMP/$ASSET" -C "$STAGE" --strip-components=1
if [ ! -x "$STAGE/bin/orca-ide" ]; then
  echo "解压后的目录缺少可执行文件 bin/orca-ide" >&2
  exit 1
fi

if [ -d "$DEST" ]; then
  OLD="${DEST}.old-$$"
  rm -rf "$OLD"
  mv "$DEST" "$OLD"
fi
if ! mv "$STAGE" "$DEST"; then
  if [ -n "$OLD" ] && [ -d "$OLD" ]; then mv "$OLD" "$DEST"; fi
  exit 1
fi
STAGE=""
if [ -n "$OLD" ] && [ -d "$OLD" ]; then rm -rf "$OLD"; fi
echo "Orca 服务端 $TAG 已解压到 $DEST"
