/**
 * 選択範囲の読み上げの、ブラウザの側（README の「選択範囲の読み上げ」）。
 * 端末で選んだ文字を、そのタブの PC（中継機）に送って解説文と音声を作ってもらい、受け取った音声を鳴らす。
 *   speakStart（選択した文字）→ speakStatus を聞き続ける → speakPart で音声を 1 つずつ受け取る → 鳴らす
 * 進み具合と解説文は、画面の右下の小さな欄に出す（聞き逃したとき用）。
 * ≡ の「読み上げの設定…」の窓もここで出す（設定は PC ごとに PC が覚える）。
 */
import {
  DEFAULT_SPEECH_SETTINGS,
  joinBase64,
  MAX_SPEECH_SPEED,
  MIN_SPEECH_SPEED,
  normalizeSpeechSettings,
  speakerLabel,
  type SpeakersResult,
  type SpeechJobStatus,
  type SpeechSettings,
  type VoicevoxSpeaker,
} from '@shared/speech'
import { h } from './dom'
import type { MultiPc } from './multi'

/** 進み具合を聞く間隔 */
const POLL_MS = 700
/** 解説文と音声ができるまで待つ上限（PC のコマンドの上限 90 秒 + 音声を作る時間） */
const WAIT_LIMIT_MS = 150_000
/** 鳴らし終えてから欄を消すまで */
const HIDE_AFTER_MS = 8000
/** 設定の窓で、VOICEVOX の起動を待って話者の一覧を聞き直す間隔と回数（PC が起動を待つのは最大 90 秒） */
const SPEAKERS_RETRY_MS = 3000
const SPEAKERS_RETRIES = 40

type Speechable = Pick<MultiPc, 'rpc' | 'pcOf' | 'onlinePcs' | 'nameOf'>

export interface Speaker {
  /** tab のタブの PC で、text を解説して読み上げる（ユーザーの操作の中で呼ぶ。音を鳴らす許可を取るため） */
  speak(tab: string, text: string): void
  /** 欄に知らせだけ出す（選択が無いときなど） */
  notice(message: string): void
  /** 読み上げの設定の窓を出す */
  openSettings(): void
}

export function createSpeaker(multi: Speechable): Speaker {
  let ctx: AudioContext | null = null
  let source: AudioBufferSourceNode | null = null
  /** 今の読み上げの番号（新しく始めたら、前のものは捨てる） */
  let current = 0
  let hideTimer: number | undefined

  const status = h('div', { class: 'speak-status' })
  const text = h('div', { class: 'speak-text' })
  const close = h('button', { type: 'button', class: 'speak-close', title: '止めて閉じる' }, '×')
  const panel = h('div', { class: 'speak-panel', role: 'status', 'aria-live': 'polite', hidden: '' }, h('div', { class: 'speak-head' }, status, close), text)
  close.addEventListener('click', () => {
    current++
    stopSound()
    hide()
  })
  document.body.append(panel)

  function show(s: string, body = '', error = false): void {
    window.clearTimeout(hideTimer)
    panel.hidden = false
    panel.classList.toggle('error', error)
    status.textContent = s
    text.textContent = body
    text.hidden = body === ''
  }

  function hide(): void {
    window.clearTimeout(hideTimer)
    panel.hidden = true
  }

  function hideLater(ms = HIDE_AFTER_MS): void {
    window.clearTimeout(hideTimer)
    hideTimer = window.setTimeout(hide, ms)
  }

  function stopSound(): void {
    if (!source) return
    source.onended = null
    try {
      source.stop()
    } catch {
      // もう止まっている
    }
    source = null
  }

  /** 音を鳴らせるようにする（ユーザーの操作の中で呼ぶ。iPhone の Safari などは、操作の外で作った音を鳴らさない） */
  function unlockAudio(): AudioContext | null {
    try {
      ctx ??= new AudioContext()
      void ctx.resume()
      return ctx
    } catch {
      return null
    }
  }

  async function run(n: number, pcId: string, selection: string): Promise<void> {
    const alive = (): boolean => n === current
    show('解説を作っています…')
    const { id } = await multi.rpc<{ id: string }>(pcId, 'speakStart', selection)
    const started = Date.now()
    let st: SpeechJobStatus = { state: 'explaining' }
    while (alive()) {
      st = await multi.rpc<SpeechJobStatus>(pcId, 'speakStatus', id)
      if (!alive()) return
      if (st.state === 'done' || st.state === 'error') break
      if (st.state === 'explaining' && st.starting) show('解説を作りながら、VOICEVOX を起動しています…')
      if (st.state === 'synthesizing') show(st.starting ? 'VOICEVOX を起動しています…（初回は時間がかかります）' : '音声を作っています…', st.text)
      if (Date.now() - started > WAIT_LIMIT_MS) throw new Error('時間がかかりすぎるので、待つのをやめました')
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
    if (!alive()) return
    if (st.state === 'error') {
      show('読み上げられませんでした', st.text ? `${st.error}\n解説: ${st.text}` : st.error, true)
      return
    }
    if (st.state !== 'done') return
    show('音声を受け取っています…', st.text)
    const parts: string[] = []
    for (let i = 0; i < st.parts; i++) {
      parts.push(await multi.rpc<string>(pcId, 'speakPart', id, i))
      if (!alive()) return
    }
    const audio = ctx
    if (!audio) {
      show('音を鳴らせません（このブラウザでは音声を再生できません）', st.text, true)
      return
    }
    const bytes = joinBase64(parts)
    const buffer = await audio.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
    if (!alive()) return
    stopSound()
    const src = audio.createBufferSource()
    src.buffer = buffer
    src.connect(audio.destination)
    src.onended = () => {
      if (source === src) source = null
      if (alive()) {
        status.textContent = '読み上げました'
        hideLater()
      }
    }
    source = src
    show('読み上げています', st.text)
    src.start()
  }

  return {
    speak(tab, selection) {
      const pcId = multi.pcOf(tab)
      if (!pcId) return void show('読み上げられませんでした', 'このタブの PC が見つかりません', true)
      unlockAudio()
      stopSound()
      const n = ++current
      run(n, pcId, selection).catch((e: unknown) => {
        if (n === current) show('読み上げられませんでした', (e as Error).message ?? String(e), true)
      })
    },
    notice(message) {
      show(message)
      hideLater(3000)
    },
    openSettings() {
      void openSpeechSettings(multi)
    },
  }
}

/** 読み上げの設定の窓（PC が複数あれば、どの PC の設定かを選ぶ） */
async function openSpeechSettings(multi: Speechable): Promise<void> {
  const pcs = multi.onlinePcs()
  const overlay = h('div', { class: 'overlay' })
  const form = h('form', { class: 'dialog speak-settings' })
  overlay.append(form)
  let open = true
  const finish = (): void => {
    open = false
    overlay.remove()
  }
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) finish()
  })
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') finish()
  })
  document.body.append(overlay)

  if (pcs.length === 0) {
    const ok = h('button', { type: 'button', class: 'primary' }, 'OK')
    ok.addEventListener('click', finish)
    form.append(h('h2', {}, '読み上げの設定'), h('div', { class: 'confirm-detail' }, 'つながっている PC がありません。'), h('div', { class: 'buttons' }, ok))
    ok.focus()
    return
  }

  const pcSelect = h('select', {}, ...pcs.map((id) => h('option', { value: id }, multi.nameOf(id) || id)))
  const command = h('input', { class: 'mono', spellcheck: 'false', placeholder: DEFAULT_SPEECH_SETTINGS.command })
  const prompt = h('textarea', { rows: '5', spellcheck: 'false' })
  const url = h('input', { class: 'mono', spellcheck: 'false', placeholder: DEFAULT_SPEECH_SETTINGS.voicevoxUrl })
  const speaker = h('select', {})
  const speakerReload = h('button', { type: 'button', class: 'speak-reload' }, '読み直す')
  const speakerNote = h('div', { class: 'hint' })
  const speed = h('input', { type: 'number', min: String(MIN_SPEECH_SPEED), max: String(MAX_SPEECH_SPEED), step: '0.1' })
  const autoStart = h('input', { type: 'checkbox' })
  const startCommand = h('input', { class: 'mono', spellcheck: 'false', placeholder: '空なら自動' })
  const error = h('div', { class: 'error' })
  const reset = h('button', { type: 'button', class: 'reset' }, '既定に戻す')
  const cancel = h('button', { type: 'button' }, 'キャンセル')
  const save = h('button', { type: 'submit', class: 'primary' }, '保存')
  const field = (label: string, el: HTMLElement): HTMLElement => h('label', {}, h('span', {}, label), el)

  form.append(
    h('h2', {}, '読み上げの設定'),
    h(
      'div',
      { class: 'hint intro' },
      '端末で選んだ文字を、PC で解説文にして VOICEVOX で読み上げます（右クリック → 「選択範囲を解説して読み上げる」か Ctrl+Shift+E）。',
    ),
    ...(pcs.length > 1 ? [field('PC', pcSelect)] : []),
    field('解説を作るコマンド', command),
    h('div', { class: 'hint' }, 'PC でシェルを通して動かします。標準入力に「指示文 + 選択した文字」を渡し、標準出力を解説文にします。'),
    field('指示文', prompt),
    field('VOICEVOX の URL', url),
    h('div', { class: 'hint' }, 'PC から見た VOICEVOX ENGINE の場所です。'),
    field('話者', h('div', { class: 'speak-speaker' }, speaker, speakerReload)),
    speakerNote,
    field('話す速さ', speed),
    h('label', { class: 'check' }, h('span', {}, '自動起動'), h('span', { class: 'check-body' }, autoStart, 'VOICEVOX が動いていなければ起動する')),
    field('起動するコマンド', startCommand),
    h(
      'div',
      { class: 'hint' },
      'URL がこの PC（127.0.0.1・localhost）のときだけ起動します。空なら自動で、Windows は VOICEVOX のアプリのエンジン、見つからなければ Docker・Podman・nerdctl でコンテナを動かします。',
    ),
    error,
    h('div', { class: 'buttons' }, reset, cancel, save),
  )

  // ---- 話者の一覧（VOICEVOX から読む。読めないあいだは、今の ID だけを出す） ----
  let speakers: VoicevoxSpeaker[] = []
  /** 一覧の読み込みの番号（PC を変えた・読み直したら、前の読み込みの結果は捨てる） */
  let speakersRun = 0
  const renderSpeakers = (id: number): void => {
    const known = speakerLabel(speakers, id) !== null
    speaker.replaceChildren(
      ...(known ? [] : [h('option', { value: String(id) }, speakers.length ? `ID ${id}（VOICEVOX の一覧にありません）` : `ID ${id}`)]),
      ...speakers.map((sp) =>
        h('optgroup', { label: sp.name }, ...sp.styles.map((st) => h('option', { value: String(st.id) }, `${sp.name}（${st.name}）`))),
      ),
    )
    speaker.value = String(id)
  }
  const loadSpeakers = async (): Promise<void> => {
    const run = ++speakersRun
    const alive = (): boolean => open && run === speakersRun
    speakerReload.disabled = true
    speakerNote.textContent = 'VOICEVOX から話者の一覧を読んでいます…'
    try {
      for (let i = 0; alive(); i++) {
        const r = await multi.rpc<SpeakersResult>(pcSelect.value, 'speechSpeakers', url.value)
        if (!alive()) return
        if ('speakers' in r) {
          speakers = r.speakers
          renderSpeakers(Number(speaker.value))
          speakerNote.textContent = r.speakers.length ? '' : 'VOICEVOX から読み上げに使える話者が届きませんでした'
          return
        }
        if (i >= SPEAKERS_RETRIES) throw new Error('VOICEVOX の起動を待ちきれませんでした。少し待ってから「読み直す」を押してください')
        speakerNote.textContent = 'VOICEVOX を起動しています…（初回は時間がかかります）'
        await new Promise((res) => setTimeout(res, SPEAKERS_RETRY_MS))
      }
    } catch (e) {
      if (alive()) speakerNote.textContent = `話者の一覧を読めませんでした: ${(e as Error).message}`
    } finally {
      if (alive()) speakerReload.disabled = false
    }
  }
  speakerReload.addEventListener('click', () => void loadSpeakers())

  const fill = (s: SpeechSettings): void => {
    command.value = s.command
    prompt.value = s.prompt
    url.value = s.voicevoxUrl
    renderSpeakers(s.speaker)
    speed.value = String(s.speed)
    autoStart.checked = s.autoStart
    startCommand.value = s.startCommand
    startCommand.disabled = !s.autoStart
  }
  const load = async (): Promise<void> => {
    error.textContent = ''
    save.disabled = true
    try {
      fill(normalizeSpeechSettings(await multi.rpc(pcSelect.value, 'getSpeechSettings')))
      save.disabled = false
      void loadSpeakers()
    } catch (e) {
      fill(DEFAULT_SPEECH_SETTINGS)
      error.textContent = `設定を読めませんでした: ${(e as Error).message}（PC の nagaya が古いときは、更新すると使えます）`
    }
  }
  pcSelect.addEventListener('change', () => {
    speakers = []
    void load()
  })
  reset.addEventListener('click', () => fill(DEFAULT_SPEECH_SETTINGS))
  autoStart.addEventListener('change', () => (startCommand.disabled = !autoStart.checked))
  cancel.addEventListener('click', finish)
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    error.textContent = ''
    save.disabled = true
    const v = {
      command: command.value,
      prompt: prompt.value,
      voicevoxUrl: url.value,
      speaker: Number(speaker.value),
      speed: Number(speed.value),
      autoStart: autoStart.checked,
      startCommand: startCommand.value,
    }
    multi
      .rpc(pcSelect.value, 'setSpeechSettings', v)
      .then(finish)
      .catch((err: unknown) => {
        error.textContent = `保存できませんでした: ${(err as Error).message}`
        save.disabled = false
      })
  })
  await load()
  command.focus()
}
