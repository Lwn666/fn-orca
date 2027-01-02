#!/bin/bash
# 构建 FPK：
#   默认走正式签名打包（fnpack build，打包前检查 fnpack cert status）
#   仅在传入 --nosign 或设置 NOSIGN=1 时才走未签名调试包（fnpack build --nosign）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

NOSIGN="${NOSIGN:-0}"
for arg in "$@"; do
  case "$arg" in
    --nosign) NOSIGN=1 ;;
    -h|--help)
      echo "用法：scripts/build.sh [--nosign]"
      exit 0
      ;;
    *)
      echo "未知参数：$arg" >&2
      exit 1
      ;;
  esac
done

manifest_get() {
  local key="$1"
  awk -F= -v k="$key" '{
    kk = $1; gsub(/^[ \t]+|[ \t]+$/, "", kk)
    if (kk == k) {
      val = substr($0, index($0, "=") + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", val)
      print val
      exit
    }
  }' manifest
}

MANIFEST_VER="$(manifest_get version)"
MANIFEST_PLATFORM="$(manifest_get platform)"
[ -n "$MANIFEST_VER" ] || { echo "manifest 缺少 version 字段" >&2; exit 1; }
[ -n "$MANIFEST_PLATFORM" ] || { echo "manifest 缺少 platform 字段" >&2; exit 1; }

if [ ! -f THIRD_PARTY_LICENSES.md ]; then
  echo "缺少 THIRD_PARTY_LICENSES.md（内置分发上游 stablyai/orca 必须保留 MIT 声明）" >&2
  exit 1
fi

if ! cmp -s THIRD_PARTY_LICENSES.md app/THIRD_PARTY_LICENSES.md; then
  echo '随包许可缺失或过期：请先核对并同步 THIRD_PARTY_LICENSES.md 到 app/。' >&2
  exit 1
fi

if [ ! -x app/server/bin/orca-ide ]; then
  if [ "${STRICT_VERSION_MATCH:-0}" = "1" ]; then
    bash scripts/fetch-orca-server.sh "$MANIFEST_VER"
  else
    bash scripts/fetch-orca-server.sh
  fi
fi

if [ ! -f app/server/VERSION ]; then
  echo "缺少 app/server/VERSION，无法校验版本信息" >&2
  exit 1
fi
SERVER_VER="$(head -n 1 app/server/VERSION | tr -d '\r' | sed 's/^[Oo]rca[[:space:]]\+//; s/^v//; s/[[:space:]]*$//')"
NORM_MANIFEST_VER="${MANIFEST_VER#v}"
SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$'
if [[ ! "$NORM_MANIFEST_VER" =~ $SEMVER_RE ]]; then
  echo "manifest version 格式不合法（应为 X.Y.Z）：$MANIFEST_VER" >&2
  exit 1
fi
if [[ ! "$SERVER_VER" =~ $SEMVER_RE ]]; then
  echo "app/server/VERSION 格式不合法（应为 X.Y.Z）：$SERVER_VER" >&2
  exit 1
fi
if [ "$SERVER_VER" != "$NORM_MANIFEST_VER" ]; then
  if [ "${STRICT_VERSION_MATCH:-0}" = "1" ]; then
    echo "版本不一致（STRICT_VERSION_MATCH=1）：manifest version=$NORM_MANIFEST_VER，但 app/server/VERSION=$SERVER_VER" >&2
    exit 1
  fi
  echo "提示：manifest version=$NORM_MANIFEST_VER 与 app/server/VERSION=$SERVER_VER 不同（FPK 独立迭代，继续构建；如需强制一致请设 STRICT_VERSION_MATCH=1）" >&2
fi

# 校验内置 Node 二进制架构是否匹配 manifest platform
NODE_BIN=""
for _cand in app/server/runtimes/*/bin/node; do
  if [ -x "$_cand" ]; then
    NODE_BIN="$_cand"
    break
  fi
done
[ -n "$NODE_BIN" ] || { echo "缺少 app/server/runtimes/*/bin/node，无法校验架构" >&2; exit 1; }

detect_arch() {
  local bin="$1"
  if command -v file >/dev/null 2>&1; then
    local info
    info="$(file -b "$bin" 2>/dev/null || true)"
    case "$info" in
      *x86-64*|*x86_64*|*"Intel 80386"*) echo "x86"; return 0 ;;
      *aarch64*|*ARM*a64*|*"ARM, EABI"*) echo "arm64"; return 0 ;;
    esac
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import struct, sys
b = open(sys.argv[1], "rb").read(20)
if len(b) < 20 or b[:4] != b"\x7fELF":
    sys.exit(1)
endian = "<" if b[5] == 1 else ">"
em = struct.unpack(endian + "H", b[18:20])[0]
if em in (62, 3): print("x86")
elif em in (183, 40): print("arm64")
else: sys.exit(1)
' "$bin" && return 0
  fi
  echo "unknown"
}

BIN_ARCH="$(detect_arch "$NODE_BIN")"
case "$MANIFEST_PLATFORM" in
  x86|amd64|x86_64) EXPECT_ARCH="x86" ;;
  arm|arm64|aarch64) EXPECT_ARCH="arm64" ;;
  *) echo "不支持的 manifest platform：$MANIFEST_PLATFORM" >&2; exit 1 ;;
esac
if [ "$BIN_ARCH" != "$EXPECT_ARCH" ]; then
  echo "架构不一致：manifest platform=$MANIFEST_PLATFORM（期望 $EXPECT_ARCH），但 $NODE_BIN 实际为 $BIN_ARCH" >&2
  exit 1
fi

for client in app/server/out/{web,renderer} app/{web,renderer}; do
  if [ -e "$client/web-index.html" ]; then
    echo "发现会由原生端口直接提供的网页，请先重新拉取纯服务端。" >&2
    exit 1
  fi
done
# Include the reviewed companion automatically only for its pinned runtime.
if [ "${WITH_ORCA_WEB:-auto}" = auto ] && [ "$SERVER_VER" = 1.4.327 ] && [ "$BIN_ARCH" = x86 ]; then
  WITH_ORCA_WEB=1
fi
if [ "${WITH_ORCA_WEB:-0}" = "1" ]; then
  bash scripts/fetch-workspace.sh
  node --experimental-vm-modules scripts/pack-workspace.mjs
elif [ -e app/server/fn-web ]; then
  echo "检测到上次构建的网页资源，请先重新拉取纯服务端再打包。" >&2
  exit 1
fi

chmod +x cmd/* scripts/*.sh

if [ "$NOSIGN" = "1" ]; then
  echo "警告：正在构建未签名调试包（--nosign），该包不可直接提交至飞牛官方应用中心！" >&2
  fnpack build --nosign
else
  if ! fnpack cert status >/dev/null 2>&1; then
    echo "错误：未检测到可用的飞牛开发者签名证书，请先执行 fnpack cert status 排查并配置证书；仅本地调试可使用 scripts/build.sh --nosign 或 NOSIGN=1 scripts/build.sh" >&2
    exit 1
  fi
  fnpack build
fi
APPNAME="$(manifest_get appname)"
ls -la "${APPNAME}.fpk"
