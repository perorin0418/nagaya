# nagaya-service（画面のない中継機）

画面のない Linux（サーバー）で動かす nagaya の中継機。Linux 向けの中継機はこれだけ（タスクトレイ版 nagaya-tray は Windows・macOS 向け）。**実行ファイル 1 つ** で動く（Node も依存もすべて中に入っている）。
ブラウザから、この Linux の上のセッション（Claude Code など）を見て操作できるようになる。
中身はタスクトレイ版（nagaya-tray）と同じで、端末（PTY）・状態の判定・前回の表示の復元・自動再接続・通信の暗号化を行う。

## 要るもの

- Linux（x64 か arm64）で、glibc 2.28 以上（RHEL 8・Ubuntu 20.04・Debian 10 以降）
- AWS の側（サイト・ユーザー）ができていること（リポジトリの infra/README.md）

Node や、ビルドの道具は要らない。

## 入れ方

### rpm・deb で入れる（おすすめ）

```bash
sudo dnf install ./nagaya-service-<版>-1.x86_64.rpm       # RHEL・Fedora 系
sudo apt install ./nagaya-service_<版>-1_amd64.deb        # Debian・Ubuntu 系
```

arm64 の Linux では、`nagaya-service-<版>-1.aarch64.rpm`・`nagaya-service_<版>-1_arm64.deb` を使う。

- `/usr/bin/nagaya-service`・`/usr/bin/nagaya-cli`（動いている中継機を操作するコマンド。[cli.md](cli.md)）・`/usr/bin/nagaya-oya`（大家デーモン。中継機が起動と一緒に動かす。[oya.md](oya.md)）と、systemd のユニット 2 つ（下の「常駐させる」）が入る。入れただけでは動かない（どのユーザーで動かすかを決めてから有効にする）
- パッケージには署名をしていない。新しい rpm（Fedora など）で署名がないと断られたら、`dnf install --nogpgcheck` か `rpm -i --nosignature` で入れる
- 消すときは `sudo dnf remove nagaya-service`・`sudo apt remove nagaya-service`（動いている `nagaya-service@` のサービスは止める。ユーザーの設定・前回の表示は消さない）

### ファイルを置いて使う

`nagaya-service-<版>-linux-x64`（arm64 なら `nagaya-service-<版>-linux-arm64`）を、PATH の通った場所に置いて、実行できるようにする。
操作のコマンド（nagaya-cli）と大家デーモン（nagaya-oya）も、同じ場所に置く。nagaya-service は、自分と同じ場所の nagaya-oya を動かす（[oya.md](oya.md)）。

```bash
install -m 755 nagaya-service-<版>-linux-x64 ~/.local/bin/nagaya-service
install -m 755 nagaya-cli-<版>-linux-x64 ~/.local/bin/nagaya-cli
install -m 755 nagaya-oya-<版>-linux-x64 ~/.local/bin/nagaya-oya
```

rpm・deb で入れたときは、3 つとも `/usr/bin` に入る（PATH に入っている）。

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
- 更新は、rpm・deb で入れて systemd で動かしているなら、ブラウザの「アップデートして再起動」でできる（下の「更新する」）。ファイルを置いて使っているなら、新しい版のファイルに置き換えて起動し直す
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

## 更新する

rpm・deb で入れて、systemd（`nagaya-service@<ユーザー名>` か `systemctl --user`）で動かしているときは、ブラウザの PC のメニューの「アップデートして再起動」で新しい版に更新できる。

1. 中継機（ユーザーの権限）が、更新の依頼を `/var/lib/nagaya-service/update/inbox/` に置く
2. `nagaya-service-update.path` が気づき、`nagaya-service-update.service`（root）が、GitHub の最新のリリースの rpm・deb をダウンロードする。大きさと SHA-256 が合ったものだけを `rpm -U`・`dpkg -i` で入れる
3. 入ったら中継機が終わり、systemd が新しい版で起動し直す。動いているタブのプロセスは終わる（端末の表示は設定に従って残る）

- root の側は、依頼の中身を信用しない。入れるのは、GitHub の最新の正式なリリースで、今の版より新しいものだけ。依頼は同じ PC の誰でも置ける（置けても、最新の版に入れ直して起動し直すことしかできない）
- root で GitHub（api.github.com・github.com の 443 番）に直接出られる必要がある
- 更新のログ: `/var/lib/nagaya-service/update/update.log`（`journalctl -u nagaya-service-update` にも出す）。結果は `/var/lib/nagaya-service/update/result.json`。中継機の側の依頼と待ち合わせは、中継機のログ（`[update]`）に出す
- 手で `dnf install`・`apt install` で新しい版を入れたときは、動いている中継機は古い版のまま動き続ける。`systemctl restart` で起動し直す
- この仕組みのない版（2.3.1 まで）からは、一度だけ手で新しい版を入れる。2.3.1 までの rpm・deb は、入れ直すときに `nagaya-service@` のサービスを止めるので、入れたあとに `systemctl start` で動かし直す

## ログ

- `~/.config/nagaya-service/logs/nagaya-service.log`（設定の場所の `logs/`）。`run` は、同じものを標準出力にも出す（systemd で動かしているなら、`journalctl -u nagaya-service@<ユーザー名>` や `journalctl --user -u nagaya-service` で見られる）
- `login`・`passphrase`・`local`・`logout` で設定を変えたことも、同じファイルに書く
- 更新の root の側は `/var/lib/nagaya-service/update/update.log`
- 1 行 1 件（時刻・重さ・区分・本文。エラーはスタックも）。5 MB を超えたら `.1`〜`.3` に送る。パスワード・合言葉・トークン・端末の中身は書かない

## 操作する（bot から使う）

動いている nagaya-service は、同じ PC から `nagaya-cli` で操作できる（セッションの作成・削除、状態の待ち合わせ、入力、画面の読み出しなど）。
使い方は [cli.md](cli.md)。
