# nagaya リモートの AWS 側

`infra/deploy.sh` を1回実行すると、ブラウザから PC の nagaya を見る・操作するための AWS 側がそろう。
作るのは AWS が運用するサービスだけで、自前のサーバーやプログラムは置かない。常時動くものがないので、使わない月の料金はほぼ 0 円。

## 作るもの

[template.yaml](template.yaml)（CloudFormation のテンプレート）で、次の 4 つを作る。

| 作るもの | 役割 |
|---|---|
| AppSync Events（API とチャンネルの名前空間 `nagaya`） | ブラウザと PC の nagaya のあいだで、メッセージを受け渡す。WebSocket の接続は AWS が持つ |
| Cognito のユーザープール | ブラウザと PC の nagaya のログイン。ユーザーは管理者だけが作れる |
| S3 のバケット | ブラウザ用の画面（HTML・JavaScript）と `config.json`（つなぎ先）を置く。公開はしない |
| CloudFront | S3 の画面を HTTPS で配信する。S3 には CloudFront からだけ読ませる（OAC） |

## 手順

必要なもの: AWS CLI v2、Node.js（リポジトリで `npm ci` 済み）、AWS のプロファイル（下の権限を持つもの）

```bash
# 1. 配置する（初回は 5〜10 分。CloudFront の作成に時間がかかる）
infra/deploy.sh --profile <プロファイル> [--region ap-northeast-1] [--stack nagaya-remote]

# 2. ログインするユーザーを作る（仮のパスワードを聞かれる）
infra/add-user.sh --profile <プロファイル> <ユーザー名>
```

3. 出てきたサイトの URL をブラウザで開き、ユーザー名と仮のパスワードでログインして、新しいパスワードを決める
4. PC の nagaya（タスクトレイ）の「リモート接続の設定…」に、サイトの URL・ユーザー名・新しいパスワードを入れる

ブラウザ版の画面を直したときも、`infra/deploy.sh` をもう一度実行すればよい（スタックに変わりがなければ、画面を置き直すだけ）。

## プロファイルに要る権限

CloudFormation（スタックの作成・更新・参照）、AppSync（API・名前空間）、Cognito（ユーザープール・クライアント・ユーザーの作成）、
S3（バケットの作成とポリシー、オブジェクトの読み書き）、CloudFront（ディストリビューション・OAC・キャッシュの削除）、STS（`get-caller-identity`）。

## 料金の目安

- AppSync Events: メッセージ（発行・配信・接続・購読・ping）100 万件あたり 1 ドル、接続時間 100 万分あたり 0.08 ドル
- 件数の大半は端末の出力。PC の nagaya は、ブラウザで開いているタブの出力だけを 50 ミリ秒ほどまとめて送る。見られていないタブは状態の変化だけ
- CloudFront・S3・Cognito は、個人で使う量ならごく少額の見込み（使い始める前に料金表で確かめる）

## 消すとき

```bash
aws --profile <プロファイル> s3 rm s3://<SiteBucketName> --recursive   # バケットを空にしないとスタックを消せない
aws --profile <プロファイル> cloudformation delete-stack --stack-name nagaya-remote
```
