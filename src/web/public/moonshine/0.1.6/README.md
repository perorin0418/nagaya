# Moonshine Voice（WebAssembly）0.1.6

音声入力（`src/web/voice.ts`）が使う、ブラウザ内の音声認識の部品。MIT（`LICENSE`）。

## 出どころ

GitHub のリリース https://github.com/moonshine-ai/moonshine/releases/tag/v0.1.6 の `moonshine-voice-wasm.tar.gz`
（SHA-256 `47a8b94f0b10f9b0687491d86e4606a3cd2b332e566766774f8eb0f984d0ed42`）の `dist/` から、
音声認識（Worker 版）に要るものだけを写した。手を入れたのは、末尾の `//# sourceMappingURL=` の行を消したことだけ。

npm の `@moonshine-ai/moonshine-wasm@0.1.6` は使わない。同じ版番号でも `moonshine.wasm` が古いビルドで、
日本語のストリーミングモデル（目録に無い）と、分けて置かれた frontend（`frontend.model.ort`・`frontend.weights.ort`）を読めないため。

| ファイル | SHA-256 |
|---|---|
| moonshine.wasm | aeb17e8b7f614796998bfb8ecaffbabf66366cb9faab9ca4de5ef39b95155830 |
| moonshine.mjs | c6d8f8df6358e6cc10695774c497d74b8a9c8e6a7f9d7cae7a5e364db29b28a8 |

## 更新するとき

- 版ごとにディレクトリを分ける（`moonshine/<版>/`）。`infra/deploy.sh` は名前にハッシュの無いファイルも 1 年キャッシュさせるので、同じ名前で置き換えると古いものが残る
- `src/web/voice.ts` の `MOONSHINE_DIR` を新しい版に変える
- 使うのは `stt-worker-host.js` から辿れる JS と `moonshine.mjs`・`moonshine.wasm`
- モデル（数十〜百数十 MB）はここに置かない。初回にブラウザが `https://download.moonshine.ai` から取り、Cache Storage（`moonshine-models-v1`）に覚える
