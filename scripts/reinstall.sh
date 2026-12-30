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
  # /home/<user>、/tmp/<x> 等浅层路径一律拦截（rm -rf 误伤面太大）；
  # 更深的显式路径视为管理员明确指定，放行
  case "$p" in
    /home/*/* | /opt/*/* | /srv/*/* | /tmp/*/* | /mnt/*/* | /media/*/*)
      return 1
      ;;
  esac
  [[ ! "$p" =~ ^/vol[0-9]+(/@appdata)?$ ]] || return 0
  case "$p" in
    / | /etc | /etc/* | /usr | /usr/* | /var | /var/* | /bin | /bin/* | /sbin | /sbin/* \
    | /lib | /lib/* | /lib64 | /lib64/* | /boot | /boot/* | /dev | /dev/* \
    | /proc | /proc/* | /sys | /sys/* | /run | /run/* | /root | /root/* \
    | /home | /home/* | /opt | /opt/* | /srv | /srv/* | /tmp | /tmp/* | /mnt | /mnt/* | /media | /media/*)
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
for _port in "$ORCA_PORT" "$CONSOLE_PORT"; do
  case "$_port" in
    ''|*[!0-9]*)
      echo "错误：端口必须为 1025-65535 的整数：$(sanitize_display "$_port")" >&2
      exit 1
      ;;
  esac
  if [ "$_port" -lt 1025 ] || [ "$_port" -gt 65535 ]; then
    echo "错误：端口必须为 1025-65535 的整数：$_port" >&2
    exit 1
  fi
done
if [ "$ORCA_PORT" -eq "$CONSOLE_PORT" ]; then
  echo "错误：ORCA_PORT 与 CONSOLE_PORT 不能相同" >&2
  exit 1
fi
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

app_state() {
  appcenter-cli list 2>/dev/null | awk -v name="$APPNAME" '
    BEGIN { target = tolower(name) }
    {
      line = $0
      gsub(/[│|]/, " ", line)
      n = split(line, f, /[ \t]+/)
      matched = 0
      for (i = 1; i <= n; i++) {
        if (tolower(f[i]) == target) { matched = 1; break }
      }
      if (!matched) next
      for (i = 1; i <= n; i++) {
        tok = tolower(f[i])
        if (tok == target) continue
        if (tok == "running") { print "running"; found = 1; exit }
        if (tok == "starting" || tok == "start" || tok == "restarting") { print "starting"; found = 1; exit }
        if (tok == "stopping" || tok == "stop") { print "stopping"; found = 1; exit }
        if (tok == "stopped" || tok == "exited" || tok == "inactive") { print "stopped"; found = 1; exit }
        if (tok == "failed" || tok == "error") { print "failed"; found = 1; exit }
      }
      print "unknown"; found = 1; exit
    }
    END { if (!found) print "unknown" }
  ' || echo "unknown"
}

is_app_pid_alive() {
  local pid_file="$VAR/app.pid"
  [ -r "$pid_file" ] || return 1
  local pid=""
  pid="$(head -n 1 "$pid_file" 2>/dev/null | tr -d '[:space:]' || true)"
  [ -n "$pid" ] && [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local proc_dir="${ORCA_PROC_ROOT:-/proc}/${pid}"
  if [ -r "${proc_dir}/stat" ]; then
    local stat_line="" proc_state=""
    { IFS= read -r stat_line < "${proc_dir}/stat"; } 2>/dev/null || true
    if [ -n "$stat_line" ]; then
      stat_line="${stat_line##*) }"
      proc_state="${stat_line%% *}"
      [ "$proc_state" != "Z" ] || return 1
    fi
  fi
  if [ -r "${proc_dir}/cmdline" ]; then
    local cmdline=""
    cmdline="$({ tr '\0' ' ' < "${proc_dir}/cmdline"; } 2>/dev/null || true)"
    if [ -n "$cmdline" ]; then
      case "$cmdline" in
        *console/server.mjs*) return 0 ;;
        *) return 1 ;;
      esac
    fi
  fi
  return 0
}

is_app_active() {
  local st
  st="$(app_state)"
  if [ "$st" = "running" ] || [ "$st" = "starting" ] || [ "$st" = "stopping" ]; then
    return 0
  fi
  is_app_pid_alive
}

stop_and_wait() {
  local rounds="${ORCA_STOP_WAIT_ROUNDS:-30}"
  local i=0 st=""
  if ! appcenter-cli stop "$APPNAME" >/dev/null 2>&1; then
    return 1
  fi
  while [ "$i" -lt "$rounds" ]; do
    st="$(app_state)"
    if ! is_app_pid_alive && [ "$st" != "running" ] && [ "$st" != "starting" ] && [ "$st" != "stopping" ]; then
      return 0
    fi
    if [ "$i" -gt 0 ] && [ "$((i % 5))" -eq 0 ]; then
      appcenter-cli stop "$APPNAME" >/dev/null 2>&1 || true
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

wait_for_running() {
  local rounds="${ORCA_START_WAIT_ROUNDS:-30}"
  local i=0 st=""
  while [ "$i" -lt "$rounds" ]; do
    if ! appcenter-cli check "$APPNAME" >/dev/null 2>&1; then
      sleep 1
      i=$((i + 1))
      continue
    fi
    st="$(app_state)"
    if [ "$st" = "running" ] || [ "$st" = "unknown" ]; then
      return 0
    fi
    if [ "$i" -ge 3 ] && { [ "$st" = "stopped" ] || [ "$st" = "failed" ]; }; then
      return 1
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

# 若旧实例正在运行，先尝试停机再备份，避免拷贝到写入中的文件或陈旧 PID
if is_app_active; then
  stop_and_wait || true
fi

if [ -d "$VAR" ]; then
  rm -rf -- "$BAK"
  cp -a -- "$VAR" "$BAK"
fi

INSTALLED=0
appcenter-cli install-local -d "$SRC" -e "$ENVF" -a no >"$LOCAL_LOG" 2>&1 || true
CONFIRMED=0
for i in 1 2 3; do
  if [ "$INSTALLED" -eq 0 ] && appcenter-cli install-fpk -e "$ENVF" "$FPK" >"$FPK_LOG" 2>&1; then
    INSTALLED=1
  fi
  sleep 2
  if [ "$INSTALLED" -eq 1 ] && appcenter-cli check "$APPNAME" >/dev/null 2>&1; then
    CONFIRMED=1
    break
  fi
done
if [ "$CONFIRMED" -ne 1 ]; then
  echo "未确认安装成功，保留备份：$BAK" >&2
  exit 1
fi
# install-fpk 可能异步拉起新实例：恢复数据目录前必须确认旧/新实例均已退出，避免替换活进程持有的 console.log / app.pid
if ! stop_and_wait; then
  echo "停机失败或实例未在预期时间内退出，取消恢复并保留备份：$BAK" >&2
  exit 1
fi
sleep 1
if is_app_active; then
  if ! stop_and_wait; then
    echo "检测到应用被重新拉起且无法停止，取消恢复并保留备份：$BAK" >&2
    exit 1
  fi
fi
if [ -d "$BAK" ]; then
  rm -rf -- "$VAR"
  if ! cp -a -- "$BAK" "$VAR"; then
    echo "错误：恢复数据目录失败，原始备份保留在：$BAK" >&2
    exit 1
  fi
  chown -R -- "${APPNAME}:${APPNAME}" "$VAR" 2>/dev/null || chown -R -- Orca:Orca "$VAR" 2>/dev/null || true
  chmod 600 -- "$VAR/settings.json" "$VAR/access_sessions.json" 2>/dev/null || true
fi
# 清理备份中带回的旧 PID，避免后续启动误判
rm -f -- "$VAR/app.pid"

if ! appcenter-cli start "$APPNAME" >/dev/null 2>&1; then
  echo "启动失败，保留备份：$BAK" >&2
  exit 1
fi
if ! wait_for_running; then
  echo "启动后未进入 running 状态（当前：$(app_state)），保留备份：$BAK" >&2
  exit 1
fi
rm -rf -- "$BAK"
appcenter-cli list 2>/dev/null | grep -i -- "$APPNAME" || true
