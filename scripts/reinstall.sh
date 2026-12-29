#!/bin/bash
# 安全重装 Orca FPK：保留应用数据目录（含配对身份、设置、agent 配置），避免卸载重装导致手机重新配对。
# 用法：sudo bash scripts/reinstall.sh <fpk目录>
# 可选环境变量：ORCA_PKGVAR（默认 /vol1/@appdata/<appname>）、ORCA_PORT（6768）、CONSOLE_PORT（6769）
set -euo pipefail

sanitize_display() {
  printf '%s' "$1" | LC_ALL=C tr -c '[:print:]' '?'
}

is_valid_appname() {
  local LC_ALL=C
  local name="$1"
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] && [[ "$name" != .* ]] && [[ "$name" != -* ]]
}

is_blocked_pkgvar_path() {
  local p="$1"
  [[ ! "$p" =~ ^/vol[0-9]+(/@appdata)?$ ]] || return 0
  case "$p" in
    / | /etc | /etc/* | /usr | /usr/* | /var | /var/* | /bin | /bin/* | /sbin | /sbin/* \
    | /lib | /lib/* | /lib64 | /lib64/* | /boot | /boot/* | /dev | /dev/* \
    | /proc | /proc/* | /sys | /sys/* | /run | /run/* | /root | /root/* \
    | /home | /opt | /srv | /tmp | /mnt | /media)
      return 0
      ;;
  esac
  return 1
}

is_valid_pkgvar() {
  local LC_ALL=C
  local var="$1"
  [[ -n "$var" ]] || return 1
  [[ "$var" != *[[:space:]]* ]] || return 1
  [[ "$var" != *[[:cntrl:]]* ]] || return 1
  [[ "$var" == /* ]] || return 1
  [[ ! "$var" =~ ^/+$ ]] || return 1
  [[ "$var" != *//* ]] || return 1
  [[ "$var" != */ ]] || return 1
  [[ ! "$var" =~ (^|/)\.\.?(/|$) ]] || return 1
  ! is_blocked_pkgvar_path "$var" || return 1
  [ ! -L "$var" ] || return 1
  # 对最近已存在祖先目录做 realpath 复核，防止经父目录符号链接（含悬空链接）逃逸到系统目录或卷根目录
  local ancestor="$var"
  local tail=""
  while [ "$ancestor" != "/" ] && [ ! -e "$ancestor" ] && [ ! -L "$ancestor" ]; do
    tail="/$(basename -- "$ancestor")${tail}"
    ancestor="$(dirname -- "$ancestor")"
  done
  if [ -L "$ancestor" ] && [ ! -e "$ancestor" ]; then
    return 1
  fi
  local real_anc=""
  if [ -e "$ancestor" ] && command -v realpath >/dev/null 2>&1; then
    real_anc="$(realpath -- "$ancestor" 2>/dev/null || true)"
  fi
  if [ -n "$real_anc" ]; then
    local resolved="${real_anc%/}${tail}"
    [ -n "$resolved" ] || resolved="/"
    ! is_blocked_pkgvar_path "$resolved" || return 1
  fi
}

SRC="${1:-${ORCA_FPK_DIR:-}}"
APPNAME=""
if [ -n "$SRC" ] && [ -f "$SRC/manifest" ]; then
  APPNAME="$(awk -F= '{
    k = $1; gsub(/^[ \t]+|[ \t]+$/, "", k)
    if (k == "appname") { v = $0; sub(/^[^=]*=/, "", v); gsub(/^[ \t]+|[ \t]+$/, "", v); print v; exit }
  }' "$SRC/manifest" 2>/dev/null || true)"
fi
APPNAME="${APPNAME:-Orca}"
if ! is_valid_appname "$APPNAME"; then
  echo "错误：manifest 中的 appname 非法：$(sanitize_display "$APPNAME")" >&2
  exit 1
fi
FPK="$SRC/${APPNAME}.fpk"
if [ ! -f "$FPK" ] && [ -f "$SRC/Orca.fpk" ]; then
  FPK="$SRC/Orca.fpk"
fi
if [ -z "$SRC" ] || [ ! -f "$FPK" ]; then
  echo "用法：$0 <包含 ${APPNAME}.fpk 的目录>" >&2
  exit 1
fi

if [ "${ORCA_PKGVAR+x}" = "x" ]; then
  VAR="$ORCA_PKGVAR"
else
  VAR="/vol1/@appdata/${APPNAME}"
fi
if ! is_valid_pkgvar "$VAR"; then
  echo "错误：ORCA_PKGVAR 非法，必须为不含空白/控制字符、非符号链接、不含 // 或 . / .. 路径段、不以 / 结尾且非系统或卷根目录的绝对路径" >&2
  exit 1
fi
ORCA_PORT="${ORCA_PORT:-6768}"
CONSOLE_PORT="${CONSOLE_PORT:-6769}"
BAK="${VAR}.reinstall-backup.$$"

TMPDIR_WORK="$(mktemp -d)"
cleanup() {
  rm -rf -- "$TMPDIR_WORK"
}
trap cleanup EXIT

umask 077
ENVF="$TMPDIR_WORK/orca-install.env"
LOCAL_LOG="$TMPDIR_WORK/install-local.log"
FPK_LOG="$TMPDIR_WORK/install-fpk.log"
printf 'port=%s\nconsole_port=%s\n' "$ORCA_PORT" "$CONSOLE_PORT" > "$ENVF"

if [ -d "$VAR" ]; then
  rm -rf -- "$BAK"
  cp -a -- "$VAR" "$BAK"
fi

INSTALLED=0
appcenter-cli install-local -d "$SRC" -e "$ENVF" -a no >"$LOCAL_LOG" 2>&1 || true
for i in 1 2 3; do
  if appcenter-cli install-fpk -e "$ENVF" "$FPK" >"$FPK_LOG" 2>&1; then
    INSTALLED=1
  fi
  sleep 2
  if appcenter-cli check "$APPNAME" >/dev/null 2>&1; then
    INSTALLED=1
    break
  fi
done

if [ "$INSTALLED" -ne 1 ]; then
  echo "安装失败，原始备份保留在：$BAK" >&2
  cat "$FPK_LOG" >&2 || true
  exit 1
fi

if [ -d "$BAK" ]; then
  rm -rf -- "$VAR"
  if ! cp -a -- "$BAK" "$VAR"; then
    echo "错误：恢复数据目录失败，原始备份保留在：$BAK" >&2
    exit 1
  fi
  chown -R -- "${APPNAME}:${APPNAME}" "$VAR" 2>/dev/null || chown -R -- Orca:Orca "$VAR" 2>/dev/null || true
  chmod 600 -- "$VAR/settings.json" "$VAR/access_sessions.json" 2>/dev/null || true
  rm -rf -- "$BAK"
fi

appcenter-cli stop "$APPNAME" >/dev/null 2>&1 || true
sleep 1
appcenter-cli start "$APPNAME" >/dev/null 2>&1 || true
sleep 3
appcenter-cli list 2>/dev/null | grep -i -- "$APPNAME" || true
