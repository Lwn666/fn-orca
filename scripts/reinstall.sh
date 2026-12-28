#!/bin/bash
# 安全重装 Orca FPK：保留 /vol1/@appdata/Orca（含配对身份、设置、agent 配置），避免卸载重装导致手机重新配对。
# 用法：sudo bash reinstall.sh /vol1/1000/Claude/orca-fpk
set -e
SRC="${1:-/vol1/1000/Claude/orca-fpk}"
VAR=/vol1/@appdata/Orca
BAK=/vol1/@appdata/Orca.reinstall-backup
ENVF=/tmp/orca-install-$$.env
printf 'port=6768\nconsole_port=6769\n' > "$ENVF"
rm -rf "$BAK"
if [ -d "$VAR" ]; then cp -a "$VAR" "$BAK"; fi
appcenter-cli install-local -d "$SRC" -e "$ENVF" -a no >/tmp/orca-install-local.log 2>&1 || true
for i in 1 2 3; do
  appcenter-cli install-fpk -e "$ENVF" "$SRC/Orca.fpk" >/tmp/orca-install-fpk.log 2>&1 || true
  sleep 2
  if appcenter-cli check Orca >/dev/null 2>&1; then break; fi
done
if [ -d "$BAK" ]; then
  rm -rf "$VAR"
  cp -a "$BAK" "$VAR"
  chown -R Orca:Orca "$VAR"
  chmod 600 "$VAR/settings.json" 2>/dev/null || true
  rm -rf "$BAK"
fi
appcenter-cli stop Orca >/dev/null 2>&1 || true
sleep 1
appcenter-cli start Orca >/dev/null 2>&1 || true
sleep 3
appcenter-cli list 2>/dev/null | grep -i orca || true
