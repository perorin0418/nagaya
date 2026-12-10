# nagaya-service（画面のない中継機）

画面のない Linux（サーバー）で動かす nagaya の中継機。Linux 向けの中継機はこれだけ（タスクトレイ版 nagaya-tray は Windows・macOS 向け）。**実行ファイル 1 つ** で動く（Node も依存もすべて中に入っている）。
ブラウザから、この Linux の上のセッション（Claude Code など）を見て操作できるようになる。
中身はタスクトレイ版（nagaya-tray）と同じで、端末（PTY）・状態の判定・前回の表示の復元・自動再接続・通信の暗号化を行う。

## 要るもの

- Linux（x64）で、glibc 2.28 以上（RHEL 8・Ubuntu 20.04・Debian 10 以降）
- AWS の側（サイト・ユーザー）ができていること（リポジトリの infra/README.md）

Node や、ビルドの道具は要らない。

## 入れ方

### rpm・deb で入れる（おすすめ）

```bash
sudo dnf install ./nagaya-service-<版>-1.x86_64.rpm       # RHEL・Fedora 系
sudo apt install ./nagaya-service_<版>-1_amd64.deb        # Debian・Ubuntu 系
```

- `/usr/bin/nagaya-service`・`/usr/bin/nagaya-cli`（動いている中継機を操作するコマンド。[cli.md](cli.md)）と、systemd のユニット 2 つ（下の「常駐させる」）が入る。入れただけでは動かない（どのユーザーで動かすかを決めてから有効にする）
- パッケージには署名をしていない。新しい rpm（Fedora など）で署名がないと断られたら、`dnf install --nogpgcheck` か `rpm -i --nosignature` で入れる
- 消すときは `sudo dnf remove nagaya-service`・`sudo apt remove nagaya-service`（動いている `nagaya-service@` のサービスは止める。ユーザーの設定・前回の表示は消さない）

### ファイルを置いて使う

`nagaya-service-<版>-linux-x64` を好きな場所に置いて、実行できるようにする。

```bash
install -m 755 nagaya-service-<版>-linux-x64 ~/.local/bin/nagaya-service
```

## 使い方

```bash
nagaya-service login            # サイトの URL・ユーザー名・パスワード・この PC の名前・通信の暗号化の合言葉を入れる
nagaya-service run              # 動かす（Ctrl+C で終わる）
nagaya-service install-service  # systemd（ユーザー）で常駐させるユニットを置く（次に打つコマンドも出る）
nagaya-service status           # 設定を見る
nagaya-service passphrase       # 合言葉を変える（ブラウザ側はすべて入れ直し）
nagaya-service local on         # ローカル接続（LAN から AWS を通さずにつなぐ口）を開く設定にする（--port 番号。既定は 47470）
nagaya-service local off        # ローカル接続を閉じる設定にする
nagaya-service logout           # ログアウトする
```

- 設定は `~/.config/nagaya-service/`（環境変数 `NAGAYA_SERVICE_DIR` で変えられる）。セッションの一覧・判定ルール（`rules/`）・前回の表示（`screens/`）もここに置く
- 中に入れてある部品（node-pty の部品と同梱の判定ルール）は、初めて動かしたときに `~/.cache/nagaya-service/` に書き出して使う
- 更新のトークンと合言葉は、`remote.json` に **そのまま** 置く（nagaya-service には OS の鍵の仕組みがないため）。ファイルは本人だけが読める（600）。
  この Linux の管理者（root）には読めるので、共有のサーバーでは気をつける
- `login` は、`--site`・`--user`・`--pc-name` と、環境変数 `NAGAYA_PASSWORD`・`NAGAYA_PASSPHRASE` で、聞かずに進められる
- 更新は、新しい版のファイルに置き換えて起動し直す（ブラウザの「アップデートして再起動」は、nagaya-service では使えない）
- 社内プロキシを通す環境では、プロキシの設定を使わないことに気をつける（直接 443 番に出られる必要がある）

### ローカル接続だけで使う（AWS なし）

AWS（サイトとユーザー）を用意しなくても、同じ LAN のブラウザから直接つないで使える。中身は README の「ローカル接続（LAN）」。

```bash
nagaya-service passphrase       # 通信の暗号化の合言葉を決める（ブラウザでも同じものを 1 回入れる）
nagaya-service local on         # ポートを変えるなら --port 番号
nagaya-service run              # 開いた URL と証明書の指紋がログに出る
```

- ファイアウォールでポート（既定は 47470/tcp）を開ける（例: `sudo firewall-cmd --add-port=47470/tcp --permanent && sudo firewall-cmd --reload`）
- ログインもしてあれば、AWS 経由とローカル接続の両方を同時に使える
- 動いている中継機の設定を変えたら、起動し直す

## 常駐させる（systemd）

先に、動かすユーザーで `nagaya-service login` を済ませておく（ローカル接続だけで使うなら、`passphrase` と `local on`）。
済んでいなければ、サービスは終了コード 2 で止まり、繰り返さない。

### rpm・deb で入れたとき

```bash
sudo systemctl enable --now nagaya-service@<ユーザー名>   # OS の起動と同時に、そのユーザーの権限で動かす（サーバー向け）
journalctl -u nagaya-service@<ユーザー名> -f               # ログを見る
```

または、そのユーザーのサービスとして動かす:

```bash
systemctl --user enable --now nagaya-service
sudo loginctl enable-linger $USER   # ログアウトしても動かし続ける（一度だけ）
```

### ファイルを置いて使うとき

```bash
nagaya-service install-service
systemctl --user daemon-reload
systemctl --user enable --now nagaya-service
sudo loginctl enable-linger $USER   # ログアウトしても動かし続ける（一度だけ）
journalctl --user -u nagaya-service -f # ログを見る
```

ユニットは、置いた実行ファイルの場所を指す。ファイルを動かしたら、`install-service` をやり直す。
止めると（`systemctl --user stop nagaya-service`）、動いているセッションのプロセスはすべて終わる（端末の表示は残る）。

## 操作する（bot から使う）

動いている nagaya-service は、同じ PC から `nagaya-cli` で操作できる（セッションの作成・削除、状態の待ち合わせ、入力、画面の読み出しなど）。
使い方は [cli.md](cli.md)。
