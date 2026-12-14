# nagaya リモートの AWS 側

`infra/deploy.sh` を1回実行すると、ブラウザから PC の nagaya を見る・操作するための AWS 側がそろう。
作るのは AWS が運用するサービスだけで、自前のサーバーやプログラムは置かない。常時動くものがないので、使わない月の料金はほぼ 0 円。

## 作るもの

[template.yaml](template.yaml)（CloudFormation のテンプレート）で、次のものを作る。

| 作るもの | 役割 |
|---|---|
| AppSync Events（API とチャンネルの名前空間 `nagaya`） | ブラウザと PC の nagaya のあいだで、メッセージを受け渡す。WebSocket の接続は AWS が持つ |
| Cognito のユーザープール | ブラウザと PC の nagaya のログイン。ユーザーは管理者だけが作れる |
| S3 のバケット | ブラウザ用の画面（HTML・JavaScript）と `config.json`（つなぎ先）を置く。公開はしない |
| CloudFront | S3 の画面を HTTPS で配信する。S3 には CloudFront からだけ読ませる（OAC） |
| CloudFront のレスポンスヘッダーポリシー | マネージドの SecurityHeadersPolicy と同じヘッダー（HSTS・X-Frame-Options など）に、クロスオリジン分離（COOP・COEP）を足して付ける。音声入力の認識の部品（マルチスレッドの WebAssembly）が使う |
| 宅配ボックス: S3 のバケット | koya とブラウザがやり取りするファイル（暗号文だけ）を `box/` に置く。1 日で消す。ブラウザから読み書きするので、サイトのドメインにだけ CORS を許す。大家の、ほかの PC との依頼のやり取り（暗号文だけ）も `oya/` に置く。7 日で消す（[docs/oya.md](../docs/oya.md)）。ブラウザをまたいで使う設定（`shared/`。音声入力の言葉の一覧）も置く。こちらは消さず、koya には読ませない |
| 宅配ボックス: Cognito の ID プールと IAM のロール 2 つ | ログインした人・koya に、荷物のバケットを読み書きする一時的な権限を渡す。人は `box/`・`oya/` の読み書き・一覧・削除と `shared/` の読み書き、koya は `box/` に置くことと取ることだけ |
| 宅配ボックス: koya 用のユーザープール | koya がログインするアカウント（`koya`）。人のユーザープールと分けてあり、AppSync Events にはつなげない |

宅配ボックスの設計は [docs/takuhai-box.md](../docs/takuhai-box.md)。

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

### 宅配ボックスを koya から使う

```bash
# koya 用の設定の 1 行（nb1. で始まる文字列）を出す。実行するたびにパスワードが変わり、前の 1 行は使えなくなる
infra/box-setup.sh --profile <プロファイル> [--region ap-northeast-1] [--stack nagaya-remote]
```

出てきた 1 行を、koya を動かすホストごとに koya の設定に入れる（koya がコンテナに環境変数 `NAGAYA_BOX` で渡す）。
この 1 行は荷物を置く・取るためのアカウントで、中身を読む鍵は入っていない。漏れたときは、もう一度実行して作り直す。

## プロファイルに要る権限

CloudFormation（スタックの作成・更新・参照）、AppSync（API・名前空間）、Cognito（ユーザープール・クライアント・ユーザーの作成とパスワードの設定、ID プール）、
S3（バケットの作成とポリシー・ライフサイクル・CORS、オブジェクトの読み書き）、CloudFront（ディストリビューション・OAC・レスポンスヘッダーポリシー・キャッシュの削除）、
IAM（宅配ボックスのロールの作成。`deploy.sh` は `--capabilities CAPABILITY_IAM` を付けて配置する）、STS（`get-caller-identity`）。

## 料金の目安

- AppSync Events: メッセージ（発行・配信・接続・購読・ping）100 万件あたり 1 ドル、接続時間 100 万分あたり 0.08 ドル
- 件数の大半は端末の出力。PC の nagaya は、ブラウザで開いているタブの出力だけを 50 ミリ秒ほどまとめて送る。見られていないタブは状態の変化だけ
- CloudFront・S3・Cognito は、個人で使う量ならごく少額の見込み（使い始める前に料金表で確かめる）
- 宅配ボックス: S3 の保存料（1 日で消えるので小さい）と、S3 からインターネットへ出す通信量の料金。大きいファイルを何度もやり取りするときは通信量を見ておく

## 消すとき

```bash
aws --profile <プロファイル> s3 rm s3://<SiteBucketName> --recursive   # バケットを空にしないとスタックを消せない
aws --profile <プロファイル> s3 rm s3://<BoxBucketName> --recursive    # 宅配ボックスのバケットも
aws --profile <プロファイル> cloudformation delete-stack --stack-name nagaya-remote
```
