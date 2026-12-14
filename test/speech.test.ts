import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import {
  checkSpeechSelection,
  cleanSpeechText,
  DEFAULT_SPEECH_SETTINGS,
  findSecret,
  joinBase64,
  MAX_SPEECH_SELECTION,
  MAX_SPEECH_TEXT,
  normalizeSpeechSettings,
  parseVoicevoxSpeakers,
  speakerLabel,
  speechInput,
  splitBase64,
} from '../src/shared/speech'
import { realConvert, realRun, resolveFfmpeg, SpeechService, type ConvertMp3, type RunCommand, type SpeechFetch } from '../src/main/speech'
import { HostApi, type HostApiDeps } from '../src/main/host/api'
import { isLocalUrl, launchPlan, VoicevoxStarter, VOICEVOX_IMAGE, type LaunchPlan, type PlanEnv } from '../src/main/voicevox'
import { SessionStore } from '../src/main/store'

describe('読み上げの設定', () => {
  it('足りない・おかしい項目は既定の値にする', () => {
    expect(normalizeSpeechSettings(null)).toEqual(DEFAULT_SPEECH_SETTINGS)
    expect(DEFAULT_SPEECH_SETTINGS).toMatchObject({ autoStart: true, startCommand: '' })
    expect(normalizeSpeechSettings({ command: '  ', speaker: -1, speed: 'x', voicevoxUrl: 'ftp://x' })).toEqual(DEFAULT_SPEECH_SETTINGS)
  })

  it('入れた値を使う（URL の末尾の / は外し、速さは範囲に収める）', () => {
    const s = normalizeSpeechSettings({ command: 'llm -m x', prompt: '短く', voicevoxUrl: 'http://pc:50021/', speaker: 8, speed: 9 })
    expect(s).toEqual({ command: 'llm -m x', prompt: '短く', voicevoxUrl: 'http://pc:50021', speaker: 8, speed: 2, autoStart: true, startCommand: '' })
    expect(normalizeSpeechSettings({ autoStart: false, startCommand: ' run.sh ' })).toMatchObject({ autoStart: false, startCommand: 'run.sh' })
  })
})

describe('読み上げる選択の確かめ', () => {
  it('空・長すぎる選択は断る', () => {
    expect(checkSpeechSelection('  \n')).toMatch(/選択されていません/)
    expect(checkSpeechSelection('あ'.repeat(MAX_SPEECH_SELECTION + 1))).toMatch(/長すぎます/)
    expect(checkSpeechSelection('ENOENT: no such file or directory')).toBeNull()
  })

  it('秘密らしい文字列を見つける', () => {
    expect(findSecret('key AKIAABCDEFGHIJKLMNOP')).toBe('AWS のアクセスキー')
    expect(findSecret('ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('GitHub のトークン')
    expect(findSecret('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe('秘密鍵')
    expect(findSecret('export API_KEY=abcd1234efgh')).toBe('パスワード・トークンの値')
    expect(findSecret('password: hunter2hunter2')).toBe('パスワード・トークンの値')
    expect(checkSpeechSelection('password=hunter2hunter2')).toMatch(/読み上げません/)
  })

  it('ふつうのエラーやコマンドは秘密とみなさない', () => {
    expect(findSecret('git push --force-with-lease')).toBeNull()
    expect(findSecret('error TS2345: Argument of type')).toBeNull()
    expect(findSecret('Invalid token: expired')).toBeNull()
  })
})

describe('解説文の整え方', () => {
  it('Markdown の印と改行を外す', () => {
    expect(cleanSpeechText('**グレップ** は\n文字列を探す\n`コマンド` です。\n')).toBe('グレップ は 文字列を探す コマンド です。')
    expect(cleanSpeechText('- ひとつ目\n- ふたつ目')).toBe('ひとつ目 ふたつ目')
  })

  it('長すぎれば切る', () => {
    const t = cleanSpeechText('あ'.repeat(MAX_SPEECH_TEXT + 50))
    expect([...t].length).toBe(MAX_SPEECH_TEXT + 1)
    expect(t.endsWith('…')).toBe(true)
  })

  it('コマンドに渡す文は、指示文のあとに選択した文字を付ける', () => {
    expect(speechInput('説明して', '  ls -la \n')).toBe('説明して\n\n---\nls -la\n')
  })
})

describe('音声を分けて送る', () => {
  it('分けた base64 をつなぐと元に戻る', () => {
    const bytes = new Uint8Array(1000).map((_, i) => (i * 7) % 256)
    const parts = splitBase64(bytes, 300)
    expect(parts).toHaveLength(4)
    expect([...joinBase64(parts)]).toEqual([...bytes])
  })
})

function service(
  opts: {
    run?: RunCommand
    fetch?: SpeechFetch
    ffmpeg?: string | null
    convert?: ConvertMp3
    ensure?: VoicevoxStarter['ensure']
    ping?: VoicevoxStarter['ping']
    autoStart?: boolean
  } = {},
) {
  const calls: { url: string; body?: string }[] = []
  const wav = new Uint8Array(150 * 1024).fill(1)
  const fetch: SpeechFetch =
    opts.fetch ??
    (async (url, init) => {
      calls.push({ url, body: init.body })
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ speedScale: 1, accent_phrases: [] }),
        arrayBuffer: async () => wav.buffer,
      }
    })
  const run: RunCommand = opts.run ?? vi.fn(async () => ({ code: 0, stdout: 'グレップは文字列を探すコマンドです。\n', stderr: '', timedOut: false }))
  const log = vi.fn()
  const svc = new SpeechService({
    settings: () => ({ ...DEFAULT_SPEECH_SETTINGS, speaker: 8, speed: 1.5, autoStart: opts.autoStart ?? true }),
    run,
    fetch,
    ffmpeg: () => opts.ffmpeg ?? null,
    convert: opts.convert,
    starter: { ensure: opts.ensure ?? (async () => undefined), ping: opts.ping ?? (async () => true) },
    log,
  })
  const settle = () => Promise.all([...svc.pending])
  return { svc, run, calls, wav, settle, log }
}

describe('SpeechService（中継機で解説文と音声を作る）', () => {
  it('コマンドで解説文を作り、VOICEVOX で音声にして、分けて渡す', async () => {
    const t = service()
    const { id } = t.svc.start('grep -r foo')
    expect(t.svc.status(id)).toEqual({ state: 'explaining' })
    await t.settle()
    expect(t.run).toHaveBeenCalledWith('claude -p', expect.stringContaining('---\ngrep -r foo\n'), expect.any(Number))
    expect(t.calls[0].url).toBe(`http://127.0.0.1:50021/audio_query?text=${encodeURIComponent('グレップは文字列を探すコマンドです。')}&speaker=8`)
    expect(t.calls[1].url).toBe('http://127.0.0.1:50021/synthesis?speaker=8')
    expect(JSON.parse(t.calls[1].body!).speedScale).toBe(1.5)
    const st = t.svc.status(id)
    expect(st).toEqual({ state: 'done', text: 'グレップは文字列を探すコマンドです。', parts: 3, format: 'wav' })
    const parts = [0, 1, 2].map((i) => t.svc.part(id, i))
    expect(joinBase64(parts).length).toBe(t.wav.length)
    expect(() => t.svc.part(id, 3)).toThrow(/番号/)
  })

  it('選択がおかしければ、すぐにエラーにする（コマンドは動かさない）', () => {
    const t = service()
    expect(() => t.svc.start('token=abcdefgh12345')).toThrow(/読み上げません/)
    expect(t.run).not.toHaveBeenCalled()
  })

  it('コマンドが失敗したら、理由を進み具合に出す', async () => {
    const t = service({ run: async () => ({ code: 127, stdout: '', stderr: 'claude: command not found\n', timedOut: false }) })
    const { id } = t.svc.start('ls')
    await t.settle()
    expect(t.svc.status(id)).toEqual({ state: 'error', error: expect.stringMatching(/終了コード 127.*command not found/) })
  })

  it('コマンドが時間切れなら、そう出す', async () => {
    const t = service({ run: async () => ({ code: null, stdout: '', stderr: '', timedOut: true }) })
    const { id } = t.svc.start('ls')
    await t.settle()
    expect(t.svc.status(id)).toMatchObject({ state: 'error', error: expect.stringMatching(/止めました/) })
  })

  it('VOICEVOX を呼べなければ、解説文と一緒に理由を出す', async () => {
    const t = service({
      fetch: async () => {
        throw new Error('connect ECONNREFUSED')
      },
    })
    const { id } = t.svc.start('ls')
    await t.settle()
    expect(t.svc.status(id)).toEqual({
      state: 'error',
      error: expect.stringMatching(/VOICEVOX（http:\/\/127\.0\.0\.1:50021）を呼べませんでした: connect ECONNREFUSED/),
      text: 'グレップは文字列を探すコマンドです。',
    })
  })

  it('VOICEVOX がエラーを返したら、状態の番号を出す', async () => {
    const t = service({ fetch: async () => ({ ok: false, status: 422, text: async () => 'bad speaker', arrayBuffer: async () => new ArrayBuffer(0) }) })
    const { id } = t.svc.start('ls')
    await t.settle()
    expect(t.svc.status(id)).toMatchObject({ state: 'error', error: 'VOICEVOX が 422 を返しました: bad speaker' })
  })

  it.skipIf(process.platform === 'win32')('コマンドはシェルで動き、標準入力を受け取る', async () => {
    const r = await realRun('tr a-z A-Z', 'grep foo', 10_000)
    expect(r).toMatchObject({ code: 0, stdout: 'GREP FOO', timedOut: false })
    const slow = await realRun('sleep 5', '', 200)
    expect(slow.timedOut).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('本物のコマンドと HTTP で、VOICEVOX の API の呼び方どおりに動く', async () => {
    const seen: { method: string; url: string; type?: string; body: string }[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (d: Buffer) => (body += d.toString()))
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, type: req.headers['content-type'], body })
        if (req.url!.startsWith('/audio_query')) {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ speedScale: 1, accent_phrases: [] }))
        } else {
          res.setHeader('Content-Type', 'audio/wav')
          res.end(Buffer.from('RIFF0000WAVE'))
        }
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const port = (server.address() as AddressInfo).port
      const svc = new SpeechService({
        settings: () => ({ ...DEFAULT_SPEECH_SETTINGS, command: "sed -n '$p'", voicevoxUrl: `http://127.0.0.1:${port}`, speaker: 1, speed: 1 }),
        ffmpeg: () => null,
      })
      const { id } = svc.start('ls -la')
      await Promise.all([...svc.pending])
      // 標準入力の最後の行（選択した文字）が、そのまま解説文になる
      expect(svc.status(id)).toEqual({ state: 'done', text: 'ls -la', parts: 1, format: 'wav' })
      expect(new TextDecoder().decode(joinBase64([svc.part(id, 0)]))).toBe('RIFF0000WAVE')
      // 先に GET /version で動いているかを確かめる（動いているので起動はしない）
      expect(seen[0]).toMatchObject({ method: 'GET', url: '/version' })
      expect(seen[1]).toMatchObject({ method: 'POST', url: '/audio_query?text=ls+-la&speaker=1', body: '' })
      expect(seen[2]).toMatchObject({ method: 'POST', url: '/synthesis?speaker=1', type: 'application/json' })
      expect(JSON.parse(seen[2].body)).toEqual({ speedScale: 1, accent_phrases: [] })
    } finally {
      server.close()
    }
  })

  it('ffmpeg があれば MP3 にして渡す', async () => {
    const convert = vi.fn<ConvertMp3>(async () => new Uint8Array([0xff, 0xfb, 1, 2]))
    const t = service({ ffmpeg: '/opt/ffmpeg', convert })
    const { id } = t.svc.start('ls')
    await t.settle()
    expect(convert).toHaveBeenCalledWith('/opt/ffmpeg', expect.any(Uint8Array), expect.any(Number))
    expect(convert.mock.calls[0][1].length).toBe(t.wav.length)
    expect(t.svc.status(id)).toMatchObject({ state: 'done', parts: 1, format: 'mp3' })
    expect([...joinBase64([t.svc.part(id, 0)])]).toEqual([0xff, 0xfb, 1, 2])
  })

  it('MP3 にできなければ、WAV のまま渡す（読み上げは止めない）', async () => {
    const t = service({
      ffmpeg: '/opt/ffmpeg',
      convert: async () => {
        throw new Error('終了コード 1: Unknown encoder')
      },
    })
    const { id } = t.svc.start('ls')
    await t.settle()
    expect(t.svc.status(id)).toMatchObject({ state: 'done', parts: 3, format: 'wav' })
    expect(t.log).toHaveBeenCalledWith(expect.stringMatching(/WAV のまま送ります.*Unknown encoder/))
  })

  it('同梱の ffmpeg が無ければ PATH の ffmpeg を探す', () => {
    expect(resolveFfmpeg(__filename)).toBe(__filename)
    const onPath = resolveFfmpeg('/nonexistent/ffmpeg')
    expect(onPath === null || onPath.endsWith('ffmpeg') || onPath.endsWith('ffmpeg.exe')).toBe(true)
  })

  // scripts/build-ffmpeg.mjs で作った ffmpeg があれば、本物で WAV を MP3 にしてみる
  const builtFfmpeg = join(__dirname, '..', 'build', 'native', `linux-${process.arch}`, 'ffmpeg')
  it.skipIf(process.platform !== 'linux' || !existsSync(builtFfmpeg))('同梱用に作った ffmpeg で、WAV を MP3 にできる', async () => {
    const n = 24000 * 2
    const wav = Buffer.alloc(44 + n * 2)
    wav.write('RIFF', 0)
    wav.writeUInt32LE(36 + n * 2, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(24000, 24)
    wav.writeUInt32LE(48000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(n * 2, 40)
    for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / 24000)), 44 + i * 2)
    const mp3 = await realConvert(builtFfmpeg, new Uint8Array(wav), 20_000)
    // 2 秒・48 kbps なら約 12 KB。MP3 のフレームの印（0xFFE…）で始まる
    expect(mp3.length).toBeGreaterThan(8 * 1024)
    expect(mp3.length).toBeLessThan(16 * 1024)
    expect(mp3[0]).toBe(0xff)
    expect(mp3[1] & 0xe0).toBe(0xe0)
    await expect(realConvert(builtFfmpeg, new Uint8Array([1, 2, 3]), 20_000)).rejects.toThrow(/終了コード/)
  })

  it('VOICEVOX を起動しているあいだは、進み具合にそう出し、起動できなければ解説文と一緒に理由を出す', async () => {
    let fail: (e: Error) => void = () => undefined
    const t = service({
      ensure: (_url, opts) => {
        opts.onStarting?.()
        return new Promise((_, rej) => (fail = rej))
      },
    })
    const { id } = t.svc.start('ls')
    await new Promise((r) => setTimeout(r, 0))
    expect(t.svc.status(id)).toMatchObject({ state: 'synthesizing', starting: true })
    fail(new Error('VOICEVOX が動いておらず、起動もできません: Docker・Podman・nerdctl が見つかりません'))
    await t.settle()
    expect(t.svc.status(id)).toEqual({ state: 'error', error: expect.stringMatching(/起動もできません/), text: 'グレップは文字列を探すコマンドです。' })
    expect(t.calls).toHaveLength(0)
  })

  it('知らない読み上げはエラー', () => {
    const t = service()
    expect(() => t.svc.status('nope')).toThrow(/見つかりません/)
  })
})

describe('HostApi の読み上げ', () => {
  it('設定を PC に保存し、読み直しても残る', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'nagaya-speech-')), 'sessions.json')
    const store = new SessionStore(file)
    const api = new HostApi({ store } as unknown as HostApiDeps)
    await expect(api.call('getSpeechSettings', [])).resolves.toEqual(DEFAULT_SPEECH_SETTINGS)
    await api.call('setSpeechSettings', [{ command: 'llm', speaker: 2 }])
    expect(new SessionStore(file).speech).toMatchObject({ command: 'llm', speaker: 2, voicevoxUrl: DEFAULT_SPEECH_SETTINGS.voicevoxUrl })
    await expect(api.call('setSpeechSettings', ['x'])).rejects.toThrow(/形が違います/)
  })

  it('読み上げを始め、進み具合と音声を受け取れる', async () => {
    const speech = { start: vi.fn(() => ({ id: 'j1' })), status: vi.fn(() => ({ state: 'explaining' })), part: vi.fn(() => 'AAAA') }
    const api = new HostApi({ speech } as unknown as HostApiDeps)
    await expect(api.call('speakStart', ['ls'])).resolves.toEqual({ id: 'j1' })
    await expect(api.call('speakStatus', ['j1'])).resolves.toEqual({ state: 'explaining' })
    await expect(api.call('speakPart', ['j1', 0])).resolves.toBe('AAAA')
    await expect(api.call('speakPart', ['j1', '0'])).rejects.toThrow(/数ではありません/)
    await expect(api.call('speakStart', [1])).rejects.toThrow(/文字列ではありません/)
  })
})

describe('VOICEVOX の自動起動', () => {
  const env = (o: Partial<PlanEnv> = {}): PlanEnv => ({ platform: 'linux', env: {}, exists: () => false, which: () => null, ...o })

  it('この PC の URL かを見分ける', () => {
    expect(isLocalUrl('http://127.0.0.1:50021')).toBe(true)
    expect(isLocalUrl('http://localhost:50021')).toBe(true)
    expect(isLocalUrl('http://[::1]:50021')).toBe(true)
    expect(isLocalUrl('http://192.168.1.5:50021')).toBe(false)
    expect(isLocalUrl('nope')).toBe(false)
  })

  it('起動のしかた: コマンドがあればそれ、Windows はアプリのエンジン、なければコンテナ', () => {
    expect(launchPlan('http://127.0.0.1:50021', ' my-start.sh ', env())).toEqual({ kind: 'shell', command: 'my-start.sh', label: 'my-start.sh' })
    const win = launchPlan('http://127.0.0.1:50099', '', env({ platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/u/AppData/Local' }, exists: () => true }))
    expect(win).toMatchObject({ kind: 'exec', args: ['--host', '127.0.0.1', '--port', '50099'] })
    expect((win as LaunchPlan & { file: string }).file).toMatch(/Programs[\\/]VOICEVOX[\\/]vv-engine[\\/]run\.exe$/)
    const podman = launchPlan('http://localhost:50021', '', env({ which: (n) => (n === 'podman' ? '/usr/bin/podman' : null) }))
    expect(podman).toMatchObject({
      kind: 'exec',
      file: '/usr/bin/podman',
      args: ['run', '-d', '--rm', '--name', 'nagaya-voicevox', '-p', '127.0.0.1:50021:50021', VOICEVOX_IMAGE],
    })
    expect(launchPlan('http://127.0.0.1:50021', '', env())).toMatch(/見つかりません/)
    expect(launchPlan('http://127.0.0.1:50021', '', env({ platform: 'win32', env: { LOCALAPPDATA: 'C:/x' } }))).toMatch(/VOICEVOX のアプリも/)
  })

  function starter(alive: (n: number) => boolean, plan: LaunchPlan | string = { kind: 'shell', command: 'start', label: 'start' }) {
    let clock = 0
    let pings = 0
    const launch = vi.fn()
    const s = new VoicevoxStarter({
      fetch: async () => ({ ok: alive(pings++) }),
      launch,
      plan: () => plan,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
      waitMs: 10_000,
    })
    return { s, launch, pings: () => pings }
  }

  it('動いていれば何もしない', async () => {
    const t = starter(() => true)
    await t.s.ensure('http://127.0.0.1:50021', { autoStart: true, command: '' })
    expect(t.launch).not.toHaveBeenCalled()
  })

  it('動いていなければ起動して、応答するまで待つ（同時に頼まれても 1 回だけ起動する）', async () => {
    const t = starter((n) => n >= 4)
    const onStarting = vi.fn()
    await Promise.all([
      t.s.ensure('http://127.0.0.1:50021', { autoStart: true, command: '', onStarting }),
      t.s.ensure('http://127.0.0.1:50021', { autoStart: true, command: '', onStarting }),
    ])
    expect(t.launch).toHaveBeenCalledTimes(1)
    expect(onStarting).toHaveBeenCalledTimes(2)
  })

  it('応答しないまま待ちきれなければエラー。すぐに頼み直しても、起動し直さない', async () => {
    const t = starter(() => false)
    await expect(t.s.ensure('http://127.0.0.1:50021', { autoStart: true, command: '' })).rejects.toThrow(/応答しません/)
    await expect(t.s.ensure('http://127.0.0.1:50021', { autoStart: true, command: '' })).rejects.toThrow(/応答しません/)
    expect(t.launch).toHaveBeenCalledTimes(1)
  })

  it('起動しない設定・ほかの PC の URL なら起動しない', async () => {
    const t = starter(() => false)
    await t.s.ensure('http://127.0.0.1:50021', { autoStart: false, command: '' })
    await t.s.ensure('http://192.168.1.5:50021', { autoStart: true, command: '' })
    expect(t.launch).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('本物の起動: 起動するコマンドを切り離して動かし、応答を待つ', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-vv-'))
    writeFileSync(join(dir, 'version'), '"0.0.0"')
    const port = 40000 + Math.floor(Math.random() * 20000)
    const url = `http://127.0.0.1:${port}`
    const s = new VoicevoxStarter()
    try {
      expect(await s.ping(url)).toBe(false)
      await s.ensure(url, { autoStart: true, command: `exec python3 -m http.server ${port} --bind 127.0.0.1 --directory ${dir}` })
      expect(await s.ping(url)).toBe(true)
    } finally {
      execFileSync('pkill', ['-f', dir])
    }
  }, 30_000)

  it('起動のしかたが決められなければ、理由をエラーにする', async () => {
    const t = starter(() => false, 'Docker・Podman・nerdctl が見つかりません')
    await expect(t.s.ensure('http://127.0.0.1:50021', { autoStart: true, command: '' })).rejects.toThrow(/起動もできません: Docker/)
  })
})

describe('VOICEVOX の話者の一覧', () => {
  const raw = [
    {
      name: 'ずんだもん',
      speaker_uuid: 'x',
      styles: [
        { name: 'ノーマル', id: 3, type: 'talk' },
        { name: 'あまあま', id: 1, type: 'talk' },
        { name: 'ハミング', id: 3002, type: 'frame_decode' },
      ],
    },
    { name: '春日部つむぎ', styles: [{ name: 'ノーマル', id: 8 }] },
    // VOICEVOX 0.25 以降の形（読み上げ用が streaming_talk）
    { name: '四国めたん', speaker_uuid: 'y', styles: [{ name: 'ノーマル', id: 2, type: 'streaming_talk' }], version: '0.16.1' },
    { name: '歌うだけの人', styles: [{ name: 'ソング', id: 6000, type: 'sing' }] },
    { name: 42, styles: [] },
  ]

  it('読み上げに使えるスタイルだけを、キャラクターごとにまとめる', () => {
    const list = parseVoicevoxSpeakers(raw)
    expect(list).toEqual([
      { name: 'ずんだもん', styles: [{ id: 3, name: 'ノーマル' }, { id: 1, name: 'あまあま' }] },
      { name: '春日部つむぎ', styles: [{ id: 8, name: 'ノーマル' }] },
      { name: '四国めたん', styles: [{ id: 2, name: 'ノーマル' }] },
    ])
    expect(speakerLabel(list, 1)).toBe('ずんだもん（あまあま）')
    expect(speakerLabel(list, 99)).toBeNull()
    expect(() => parseVoicevoxSpeakers({})).toThrow(/形が違います/)
  })

  const fetchSpeakers: SpeechFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (url.endsWith('/speakers') ? JSON.stringify(raw) : '{}'),
    arrayBuffer: async () => new ArrayBuffer(0),
  })

  it('動いていれば一覧を返す（URL を渡せば、その VOICEVOX に聞く）', async () => {
    const urls: string[] = []
    const t = service({ fetch: (u, i) => (urls.push(u), fetchSpeakers(u, i)) })
    await expect(t.svc.speakers()).resolves.toMatchObject({ speakers: [{ name: 'ずんだもん' }, { name: '春日部つむぎ' }, { name: '四国めたん' }] })
    await t.svc.speakers('http://pc2:50021/')
    expect(urls).toEqual(['http://127.0.0.1:50021/speakers', 'http://pc2:50021/speakers'])
  })

  it('動いていなければ起動を始めて starting を返す。起動しない設定ならエラー', async () => {
    const ensure = vi.fn(() => new Promise<void>(() => undefined))
    const t = service({ fetch: fetchSpeakers, ping: async () => false, ensure })
    await expect(t.svc.speakers()).resolves.toEqual({ starting: true })
    expect(ensure).toHaveBeenCalledWith('http://127.0.0.1:50021', { autoStart: true, command: '' })
    const off = service({ fetch: fetchSpeakers, ping: async () => false, autoStart: false })
    await expect(off.svc.speakers()).rejects.toThrow(/届きません/)
  })

  it('起動のしかたが決められないなど、すぐに失敗したらエラー', async () => {
    const t = service({
      fetch: fetchSpeakers,
      ping: async () => false,
      ensure: async () => {
        throw new Error('VOICEVOX が動いておらず、起動もできません')
      },
    })
    await expect(t.svc.speakers()).rejects.toThrow(/起動もできません/)
  })
})
