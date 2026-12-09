#!/bin/sh
# 入れた後: systemd に新しいユニットを読ませ、次にすることを出す（自動では動かさない。どのユーザーで動かすかは入れた人が決める）
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
cat <<'MSG'
nagaya-relay を入れました。次の手順で使い始めます:
  1. 動かすユーザーで: nagaya-relay login
  2. 常駐させる（どちらか）:
       sudo systemctl enable --now nagaya-relay@<ユーザー名>   # OS の起動と同時に動かす
       systemctl --user enable --now nagaya-relay               # そのユーザーのサービスとして動かす
詳しくは /usr/share/doc/nagaya-relay/README.md
MSG
