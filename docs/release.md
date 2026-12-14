# リリースの手順

自動アップデートの処理を変えたときは、**Windows・Linux で更新が最後まで通ったことを確かめてから**出す（3・4）。
2.3.0 と 2.4.0 では、本番と違う環境（素の Node・確かめていない）でしか試さずに出し、更新が壊れていた。

- 2.3.0: nagaya から起動した PowerShell のスクリプトが動かなかった
- 2.4.0: Electron の fs が `app.asar` をアーカイブとして扱い、zip から書き出せなかった（`Invalid package`）
- 2.4.1 の候補: 動いている nagaya が開いたままの `app.asar` の名前を変えられなかった（`EBUSY`。Windows で試して分かったので、出す前に直せた）

## 1. テスト

```bash
npm run typecheck
npm test                 # Node で動かす
npm run test:electron    # 更新・ログのテストを、Electron の中で動かす（Electron の fs のふるまいで確かめる）
```

`test:electron` は、Electron を Node として動かして（`ELECTRON_RUN_AS_NODE=1`）、vitest を実行する（`scripts/test-electron.mjs`）。

- Electron の実行ファイルがなければ、`node node_modules/electron/install.js` で入れる
- Linux で Electron の部品（GTK・NSS など）が入っていないときは、root なしで展開したものを使える。
  `dnf download --resolve` で rpm を落とし、`$XDG_CACHE_HOME/nagaya-build/electron-libs/root/` に展開しておくと、`LD_LIBRARY_PATH` に入れて動かす（場所は環境変数 `NAGAYA_ELECTRON_LIBS` で変えられる）

## 2. 添付するものを作る

```bash
npm run build:release
```

## 3・4 を行うとき

前の版から、次のどれかを変えたときに行う（どちらも行う）。変えていなければ、3・4 は飛ばして 5 に進む。

- 自動アップデートの処理: `src/main/update.ts`・`src/main/selfUpdate.ts`・`src/main/updateHelper.cjs`・`src/cli/serviceUpdate.ts`
- 入れ方・起動のしかた: `packaging/`（systemd のユニット・`nfpm.yaml`・`postinstall.sh`・`preremove.sh`）・`electron-builder.yml`・
  配布物の作り方（`scripts/build-*.mjs`・`vite.sea.config.mts`）
- Electron・Node の版（2.4.0 のように、fs のふるまいが変わりうる）

前の版から変えたかは、次で確かめる（何も出なければ変えていない。`package.json` は、Electron・Node の版の行だけを見る）。

```bash
git diff --stat v<前の版>..HEAD -- src/main/update.ts src/main/selfUpdate.ts src/main/updateHelper.cjs src/cli/serviceUpdate.ts \
  packaging electron-builder.yml 'scripts/build-*.mjs' vite.sea.config.mts
git diff v<前の版>..HEAD -- package.json | grep -E '"(electron|node)'
```

## 3. Windows で更新を試す（自動アップデートの処理を変えたとき）

今のコード（候補）から、版だけを上げた zip へ、「再起動して更新」で上がることを確かめる。

1. Linux で、試すための zip を 2 つ作る（候補と、その次の版）

   ```bash
   node scripts/build-update-test.mjs <候補の版>     # 例: 2.4.1 → dist-update-test/nagaya-tray-2.4.1-win-x64.zip（別の場所に写しておく）
   node scripts/build-update-test.mjs <次の版>       # 例: 2.4.2（版を省くと、package.json の版のパッチを 1 つ上げたもの）
   ```

2. 2 つの zip を Windows に持っていく（宅配ボックス `nagaya-box drop` など）
3. Windows で、動いている nagaya をトレイの「終了」で終わらせる（二重起動の確かめは設定の場所で行うので、同時には動かせない）
4. 候補の zip を、ふだんとは別のフォルダー（例 `C:\nagaya-test\`）に展開する
5. PowerShell で、次の版の zip を「最新の版」として扱うようにして、候補を起動する

   ```powershell
   $env:NAGAYA_UPDATE_ZIP = "C:\Users\<名前>\Downloads\nagaya-tray-<次の版>-win-x64.zip"
   & "C:\nagaya-test\nagaya-tray.exe"
   ```

6. トレイの「更新を確認…」→「再起動して更新…」を押す
7. 次のことを確かめる
   - nagaya が起動し直し、「nagaya <次の版> に更新しました」と通知が出る
   - トレイのメニューの先頭が `nagaya <次の版>` になっている
   - `C:\nagaya-test\` に `.nagaya-old` で終わるファイルが残っていない（起動し直したときに消す）
   - トレイの「ログのフォルダーを開く」で開く `nagaya-tray.log` に、`[update]` の各段階（展開・置き換え・起動し直し・更新して起動し直しました）が出ていて、`ERROR` がない
8. 終わったら、テストの nagaya を終わらせ、ふだんの nagaya を起動し直す

失敗したら、`nagaya-tray.log` の `[update]` の行から原因を調べて直し、1 からやり直す。**通るまでリリースしない。**

## 4. Linux（nagaya-service）で更新を試す（自動アップデートの処理を変えたとき）

systemd の動く Linux で、rpm（または deb）で入れた候補から、版だけを上げたパッケージへ、ブラウザの「アップデートして再起動」で上がることを確かめる。

1. 作業用の Linux で、試すためのパッケージを 2 つ作る（候補と、その次の版）

   ```bash
   node scripts/build-update-test.mjs --service <候補の版>   # dist-update-test/ に rpm と deb（別の場所に写しておく）
   node scripts/build-update-test.mjs --service <次の版>
   ```

2. 2 つのパッケージを、試す Linux に持っていく
3. 候補を入れて、動かす（すでに別の版が入っていれば、入れ直す）

   ```bash
   sudo dnf install ./nagaya-service-<候補の版>-1.x86_64.rpm      # deb なら sudo apt install ./nagaya-service_<候補の版>-1_amd64.deb
   sudo systemctl restart nagaya-service@<ユーザー名>             # 2.3.1 以前から入れ直したときは止まっているので start
   ```

4. 次の版のパッケージを、root が読める場所に置く（例 `/var/tmp/`）
5. 中継機と更新のユニットの両方に、次の版のパッケージを「最新の版」として扱うよう設定し、中継機を起動し直す

   ```bash
   sudo systemctl edit nagaya-service@<ユーザー名>       # 開いたエディターに次の 2 行を書く
   sudo systemctl edit nagaya-service-update.service     # 同じ 2 行を書く
   #   [Service]
   #   Environment=NAGAYA_UPDATE_PACKAGE=/var/tmp/nagaya-service-<次の版>-1.x86_64.rpm
   sudo systemctl restart nagaya-service@<ユーザー名>
   ```

   （`systemctl --user` で動かしているなら、中継機の側は `systemctl --user edit nagaya-service`・`systemctl --user restart nagaya-service`）

6. ブラウザで、その PC のメニューの「アップデートして再起動」を押す
7. 次のことを確かめる
   - ブラウザで、その PC が少しのあいだ切れたあと、つなぎ直す
   - `nagaya-service version` と `rpm -q nagaya-service`（deb なら `dpkg -s nagaya-service`）が次の版になっている
   - `/var/lib/nagaya-service/update/update.log` に `試すためのパッケージを使います`・`入れます`・`<次の版> を入れました` があり、`ERROR` がない
   - `~/.config/nagaya-service/logs/nagaya-service.log` に `[update]` の `更新を依頼しました`・`<次の版> を入れました。起動し直します` と、新しい版の `を起動しました` がある
8. 終わったら、設定を消す

   ```bash
   sudo systemctl revert nagaya-service@<ユーザー名> nagaya-service-update.service
   sudo systemctl restart nagaya-service@<ユーザー名>
   ```

失敗したら、上の 2 つのログと `journalctl -u nagaya-service-update` から原因を調べて直し、やり直す。**通るまでリリースしない。**

## 5. 版を上げて、リリースを出す

添付するものは、GitHub Actions（`.github/workflows/release.yml`）で作る。タグ `v<版>` を push すると、
Windows 版・Linux x64 版・Linux arm64 版（arm64 の機械で作る）を並列に作り、そのタグのリリースに添付する。

```bash
npm version <版> --no-git-tag-version
git commit -am "<版> にする" && git push
# 説明を付けたリリースを、先に下書きで作っておく（作っていなければ、Actions が説明の空の下書きを作る）
gh release create v<版> --draft --target main --title "nagaya <版>" --notes-file <リリースノート>
git tag v<版> && git push origin v<版>
# Actions の release が終わったら（gh run watch で待てる）、添付を確かめて公開する
gh release edit v<版> --draft=false
```

- 下書きのリリースは「最新の版」に数えないので、添付がそろう前に、更新の通知や「アップデートして再起動」に出ることはない
- 小さな ffmpeg（1 つ 20 分ほど）と node-pty の部品は、作り方（`scripts/build-ffmpeg.mjs`・`scripts/build-pty-linux.mjs`・`package-lock.json`）が変わらないかぎり、Actions のキャッシュから使う
- タグと `package.json` の版が違うと、最初のジョブで止まる
- Actions の画面の「Run workflow」で、作るだけ（リリースに添付しない）こともできる。作ったものは Actions の成果物（artifact）に残る

手元の Linux で作るなら、今までどおり `npm run build:release` で作り、`gh release create` に添付するファイルを並べる:

```bash
npm run build:release
gh release create v<版> --target main --title "nagaya <版>" --notes-file <リリースノート> dist/*.zip dist-service/*-linux-x64 dist-service/*-linux-arm64 dist-service/*.rpm dist-service/*.deb dist-cli/*-x64* dist-cli/*-arm64 dist-box/*-x64* dist-box/*-arm64 dist-oya/*-x64* dist-oya/*-arm64
```

## ログの場所

| 対象 | 場所 |
|---|---|
| nagaya-tray（Windows） | `%APPDATA%\nagaya-tray\logs\nagaya-tray.log`（トレイの「ログのフォルダーを開く」） |
| nagaya-tray（macOS） | `~/Library/Application Support/nagaya-tray/logs/nagaya-tray.log` |
| nagaya-service | `~/.config/nagaya-service/logs/nagaya-service.log`（`run` は systemd のジャーナルにも出す） |
| nagaya-service の更新（root） | `/var/lib/nagaya-service/update/update.log`（`journalctl -u nagaya-service-update` にも出す） |

5 MB を超えたら `.1`〜`.3` に送る。パスワード・合言葉・トークン・端末の中身（入力・出力）は書かない。
