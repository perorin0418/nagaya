#!/usr/bin/env bash
# nagaya のリモートにログインするユーザーを作る（仮のパスワードを決め、最初のログインで変えてもらう）。
# 使い方: infra/add-user.sh --profile <AWS のプロファイル> [--region ap-northeast-1] [--stack nagaya-remote] <ユーザー名>
set -euo pipefail

PROFILE="${AWS_PROFILE:-}"
REGION="ap-northeast-1"
STACK="nagaya-remote"
USERNAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --stack) STACK="$2"; shift 2 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    -*) echo "知らない引数です: $1" >&2; exit 2 ;;
    *) USERNAME="$1"; shift ;;
  esac
done
if [ -z "$PROFILE" ] || [ -z "$USERNAME" ]; then
  echo "使い方: $0 --profile <プロファイル> <ユーザー名>" >&2
  exit 2
fi
aws=(aws --profile "$PROFILE" --region "$REGION")
POOL="$("${aws[@]}" cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)"

read -r -s -p "仮のパスワード（8 文字以上。英大文字・英小文字・数字を含める）: " TEMP
echo
"${aws[@]}" cognito-idp admin-create-user \
  --user-pool-id "$POOL" \
  --username "$USERNAME" \
  --temporary-password "$TEMP" \
  --message-action SUPPRESS \
  --query 'User.Username' --output text
echo "作りました。ブラウザでサイトを開き、このユーザー名と仮のパスワードでログインして、新しいパスワードを決めてください。"
