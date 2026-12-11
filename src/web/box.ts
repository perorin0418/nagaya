/**
 * 宅配ボックスの窓（ブラウザ。設計は docs/takuhai-box.md）。
 * - 受け取る: 引換券を貼る → ファイル名と大きさを見せる → 保存（ダウンロードしながら復号する）
 * - 送る: ファイルを選ぶ → 暗号化して上げる → 引換券を見せる（koya で nagaya-box pickup に渡す）
 * - 一覧: 置いてある荷物（受け取り番号・大きさ・日時）と削除
 */
import type { S3Client } from '@shared/box/aws'
import { BoxCryptoError, sealedSize } from '@shared/box/crypto'
import { BoxError, listBox, peek, receive, removeParcel, send, type Parcel, type Sink } from '@shared/box/transfer'
import { confirmDialog } from '../renderer/src/menu'
import { h } from './dom'

interface SaveFilePicker {
  showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
    createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>
  }>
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
  if (e instanceof DOMException && e.name === 'AbortError') return '保存をやめました'
  if (e instanceof BoxError || e instanceof BoxCryptoError) return e.message
  return `うまくいきませんでした: ${(e as Error).message}`
}

let opened = false

/** 宅配ボックスの窓を出す（出していれば何もしない） */
export function showBox(s3: S3Client): void {
  if (opened) return
  opened = true
  /** 送る・受け取るの途中か（閉じる前に確かめる） */
  let busy = false

  const overlay = h('div', { class: 'overlay' })
  const tabs = h('div', { class: 'box-tabs', role: 'tablist' })
  const panels = h('div', { class: 'box-panels' })
  const closeBtn = h('button', { type: 'button' }, '閉じる')
  const dialog = h(
    'div',
    { class: 'dialog box-dialog', role: 'dialog', 'aria-label': '宅配ボックス' },
    h('h2', {}, '宅配ボックス'),
    h('div', { class: 'confirm-detail' }, 'koya とファイルをやり取りします。荷物は暗号化して置き、1 日で消えます。'),
    tabs,
    panels,
    h('div', { class: 'buttons' }, closeBtn),
  )
  overlay.append(dialog)

  const close = async (): Promise<void> => {
    if (busy && !(await confirmDialog('やり取りの途中です。閉じますか？', '閉じると、送っている・受け取っているものは途中でやめます。', '閉じる'))) return
    overlay.remove()
    opened = false
  }
  closeBtn.addEventListener('click', () => void close())
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') void close()
  })

  const setBusy = (on: boolean): void => {
    busy = on
  }

  // ---- 受け取る ----
  const ticketInput = h('input', { class: 'mono', placeholder: '引換券（例: 7K3Q9M-…）', autocomplete: 'off', spellcheck: 'false', 'aria-label': '引換券' })
  const checkBtn = h('button', { type: 'submit', class: 'primary' }, '確かめる')
  const recvInfo = h('div', { class: 'box-info' })
  const recvError = h('div', { class: 'error', role: 'alert' })
  const recvForm = h('form', { class: 'box-row' }, ticketInput, checkBtn)
  const receivePanel = h('div', { class: 'box-panel' }, recvForm, recvInfo, recvError)

  recvForm.addEventListener('submit', (e) => {
    e.preventDefault()
    if (busy || !ticketInput.value.trim()) return
    recvError.textContent = ''
    recvInfo.replaceChildren('確かめています…')
    checkBtn.disabled = true
    peek(s3, ticketInput.value)
      .then((parcel) => showParcel(parcel))
      .catch((err: unknown) => {
        recvInfo.replaceChildren()
        recvError.textContent = message(err)
      })
      .finally(() => (checkBtn.disabled = false))
  })

  function showParcel(parcel: Parcel): void {
    const { meta } = parcel
    const saveBtn = h('button', { type: 'button', class: 'primary' }, '保存')
    const status = h('div', { class: 'box-status' })
    const detail = [human(meta.size), meta.from && `送り主: ${meta.from}`, when(meta.at)].filter(Boolean).join('・')
    recvInfo.replaceChildren(h('div', { class: 'box-file' }, h('strong', {}, meta.name), h('span', {}, detail)), h('div', { class: 'box-row' }, status, saveBtn))
    saveBtn.addEventListener('click', () => {
      if (busy) return
      recvError.textContent = ''
      saveBtn.disabled = true
      setBusy(true)
      const progress = (done: number, total: number): void => {
        status.textContent = `受け取っています… ${total ? Math.floor((done / total) * 100) : 100}%`
      }
      // ファイルの保存先を聞くのは、クリックのすぐ後でないといけない（await より前に呼ぶ）
      save(meta.name, (sink) => receive(s3, parcel, sink, progress))
        .then(() => (status.textContent = '保存しました'))
        .catch((err: unknown) => {
          status.textContent = ''
          recvError.textContent = message(err)
        })
        .finally(() => {
          saveBtn.disabled = false
          setBusy(false)
        })
    })
  }

  // ---- 送る ----
  const fileInput = h('input', { type: 'file', 'aria-label': '送るファイル' })
  const sendBtn = h('button', { type: 'button', class: 'primary' }, '送る')
  const sendStatus = h('div', { class: 'box-status' })
  const sendResult = h('div', { class: 'box-info' })
  const sendError = h('div', { class: 'error', role: 'alert' })
  const sendPanel = h('div', { class: 'box-panel' }, h('div', { class: 'box-row' }, fileInput, sendBtn), sendStatus, sendResult, sendError)

  sendBtn.addEventListener('click', () => {
    const file = fileInput.files?.[0]
    if (busy || !file) return
    sendError.textContent = ''
    sendResult.replaceChildren()
    sendBtn.disabled = true
    setBusy(true)
    const source = {
      size: file.size,
      read: async (offset: number, length: number) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
    }
    send(s3, source, { name: file.name, from: 'ブラウザ' }, (done, total) => {
      sendStatus.textContent = `送っています… ${total ? Math.floor((done / total) * 100) : 100}%`
    })
      .then((ticket) => {
        sendStatus.textContent = `送りました: ${file.name}（${human(file.size)}）`
        const code = h('input', { class: 'mono box-ticket', readonly: '', value: ticket, 'aria-label': '引換券' })
        const copy = h('button', { type: 'button' }, 'コピー')
        copy.addEventListener('click', () => {
          void navigator.clipboard?.writeText(`nagaya-box pickup ${ticket}`).then(() => (copy.textContent = 'コピーしました'))
        })
        sendResult.replaceChildren(
          h('div', { class: 'box-row' }, code, copy),
          h('div', { class: 'confirm-detail' }, `koya で「nagaya-box pickup ${ticket}」を実行すると受け取れます（コピーはこのコマンドごと）。Claude に頼むときは、この 1 行をそのまま渡してください。`),
        )
        code.addEventListener('focus', () => code.select())
      })
      .catch((err: unknown) => {
        sendStatus.textContent = ''
        sendError.textContent = message(err)
      })
      .finally(() => {
        sendBtn.disabled = false
        setBusy(false)
      })
  })

  // ---- 一覧 ----
  const listBody = h('div', { class: 'box-list' })
  const reloadBtn = h('button', { type: 'button' }, '読み直す')
  const listError = h('div', { class: 'error', role: 'alert' })
  const listPanel = h('div', { class: 'box-panel' }, h('div', { class: 'box-row box-list-head' }, h('span', { class: 'confirm-detail' }, 'ファイル名は暗号化してあるので、ここには出ません（引換券で受け取ると分かります）。'), reloadBtn), listBody, listError)

  async function reload(): Promise<void> {
    listError.textContent = ''
    listBody.replaceChildren('読んでいます…')
    try {
      const entries = await listBox(s3)
      if (entries.length === 0) {
        listBody.replaceChildren(h('div', { class: 'confirm-detail' }, '荷物はありません'))
        return
      }
      listBody.replaceChildren(
        ...entries.map((e) => {
          const del = h('button', { type: 'button', class: 'danger' }, '消す')
          del.addEventListener('click', () => {
            void confirmDialog(`受け取り番号 ${e.number} を消しますか？`, '消すと、引換券を持っていても受け取れなくなります。', '消す').then((ok) => {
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
          return h('div', { class: 'box-item' }, h('span', { class: 'mono' }, e.number), h('span', {}, size), h('span', {}, when(e.at)), del)
        }),
      )
    } catch (err) {
      listBody.replaceChildren()
      listError.textContent = message(err)
    }
  }
  reloadBtn.addEventListener('click', () => void reload())

  // ---- タブ ----
  const entries: [string, HTMLElement, (() => void)?][] = [
    ['受け取る', receivePanel, () => ticketInput.focus()],
    ['送る', sendPanel],
    ['一覧', listPanel, () => void reload()],
  ]
  const buttons = entries.map(([label, panel, onShow], i) => {
    const b = h('button', { type: 'button', role: 'tab', class: 'box-tab' }, label)
    b.addEventListener('click', () => select(i))
    panels.append(panel)
    return { b, panel, onShow }
  })
  tabs.append(...buttons.map((x) => x.b))
  function select(i: number): void {
    buttons.forEach((x, j) => {
      x.b.classList.toggle('active', i === j)
      x.b.setAttribute('aria-selected', String(i === j))
      x.panel.hidden = i !== j
    })
    buttons[i].onShow?.()
  }
  document.body.append(overlay)
  select(0)
}

/** 暗号文の大きさから、中身のだいたいの大きさ（塊ごとの検査の値を引く） */
function approxPlain(sealed: number): number {
  let plain = sealed
  while (plain > 0 && sealedSize(plain) > sealed) plain -= 16
  return Math.max(0, plain)
}

/**
 * 受け取ったものを保存する。File System Access API（Chrome・Edge）が使えれば、書きながら保存する（メモリをほとんど使わない）。
 * 使えなければ、メモリに全部を持ってからダウンロードさせる
 */
async function save(name: string, run: (sink: Sink) => Promise<void>): Promise<void> {
  const picker = (window as unknown as SaveFilePicker).showSaveFilePicker
  if (picker) {
    const handle = await picker({ suggestedName: name })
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
  const a = h('a', { href: url, download: name })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
