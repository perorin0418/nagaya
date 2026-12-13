#!/bin/sh
# 消す前: 動いているシステムのサービスを止める（ユーザーの設定・前回の表示は消さない）
# 更新（新しい版への入れ直し）のときは止めない。動いている中継機は、更新を依頼したものなら自分で起動し直す
#   rpm: $1 が 0 なら消す、1 以上なら更新。deb: remove・purge なら消す、upgrade なら更新
case "$1" in
  0|remove|purge) ;;
  *) exit 0 ;;
esac
if [ -d /run/systemd/system ]; then
  systemctl disable --now nagaya-service-update.path >/dev/null 2>&1 || true
  for u in $(systemctl list-units --plain --no-legend 'nagaya-service@*.service' 2>/dev/null | awk '{print $1}'); do
    systemctl stop "$u" >/dev/null 2>&1 || true
  done
fi
rm -rf /var/lib/nagaya-service/update
exit 0
