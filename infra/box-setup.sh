#!/usr/bin/env bash
# 宅配ボックスの koya 用の設定の 1 行を出す（docs/takuhai-box.md）。
#   koya 用のアカウント（koya 用のユーザープールの「koya」）がなければ作り、パスワードを新しい乱数に決め直して、
#   koya に渡す設定の 1 行（nb1. で始まる文字列）を表示する。
#   実行するたびにパスワードが変わる（前の 1 行は使えなくなる）。漏れたときの作り直しにも使う。
#
# 使い方: infra/box-setup.sh --profile <AWS のプロファイル> [--region ap-northeast-1] [--stack nagaya-remote]
# 必要なもの: AWS CLI v2・Node.js
set -euo pipefail

PROFILE="${AWS_PROFILE:-}"
REGION="ap-northeast-1"
STACK="nagaya-remote"
USERNAME="koya"
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --stack) STACK="$2"; shift 2 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "知らない引数です: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$PROFILE" ]; then
  echo "--profile でプロファイルを指定してください（AWS_PROFILE でもよい）" >&2
  exit 2
fi
aws=(aws --profile "$PROFILE" --region "$REGION")

out() {
  "${aws[@]}" cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
POOL="$(out KoyaUserPoolId)"
CLIENT="$(out KoyaUserPoolClientId)"
IDENTITY_POOL="$(out IdentityPoolId)"
BUCKET="$(out BoxBucketName)"
if [ -z "$POOL" ] || [ "$POOL" = "None" ]; then
  echo "スタック $STACK に宅配ボックスがありません。先に infra/deploy.sh を実行してください" >&2
  exit 1
fi

if ! "${aws[@]}" cognito-idp admin-get-user --user-pool-id "$POOL" --username "$USERNAME" >/dev/null 2>&1; then
  "${aws[@]}" cognito-idp admin-create-user --user-pool-id "$POOL" --username "$USERNAME" \
    --message-action SUPPRESS --query 'User.Username' --output text >/dev/null
fi
# 英数字 40 文字の乱数
PASSWORD="$(node -e "const c='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';const b=require('crypto').randomBytes(40);process.stdout.write([...b].map(x=>c[x%c.length]).join(''))")"
"${aws[@]}" cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$USERNAME" \
  --password "$PASSWORD" --permanent

LINE="$(REGION="$REGION" POOL="$POOL" CLIENT="$CLIENT" IDENTITY_POOL="$IDENTITY_POOL" BUCKET="$BUCKET" USERNAME="$USERNAME" PASSWORD="$PASSWORD" \
  node -e "const e=process.env;const j=JSON.stringify({region:e.REGION,userPoolId:e.POOL,clientId:e.CLIENT,identityPoolId:e.IDENTITY_POOL,bucket:e.BUCKET,username:e.USERNAME,password:e.PASSWORD});process.stdout.write('nb1.'+Buffer.from(j).toString('base64url'))")"

cat <<MSG
koya 用の設定の 1 行です（パスワードを決め直したので、前の 1 行は使えなくなりました）。
koya を動かすホストごとに、koya の設定に入れてください（koya がコンテナに環境変数 NAGAYA_BOX で渡します）。
この 1 行は、S3 に荷物を置く・取るためのアカウントです。中身を読む鍵は入っていませんが、ほかの人には見せないでください。

$LINE
MSG
