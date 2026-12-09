# nagaya-relay（中継機のコマンド版）

画面のない Linux（サーバー）で動かす nagaya の中継機。**実行ファイル 1 つ** で動く（Node も依存もすべて中に入っている）。
ブラウザから、この Linux の上のセッション（Claude Code など）を見て操作できるようになる。
中身はタスクトレイ版（Electron）と同じで、端末（PTY）・状態の判定・前回の表示の復元・自動再接続・通信の暗号化を行う。

## 要るもの

- Linux（x64）で、glibc 2.28 以上（RHEL 8・Ubuntu 20.04・Debian 10 以降）
- AWS の側（サイト・ユーザー）ができていること（リポジトリの infra/README.md）

Node や、ビルドの道具は要らない。

## 入れ方

### rpm・deb で入れる（おすすめ）

```bash
sudo dnf install ./nagaya-relay-<版>-1.x86_64.rpm       # RHEL・Fedora 系
sudo apt install ./nagaya-relay_<版>-1_amd64.deb        # Debian・Ubuntu 系
```

- `/usr/bin/nagaya-relay` と、systemd のユニット 2 つ（下の「常駐させる」）が入る。入れただけでは動かない（どのユーザーで動かすかを決めてから有効にする）
- パッケージには署名をしていない。新しい rpm（Fedora など）で署名がないと断られたら、`dnf install --nogpgcheck` か `rpm -i --nosignature` で入れる
- 消すときは `sudo dnf remove nagaya-relay`・`sudo apt remove nagaya-relay`（動いている `nagaya-relay@` のサービスは止める。ユーザーの設定・前回の表示は消さない）

### ファイルを置いて使う

`nagaya-relay-<版>-linux-x64` を好きな場所に置いて、実行できるようにする。

```bash
install -m 755 nagaya-relay-<版>-linux-x64 ~/.local/bin/nagaya-relay
```

## 使い方

```bash
nagaya-relay login            # サイトの URL・ユーザー名・パスワード・この PC の名前・通信の暗号化の合言葉を入れる
nagaya-relay run              # 動かす（Ctrl+C で終わる）
nagaya-relay install-service  # systemd（ユーザー）で常駐させるユニットを置く（次に打つコマンドも出る）
nagaya-relay status           # 設定を見る
nagaya-relay passphrase       # 合言葉を変える（ブラウザ側はすべて入れ直し）
nagaya-relay logout           # ログアウトする
```

- 設定は `~/.config/nagaya-relay/`（環境変数 `NAGAYA_RELAY_DIR` で変えられる）。セッションの一覧・判定ルール（`rules/`）・前回の表示（`screens/`）もここに置く
- 中に入れてある部品（node-pty の部品と同梱の判定ルール）は、初めて動かしたときに `~/.cache/nagaya-relay/` に書き出して使う
- 更新のトークンと合言葉は、`remote.json` に **そのまま** 置く（コマンド版には OS の鍵の仕組みがないため）。ファイルは本人だけが読める（600）。
  この Linux の管理者（root）には読めるので、共有のサーバーでは気をつける
- `login` は、`--site`・`--user`・`--pc-name` と、環境変数 `NAGAYA_PASSWORD`・`NAGAYA_PASSPHRASE` で、聞かずに進められる
- 更新は、新しい版のファイルに置き換えて起動し直す（ブラウザの「アップデートして再起動」は、コマンド版では使えない）
- 社内プロキシを通す環境では、プロキシの設定を使わないことに気をつける（直接 443 番に出られる必要がある）

## 常駐させる（systemd）

先に、動かすユーザーで `nagaya-relay login` を済ませておく（済んでいなければ、サービスは終了コード 2 で止まり、繰り返さない）。

### rpm・deb で入れたとき

```bash
sudo systemctl enable --now nagaya-relay@<ユーザー名>   # OS の起動と同時に、そのユーザーの権限で動かす（サーバー向け）
journalctl -u nagaya-relay@<ユーザー名> -f               # ログを見る
```

または、そのユーザーのサービスとして動かす:

```bash
systemctl --user enable --now nagaya-relay
sudo loginctl enable-linger $USER   # ログアウトしても動かし続ける（一度だけ）
```

### ファイルを置いて使うとき

```bash
nagaya-relay install-service
systemctl --user daemon-reload
systemctl --user enable --now nagaya-relay
sudo loginctl enable-linger $USER   # ログアウトしても動かし続ける（一度だけ）
journalctl --user -u nagaya-relay -f # ログを見る
```

ユニットは、置いた実行ファイルの場所を指す。ファイルを動かしたら、`install-service` をやり直す。
止めると（`systemctl --user stop nagaya-relay`）、動いているセッションのプロセスはすべて終わる（端末の表示は残る）。
