# nagaya-cli（動いている中継機を、同じ PC から操作する）

動いている nagaya の中継機（Linux の `nagaya-service run`、または Windows・macOS のタスクトレイ版 `nagaya-tray`）を、
同じ PC のプログラムからコマンドで操作できる。
セッションを作って中で Claude Code を動かし、状態を待って、指示を送り、画面を読む、といった自動操作（bot）に使う。
作ったセッションはブラウザにもそのまま出る。

```bash
# セッションを作る（グループは名前でよく、なければ作る。印を付けておくと、あとで自分の作ったものだけを扱える）
nagaya-cli session create job-42 --group bots --cwd ~/work/app --cmd 'claude' --label owner=oya --json

# 入力待ちになるまで待ち、指示を送って、終わる（または確認待ちになる）まで待つ
nagaya-cli wait job-42 --until idle --timeout 2m
nagaya-cli send job-42 'テストを直して' --wait idle,blocked --timeout 30m

# 画面を読む・確認待ちに答える
nagaya-cli screen job-42 --lines 40
nagaya-cli key job-42 1

# 片付ける（自分の印のものだけ）
nagaya-cli session rm --label owner=oya
```

## コマンド

| コマンド | すること |
|---|---|
| `session ls [--label k=v]... [--json]` | セッションとタブの一覧（状態・プロセスの状態・印・期限） |
| `session create <名前> [オプション]` | セッションを作る。タブの設定は `--host`・`--cmd`・`--cwd`・`--agent`・`--tab-name`・`--auto-reconnect`・`--reconnect-cmd` |
| | `--group <名前か id>`（なければ作る）・`--label k=v`（いくつでも）・`--if-not-exists`（同じ名前と印のものがあれば作らずに返す） |
| | `--rm`（すべてのタブのプロセスが終わったら消す）・`--ttl 30m`（時間が過ぎたら消す。`s`・`m`・`h`・`d`） |
| `session rm <セッション>...` / `session rm --label k=v...` | 消す（印で消すときは、印を 1 つ以上指定する） |
| `tab add <セッション> [--after タブ] [タブの設定]` / `tab rm <タブ>` | タブを足す・閉じる（最後の 1 枚は閉じない） |
| `group add <名前> [--if-not-exists]` / `group rename <グループ> <名前>` / `group rm <グループ>` | グループ（消しても中のセッションは残る） |
| `state <タブ>` | 状態（`working`・`blocked`・`idle`・`unknown`）。プロセスが終わっていれば `終了(終了コード)` |
| `wait <タブ> --until 状態[,状態] [--timeout 時間] [--changed]` | その状態になるまで待つ。`exited` はプロセスが終わったこと。`--changed` は、今から状態が変わった後のものだけを見る |
| `send <タブ> <テキスト\|-> [--no-enter] [--wait 状態] [--timeout 時間]` | 文字を送って Enter を押す（`-` なら標準入力から）。`--wait` は、送った後に状態が変わってから、その状態になるまで待つ |
| `key <タブ> <キー>... [--wait 状態]` | キーを押す（`enter`・`esc`・`tab`・`shift-tab`・`up`・`down`・`left`・`right`・`backspace`・`space`・`ctrl-<英字>`・1 文字） |
| `screen <タブ> [--lines 行数]` | 画面の文字（`--lines` は、文字のある最後の行からさかのぼった行数） |
| `watch [--json]` | 状態の変化・プロセスの終了・セッションの増減を流し続ける（Ctrl+C で終わる） |
| `restart <タブ>` / `explain <タブ>` | 起動し直す / 判定の詳細 |

- **セッション** は名前か id。**タブ** は「タブの id」「セッション」（最初のタブ）「セッション:番号（1 から）か名前」（例: `job-42:2`）
- 名前が重なっていると、名前では指定できない（id を使う）。bot で作るときは `--if-not-exists` か、重ならない名前にする
- **終了コード**: 0 成功・1 失敗（見つからないなど）・2 使い方の誤り・3 待っているあいだにプロセスが終わった・
  4 待っているあいだにセッションが消えた・5 nagaya が動いていない・124 時間切れ
- `send` は、文字を送ってから少し（0.2 秒）間を置いて Enter を送る（続けて送ると、Claude Code が貼り付けとみなして改行にすることがあるため）
- `send ... --wait idle` は、送った直後の「まだ入力待ち」で返らないよう、状態が一度変わってからのものを見る。
  ただし、送っても状態が変わらなかった（入力が無視された）ときは、時間切れまで待つ。`--timeout` を付けておくこと
- 状態の判定は画面から行うので、起動の直後などは `unknown` になる。確認待ち（`blocked`）の選択肢は `screen` で読んで `key` で答える。
  **許可の確認をすべて機械的に通すと、Claude Code の確認の意味がなくなる**。許すものは Claude Code の設定（許可の一覧など）で絞っておく
- `--rm` のセッションは、nagaya を止めたときにプロセスが終わっても消さない（次に起動したときに、中のプロセスがもう一度動く）
- 期限（`--ttl`）は 15 秒おきに確かめる。期限を過ぎていれば、起動したときにも消す

窓口には、コマンドにしていない操作もある（大家デーモンが使う。[oya.md](oya.md)）。

- `notify`（`title`・`body`・`session`）: ブラウザに通知を出す。nagaya-tray は OS の通知も出す
- `aws`: 宅配ボックスのバケットを読み書きする一時的な AWS の権限（人のロール）を返す。リモート接続につないでいて、サイトに宅配ボックスがあるときだけ

## つなぎ方と守り方

- 操作の窓口は、`nagaya-service run` とタスクトレイ版が開く（`nagaya-service login`・`status` などでは開かない）
  - Linux・macOS: 設定の場所の `control.sock`（Unix ドメインソケット。本人だけが使える 600）
  - Windows: 名前付きパイプ（`\\.\pipe\nagaya-control-<ユーザー名>-<設定の場所の指紋>`）
- 起動のたびに合い言葉（トークン）を作り直し、設定の場所の `control.token`（本人だけが読める）に置く。
  つなぐ側と窓口は、合い言葉そのものは流さずに、互いに合い言葉を知っていることを確かめ合う
  （Windows のパイプはほかのユーザーからも開けることがあり、偽の窓口を立てられることもあるため）。
  `control.token` を読める人は nagaya を操作できるので、設定の場所を人に読ませない
- つなぐ先の既定は、Linux なら nagaya-service（`NAGAYA_SERVICE_DIR`、なければ `~/.config/nagaya-service`）、
  Windows・macOS なら nagaya-tray（`%APPDATA%\nagaya-tray`・`~/Library/Application Support/nagaya-tray`）。`--dir 設定の場所` で変えられる
- 同じ設定の場所で nagaya を 2 つ動かすと、窓口は先に動いた方だけが開く

## 入れ方

- Linux: nagaya-service の rpm・deb に入っている（`/usr/bin/nagaya-cli`）。ファイルを置いて使うなら `nagaya-cli-<版>-linux-x64`（arm64 なら `nagaya-cli-<版>-linux-arm64`）
- Windows: nagaya-tray の zip に、`nagaya-tray.exe` と同じフォルダーの `nagaya-cli.exe` として入っている。単独で使うなら `nagaya-cli-<版>-win-x64.exe` を好きな場所に置く（`nagaya-cli.exe` などに名前を変えてよい）。既定で、タスクトレイ版の設定の場所（`%APPDATA%\nagaya-tray`）につなぐ
- どちらも中継機は動かさない（node-pty も判定ルールも入っていない）。コマンドは上と同じ

```powershell
nagaya-cli.exe session create job-1 --cmd "ssh -t linux-a koya run claude -- claude" --label owner=oya
nagaya-cli.exe wait job-1 --until idle --timeout 5m
```

- 署名していないので、初回は SmartScreen の警告が出ることがある
- ビルド: `npm run build:cli`（Linux で、Linux 用と Windows 用の両方を作る。Windows 用は Node の公式の node.exe に埋め込む）
