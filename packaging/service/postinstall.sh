#!/bin/sh
# 入れた後: systemd に新しいユニットを読ませ、次にすることを出す（中継機は自動では動かさない。どのユーザーで動かすかは入れた人が決める）
# 更新の依頼の置き場を作り、依頼を見張るユニット（nagaya-service-update.path）を有効にする
#   /var/lib/nagaya-service/update/        root だけが書ける。更新の結果（result.json）を置く
#   /var/lib/nagaya-service/update/inbox/  誰でも依頼を置けるが、一覧は見られず、他人のものは消せない（1733）
install -d -m 0755 /var/lib/nagaya-service /var/lib/nagaya-service/update
install -d -m 1733 /var/lib/nagaya-service/update/inbox
chmod 1733 /var/lib/nagaya-service/update/inbox
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now nagaya-service-update.path >/dev/null 2>&1 || true
fi
# 更新（入れ直し）のときは、案内を出さない（rpm は $1 が 2 以上、deb は configure に前の版が付く）
case "$1" in
  [2-9]*) exit 0 ;;
  configure) [ -n "$2" ] && exit 0 ;;
esac
cat <<'MSG'
nagaya-service を入れました。次の手順で使い始めます:
  1. 動かすユーザーで: nagaya-service login
  2. 常駐させる（どちらか）:
       sudo systemctl enable --now nagaya-service@<ユーザー名>   # OS の起動と同時に動かす
       systemctl --user enable --now nagaya-service               # そのユーザーのサービスとして動かす
動いている中継機の操作（セッションの作成など）は nagaya-cli で行います（nagaya-cli help）。
ブラウザの「アップデートして再起動」で、新しい版に更新できます（systemd で動かしているとき）。
詳しくは /usr/share/doc/nagaya-service/README.md
MSG
exit 0
