/**
 * 音声入力のマイクの取り込み（AudioWorklet）。チャンネルを平均して 1 つにし、約 0.1 秒ずつまとめて port に送る。
 * サンプリング周波数は変えない（認識の部品が 16 kHz に直す）。
 * CSP（script-src 'self'）で blob: の URL を使えないので、ファイルとして置く
 */
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    // sampleRate は AudioWorkletGlobalScope の値
    this.size = Math.max(128, Math.round(sampleRate / 10))
    this.buf = new Float32Array(this.size)
    this.len = 0
  }

  process(inputs) {
    const chans = inputs[0]
    if (!chans || chans.length === 0) return true
    const n = chans[0].length
    for (let i = 0; i < n; i++) {
      // 片方のチャンネルだけが無音の機器（USB ヘッドセットなど）があるので、先頭だけを取らずに平均する
      let s = 0
      for (let c = 0; c < chans.length; c++) s += chans[c][i]
      this.buf[this.len++] = s / chans.length
      if (this.len === this.size) {
        this.port.postMessage(this.buf, [this.buf.buffer])
        this.buf = new Float32Array(this.size)
        this.len = 0
      }
    }
    return true
  }
}

registerProcessor('nagaya-voice-capture', VoiceCapture)
