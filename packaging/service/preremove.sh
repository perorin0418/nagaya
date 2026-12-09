#!/bin/sh
# 消す前: 動いているシステムのサービスを止める（ユーザーの設定・前回の表示は消さない）
if [ -d /run/systemd/system ]; then
  for u in $(systemctl list-units --plain --no-legend 'nagaya-service@*.service' 2>/dev/null | awk '{print $1}'); do
    systemctl stop "$u" >/dev/null 2>&1 || true
  done
fi
exit 0
