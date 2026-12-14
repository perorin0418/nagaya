/**
 * 宅配ボックスの窓（ブラウザ。設計は docs/takuhai-box.md）。
 * 別の窓（ポップアップ）に出す。nagaya の画面に重ねないので、開いたまま端末の文字を選んでコピーできる。
 * 窓の中身は、この（開いた側の）スクリプトが作って動かす。ログインと S3 の資格情報は開いた側にあり、窓には渡さない。
 *
 * 1 つの窓に、上から順に 3 つを並べる。
 * - 受け取る: 引換券を貼る → ファイル名と大きさが出る → 保存（ダウンロードしながら復号する）
 * - 送る: ファイルを選ぶ → 暗号化して上げる → 引換券が出る（koya で nagaya-box pickup に渡す）
 * - 置いてある荷物: 受け取り番号・大きさ・日時と、消すボタン
 */
import type { S3Client } from '@shared/box/aws'
import { BoxCryptoError, extractTicket, parseTicket, sealedSize } from '@shared/box/crypto'
import { BoxError, listBox, peek, receive, removeParcel, send, type Parcel, type Sink } from '@shared/box/transfer'
import { alertDialog, confirmDialog } from '../renderer/src/menu'
import { hIn } from './dom'

interface SaveFilePicker {
  showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
    createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>
  }>
}

const WINDOW_NAME = 'nagaya-box'
const WINDOW_WIDTH = 560
const WINDOW_HEIGHT = 760

/**
 * 窓の大きさと位置。nagaya の画面の中央あたりに出す（位置を書かないと、ブラウザが画面の左上などに置く）。
 * nagaya の画面より窓が大きいときは、上と左の端を nagaya の画面の端に合わせる。
 * ブラウザによっては位置を無視する（Firefox の設定しだい。スマホは別のタブになる）
 */
function windowFeatures(): string {
  const left = Math.round(window.screenX + Math.max(0, (window.outerWidth - WINDOW_WIDTH) / 2))
  const top = Math.round(window.screenY + Math.max(0, (window.outerHeight - WINDOW_HEIGHT) / 2))
  return `popup,width=${WINDOW_WIDTH},height=${WINDOW_HEIGHT},left=${left},top=${top}`
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(1)} ${units[i]}`
}

function when(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function message(e: unknown): string {
  // 保存先を選ぶ窓でやめたとき（別の窓の DOMException なので、instanceof では見ない）
  if ((e as { name?: unknown } | null)?.name === 'AbortError') return '保存をやめました'
  if (e instanceof BoxError || e instanceof BoxCryptoError) return e.message
  return `うまくいきませんでした: ${(e as Error).message}`
}

/** 暗号文の大きさから、中身のだいたいの大きさ（塊ごとの検査の値を引く） */
function approxPlain(sealed: number): number {
  let plain = sealed
  while (plain > 0 && sealedSize(plain) > sealed) plain -= 16
  return Math.max(0, plain)
}

let current: Window | null = null
/** 開いている窓の「受け取る」に引換券を入れる */
let fillTicket: ((ticket: string) => void) | null = null

/**
 * 宅配ボックスの窓を開く（開いていれば前に出す）。
 * ticket を渡すと「受け取る」に入れて、荷物を確かめる（端末の引換券をクリックしたとき）
 */
export function showBox(s3: S3Client, ticket?: string): void {
  if (current && !current.closed) {
    current.focus()
    if (ticket) fillTicket?.(ticket)
    return
  }
  const win = window.open('', WINDOW_NAME, windowFeatures())
  if (!win) {
    void alertDialog('宅配ボックスの窓を開けません', 'ブラウザがポップアップを止めました。このサイトのポップアップを許してから、もう一度開いてください。')
    return
  }
  current = win
  build(win, s3)
  if (ticket) fillTicket?.(ticket)
}

/** 開いた窓の中に画面を作る */
function build(win: Window, s3: S3Client): void {
  const doc = win.document
  doc.open()
  doc.write('<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>宅配ボックス - nagaya</title></head><body class="box-window"></body></html>')
  doc.close()
  const h = hIn(doc)

  // 見た目は nagaya の画面と同じ（スタイルを写す。テーマの切り替えにも付いていく）
  for (const n of document.head.querySelectorAll('link[rel="stylesheet"], style')) doc.head.append(doc.importNode(n, true))
  for (const n of document.head.querySelectorAll('link[rel="icon"]')) doc.head.append(doc.importNode(n, true))
  const syncTheme = (): void => {
    const t = document.documentElement.getAttribute('data-theme')
    if (t) doc.documentElement.setAttribute('data-theme', t)
    else doc.documentElement.removeAttribute('data-theme')
  }
  syncTheme()
  const themeWatch = new MutationObserver(syncTheme)
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  /** 窓が閉じられたか（送る・受け取るを途中でやめる） */
  let closed = false
  /** 送る・受け取るの途中か */
  let busy = 0
  const onMainHide = (): void => win.close()
  window.addEventListener('pagehide', onMainHide)
  win.addEventListener('beforeunload', (e) => {
    if (busy > 0) e.preventDefault()
  })
  win.addEventListener('pagehide', () => {
    closed = true
    themeWatch.disconnect()
    window.removeEventListener('pagehide', onMainHide)
    if (current === win) {
      current = null
      fillTicket = null
    }
  })
  const checkOpen = (): void => {
    if (closed) throw new BoxError('窓を閉じたので、やめました')
  }

  const progressBar = (): HTMLProgressElement => {
    const p = h('progress', { class: 'bw-progress', max: '100', value: '0' })
    p.hidden = true
    return p
  }
  const setProgress = (p: HTMLProgressElement, done: number, total: number): void => {
    p.hidden = false
    p.value = total ? Math.floor((done / total) * 100) : 100
  }

  // ---- 受け取る ----
  const ticketInput = h('input', {
    class: 'mono',
    placeholder: '例: 7K3Q9M-…（「引換券: …」の行ごと貼ってもよい）',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': '引換券',
  })
  const parcelBox = h('div', { class: 'bw-parcel', hidden: '' })
  const recvStatus = h('div', { class: 'bw-status' })
  const recvBar = progressBar()
  const recvError = h('div', { class: 'error', role: 'alert' })
  const saveBtn = h('button', { type: 'submit', class: 'primary', disabled: '' }, '保存…')
  const recvForm = h(
    'form',
    { class: 'bw-card' },
    h('h2', {}, '受け取る'),
    h('label', { class: 'bw-field' }, h('span', {}, '引換券'), ticketInput),
    parcelBox,
    recvBar,
    recvStatus,
    recvError,
    h('div', { class: 'buttons' }, saveBtn),
  )

  let parcel: Parcel | null = null
  let checked = ''
  /** 確かめ終えたら「保存…」にフォーカスを移すか（引換券のクリックで開いたとき。Enter で保存できる） */
  let focusSave = false
  /** 引換券が読める形になったら、荷物を確かめる（ファイル名と大きさを出す） */
  const check = (): void => {
    const text = extractTicket(ticketInput.value)
    const t = parseTicket(text)
    if (!t || text === checked || busy > 0) return
    checked = text
    parcel = null
    saveBtn.disabled = true
    parcelBox.hidden = true
    recvError.textContent = ''
    recvStatus.textContent = '確かめています…'
    peek(s3, text)
      .then((p) => {
        if (checked !== text) return
        parcel = p
        const { meta } = p
        parcelBox.replaceChildren(
          h('div', { class: 'bw-name' }, meta.name),
          h('div', { class: 'bw-meta' }, [human(meta.size), meta.from && `送り主: ${meta.from}`, when(meta.at)].filter(Boolean).join('・')),
        )
        parcelBox.hidden = false
        recvStatus.textContent = ''
        saveBtn.disabled = false
        if (focusSave) saveBtn.focus()
        focusSave = false
      })
      .catch((err: unknown) => {
        if (checked !== text) return
        checked = ''
        recvStatus.textContent = ''
        recvError.textContent = message(err)
      })
  }
  const onTicketInput = (): void => {
    if (!parseTicket(extractTicket(ticketInput.value))) {
      checked = ''
      parcel = null
      saveBtn.disabled = true
      parcelBox.hidden = true
      recvError.textContent = ''
      recvStatus.textContent = ''
      return
    }
    check()
  }
  ticketInput.addEventListener('input', () => {
    focusSave = false
    onTicketInput()
  })
  // 端末の引換券をクリックしたとき。受け取っている途中なら、入れ替えない
  fillTicket = (ticket) => {
    if (busy > 0) return
    ticketInput.value = ticket
    // 同じ引換券を確かめ終えていれば、そのまま保存できる
    if (parcel && extractTicket(ticket) === checked) {
      saveBtn.focus()
      return
    }
    focusSave = true
    onTicketInput()
  }
  recvForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const p = parcel
    if (!p) {
      check()
      return
    }
    if (busy > 0) return
    recvError.textContent = ''
    recvStatus.textContent = '受け取っています…'
    saveBtn.disabled = true
    busy++
    // ファイルの保存先を聞くのは、クリックのすぐ後でないといけない（await より前に呼ぶ）
    save(win, p.meta.name, (sink) =>
      receive(
        s3,
        p,
        {
          write: async (c) => {
            checkOpen()
            await sink.write(c)
          },
        },
        (done, total) => setProgress(recvBar, done, total),
      ),
    )
      .then(() => (recvStatus.textContent = `保存しました: ${p.meta.name}`))
      .catch((err: unknown) => {
        recvStatus.textContent = ''
        recvError.textContent = message(err)
      })
      .finally(() => {
        busy--
        recvBar.hidden = true
        saveBtn.disabled = false
      })
  })

  // ---- 送る ----
  const fileInput = h('input', { type: 'file', class: 'bw-file-input', 'aria-label': '送るファイル' })
  const dropText = h('span', { class: 'bw-drop-text' }, 'ファイルをここに落とすか、クリックして選ぶ')
  const drop = h('label', { class: 'bw-drop' }, fileInput, dropText)
  const sendBar = progressBar()
  const sendStatus = h('div', { class: 'bw-status' })
  const sendResult = h('div', { class: 'bw-result', hidden: '' })
  const sendError = h('div', { class: 'error', role: 'alert' })
  const sendBtn = h('button', { type: 'button', class: 'primary', disabled: '' }, '送る')
  const sendCard = h(
    'section',
    { class: 'bw-card' },
    h('h2', {}, '送る'),
    drop,
    sendBar,
    sendStatus,
    sendResult,
    sendError,
    h('div', { class: 'buttons' }, sendBtn),
  )

  let file: File | null = null
  /** 送るファイルを決める（送っている途中は変えない） */
  const choose = (f: File | null | undefined): void => {
    if (busy > 0) return
    sendError.textContent = ''
    sendStatus.textContent = ''
    setFile(f)
  }
  const setFile = (f: File | null | undefined): void => {
    file = f ?? null
    fileInput.value = ''
    sendBtn.disabled = !file
    drop.classList.toggle('chosen', !!file)
    dropText.textContent = file ? `${file.name}（${human(file.size)}）` : 'ファイルをここに落とすか、クリックして選ぶ'
  }
  fileInput.addEventListener('change', () => choose(fileInput.files?.[0]))
  drop.addEventListener('dragover', (e) => {
    e.preventDefault()
    drop.classList.add('over')
  })
  drop.addEventListener('dragleave', () => drop.classList.remove('over'))
  drop.addEventListener('drop', (e) => {
    e.preventDefault()
    drop.classList.remove('over')
    choose(e.dataTransfer?.files[0])
  })

  sendBtn.addEventListener('click', () => {
    const f = file
    if (busy > 0 || !f) return
    sendError.textContent = ''
    sendResult.hidden = true
    sendStatus.textContent = '送っています…'
    sendBtn.disabled = true
    busy++
    const source = {
      size: f.size,
      read: async (offset: number, length: number) => {
        checkOpen()
        return new Uint8Array(await f.slice(offset, offset + length).arrayBuffer())
      },
    }
    send(s3, source, { name: f.name, from: 'ブラウザ' }, (done, total) => setProgress(sendBar, done, total))
      .then((ticket) => {
        sendStatus.textContent = `送りました: ${f.name}（${human(f.size)}）`
        showTicket(ticket)
        setFile(null)
        void reload()
      })
      .catch((err: unknown) => {
        sendStatus.textContent = ''
        sendError.textContent = message(err)
        sendBtn.disabled = false
      })
      .finally(() => {
        busy--
        sendBar.hidden = true
      })
  })

  function showTicket(ticket: string): void {
    const command = `nagaya-box pickup ${ticket}`
    const code = h('input', { class: 'mono', readonly: '', value: command, 'aria-label': '受け取るコマンド' })
    code.addEventListener('focus', () => code.select())
    const copy = h('button', { type: 'button' }, 'コピー')
    copy.addEventListener('click', () => {
      void win.navigator.clipboard
        ?.writeText(command)
        .then(() => (copy.textContent = 'コピーしました'))
        .catch(() => code.select())
    })
    sendResult.replaceChildren(
      h('div', { class: 'bw-meta' }, 'koya でこのコマンドを実行すると受け取れます。Claude に頼むときは、この 1 行をそのまま渡してください。'),
      h('div', { class: 'bw-copy' }, code, copy),
    )
    sendResult.hidden = false
  }

  // ---- 置いてある荷物 ----
  const listBody = h('div', { class: 'bw-list' })
  const listError = h('div', { class: 'error', role: 'alert' })
  const reloadBtn = h('button', { type: 'button' }, '読み直す')
  const listCard = h(
    'section',
    { class: 'bw-card' },
    h('h2', {}, '置いてある荷物'),
    h('div', { class: 'bw-meta' }, '中身とファイル名・送り主は暗号化してあるので、ここには出ません（引換券で受け取ると分かります）。'),
    listBody,
    listError,
    h('div', { class: 'buttons' }, reloadBtn),
  )

  async function reload(): Promise<void> {
    listError.textContent = ''
    reloadBtn.disabled = true
    try {
      const entries = await listBox(s3)
      if (entries.length === 0) {
        listBody.replaceChildren(h('div', { class: 'bw-empty' }, '荷物はありません'))
        return
      }
      listBody.replaceChildren(
        ...entries.map((e) => {
          const del = h('button', { type: 'button', class: 'bw-del', title: '消す' }, '消す')
          del.addEventListener('click', () => {
            void confirmDialog(`受け取り番号 ${e.number} を消しますか？`, '消すと、引換券を持っていても受け取れなくなります。', '消す', doc).then((ok) => {
              if (!ok) return
              del.disabled = true
              removeParcel(s3, e.number)
                .then(() => reload())
                .catch((err: unknown) => {
                  del.disabled = false
                  listError.textContent = message(err)
                })
            })
          })
          // 暗号文の大きさから、だいたいの中身の大きさを出す
          const size = e.size === null ? '送っている途中' : `約 ${human(approxPlain(e.size))}`
          return h('div', { class: 'bw-item' }, h('span', { class: 'mono' }, e.number), h('span', {}, size), h('span', {}, when(e.at)), del)
        }),
      )
    } catch (err) {
      listBody.replaceChildren()
      listError.textContent = message(err)
    } finally {
      reloadBtn.disabled = false
    }
  }
  reloadBtn.addEventListener('click', () => void reload())

  doc.body.append(
    h(
      'main',
      { class: 'bw' },
      h('header', { class: 'bw-head' }, h('h1', {}, '宅配ボックス'), h('p', {}, 'koya とファイルをやり取りします。荷物は暗号化して置き、1 日で消えます。')),
      recvForm,
      sendCard,
      listCard,
    ),
  )
  listBody.replaceChildren(h('div', { class: 'bw-empty' }, '読んでいます…'))
  void reload()
  ticketInput.focus()
}

/**
 * 受け取ったものを保存する。File System Access API（Chrome・Edge）が使えれば、書きながら保存する（メモリをほとんど使わない）。
 * 使えなければ、メモリに全部を持ってからダウンロードさせる
 */
async function save(win: Window, name: string, run: (sink: Sink) => Promise<void>): Promise<void> {
  const picker = (win as unknown as SaveFilePicker).showSaveFilePicker
  if (picker) {
    const handle = await picker.call(win, { suggestedName: name })
    const w = await handle.createWritable()
    try {
      await run({ write: (c) => w.write(c) })
      await w.close()
    } catch (e) {
      await w.abort().catch(() => undefined)
      throw e
    }
    return
  }
  const parts: BlobPart[] = []
  await run({
    write: async (c) => {
      parts.push(c as BlobPart)
    },
  })
  const url = URL.createObjectURL(new Blob(parts))
  const a = win.document.createElement('a')
  a.href = url
  a.download = name
  win.document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
