#!/usr/bin/env bash
# nagaya のリモートを AWS に配置する（作り直しても同じ手順でよい）。
#   1. CloudFormation でスタック（infra/template.yaml）を作る・更新する
#   2. ブラウザ用の画面をビルドし、config.json（つなぎ先）を添えて S3 に置く
#   3. CloudFront のキャッシュを消す
#
# 使い方: infra/deploy.sh --profile <AWS のプロファイル> [--region ap-northeast-1] [--stack nagaya-remote]
# 必要なもの: AWS CLI v2・Node.js（npm ci 済み）
set -euo pipefail

PROFILE="${AWS_PROFILE:-}"
REGION="ap-northeast-1"
STACK="nagaya-remote"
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

cd "$(dirname "$0")/.."
aws=(aws --profile "$PROFILE" --region "$REGION")

echo "== アカウントを確かめます"
"${aws[@]}" sts get-caller-identity --query 'Arn' --output text

echo "== スタック $STACK を作る・更新します（初回は数分かかります。CloudFront は 5〜10 分）"
"${aws[@]}" cloudformation deploy \
  --template-file infra/template.yaml \
  --stack-name "$STACK" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset

out() {
  "${aws[@]}" cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
SITE_URL="$(out SiteUrl)"
BUCKET="$(out SiteBucketName)"
DIST="$(out DistributionId)"
POOL="$(out UserPoolId)"
CLIENT="$(out UserPoolClientId)"
HTTP_HOST="$(out EventHttpHost)"
RT_HOST="$(out EventRealtimeHost)"
IDENTITY_POOL="$(out IdentityPoolId)"
BOX_BUCKET="$(out BoxBucketName)"

echo "== ブラウザ用の画面をビルドします"
npm run build:web
cat > dist-web/config.json <<JSON
{
  "region": "$REGION",
  "userPoolId": "$POOL",
  "clientId": "$CLIENT",
  "httpHost": "$HTTP_HOST",
  "realtimeHost": "$RT_HOST",
  "box": { "identityPoolId": "$IDENTITY_POOL", "bucket": "$BOX_BUCKET" }
}
JSON

echo "== S3 に置きます"
# 名前にハッシュが付くファイルは長くキャッシュし、index.html と config.json は毎回確かめさせる
"${aws[@]}" s3 sync dist-web "s3://$BUCKET" --delete \
  --exclude index.html --exclude config.json \
  --cache-control 'public,max-age=31536000,immutable'
for f in index.html config.json; do
  "${aws[@]}" s3 cp "dist-web/$f" "s3://$BUCKET/$f" --cache-control 'no-cache'
done

echo "== CloudFront のキャッシュを消します"
"${aws[@]}" cloudfront create-invalidation --distribution-id "$DIST" --paths '/' '/index.html' '/config.json' \
  --query 'Invalidation.Id' --output text

cat <<MSG

配置しました。
  サイトの URL: $SITE_URL
次にすること:
  1. ユーザーを作る: infra/add-user.sh --profile $PROFILE --region $REGION --stack $STACK <ユーザー名>
  2. ブラウザでサイトを開いてログインし、新しいパスワードを決める
  3. PC の nagaya でタスクトレイの「リモート接続の設定…」に、サイトの URL・ユーザー名・パスワードを入れる
  4. 宅配ボックスを koya から使うなら: infra/box-setup.sh --profile $PROFILE --region $REGION --stack $STACK
     （koya 用の設定の 1 行が出る。最初の 1 回と、作り直すときだけ）
MSG
