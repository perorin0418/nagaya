/**
 * nagaya-tray から大家（docs/oya.md）を使う画面。Windows では、人がコマンドを打たずに済むようにする。
 *   - トレイのメニュー: 承認を待つ案を確かめる・受付セッションを作り直す（大家は nagaya の起動と一緒に動く。src/main/core.ts）
 *   - 案が届いたら、OS の通知を出し、クリックで確かめる窓を出す
 *   - 確かめる窓（OS のメッセージボックス）で、案を承認する・断る
 * 承認の窓は OS の窓なので、端末（Claude Code）からは操作できない（承認は人だけ、の決めごとを守る）。
 */
import { dialog, Notification, type MenuItemConstructorOptions } from 'electron'
import { oyaPaths } from '../oya/files'
import { approveProposal, listProposals, rejectProposal, type ProposalView } from '../oya/proposals'
import { readOyaConfig, writeDeskConfig, type DeskConfig } from '../oya/config'
import { deskSessionParams, hasOyaPassphrase, oyaEnabled, setOyaPassphrase } from '../oya/setup'
import { OyaStore } from '../oya/store'

/** 案が届いたかを見る間隔 */
const WATCH_MS = 15_000

export interface OyaTrayDeps {
  dataDir: string
  /** 操作の窓口と同じ機能を呼ぶ（受付セッションを作るのに使う） */
  call(method: string, params: unknown): Promise<unknown>
  /** メニューを作り直す */
  refresh(): void
  /** 今ある受付セッションに、設定を当てて起動し直す（なければ false） */
  updateDesk(): Promise<boolean>
  log(msg: string): void
}

export interface OyaStatus {
  enabled: boolean
  hasPassphrase: boolean
  pending: number
  /** 受付セッションのプロファイル・起動するもの・判定ルール */
  desk: DeskConfig
}

export class OyaTray {
  private timer: ReturnType<typeof setInterval> | null = null
  private known = new Set<string>()
  private reviewing = false
  /** 通知は参照を持っておかないと GC されてクリックが効かなくなる */
  private notifications = new Set<Notification>()

  constructor(private readonly d: OyaTrayDeps) {}

  private store(): OyaStore {
    return new OyaStore(oyaPaths(this.d.dataDir))
  }

  status(): OyaStatus {
    const enabled = oyaEnabled(this.d.dataDir)
    const desk = readOyaConfig(oyaPaths(this.d.dataDir)).config.desk
    if (!enabled) return { enabled, hasPassphrase: false, pending: 0, desk }
    const s = this.store()
    return { enabled, hasPassphrase: hasOyaPassphrase(s.paths), pending: s.proposalIds().length, desk }
  }

  start(): void {
    // 起動したときにある案は、知らせずにメニューの件数だけに出す
    this.known = new Set(this.status().enabled ? this.store().proposalIds() : [])
    this.timer = setInterval(() => this.check(), WATCH_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private check(): void {
    if (!oyaEnabled(this.d.dataDir)) return
    const ids = this.store().proposalIds()
    const fresh = ids.filter((id) => !this.known.has(id))
    this.known = new Set(ids)
    if (fresh.length === 0) return
    this.d.refresh()
    this.toast('大家の案が届きました', `承認を待つ案が ${ids.length} 件あります。クリックで確かめます。`, () => void this.review())
  }

  /** OS の通知を出す（click があれば、クリックで呼ぶ） */
  toast(title: string, body: string, click?: () => void): void {
    if (!Notification.isSupported()) return
    const n = new Notification({ title, body })
    this.notifications.add(n)
    n.on('click', () => {
      this.notifications.delete(n)
      click?.()
    })
    n.on('close', () => this.notifications.delete(n))
    n.show()
  }

  menu(): MenuItemConstructorOptions[] {
    const st = this.status()
    if (!st.enabled) return []
    return [
      {
        label: st.pending > 0 ? `大家の案を確かめる（${st.pending} 件）…` : '大家の案（承認を待つものはありません）',
        enabled: st.pending > 0,
        click: () => void this.review(),
      },
      { label: '大家の受付セッションを作り直す', click: () => void this.createDesk() },
    ]
  }

  /** 受付セッションを作る（消してしまったとき。あれば作らない） */
  private async createDesk(): Promise<void> {
    try {
      const r = (await this.d.call('createSession', deskSessionParams(oyaPaths(this.d.dataDir)))) as { created: boolean }
      void dialog.showMessageBox({ type: 'info', message: r.created ? '受付セッションを作りました' : '受付セッションはもう作ってあります' })
    } catch (e) {
      void dialog.showMessageBox({ type: 'error', message: '受付セッションを作れませんでした', detail: (e as Error).message })
    }
  }

  /** 承認を待つ案を、1 件ずつ確かめる */
  async review(): Promise<void> {
    if (this.reviewing) return
    this.reviewing = true
    try {
      const store = this.store()
      for (const p of listProposals(store)) {
        const r = await this.ask(p)
        if (r === 'later') break
        try {
          if (r === 'approve') {
            const what = approveProposal(store, p.id)
            this.d.log(`トレイで承認しました: ${p.id}`)
            this.toast('大家の案を承認しました', what)
          } else {
            rejectProposal(store, p.id, 'トレイで断りました')
            this.d.log(`トレイで断りました: ${p.id}`)
          }
        } catch (e) {
          await dialog.showMessageBox({ type: 'error', message: '案を処理できませんでした', detail: (e as Error).message })
        }
      }
    } finally {
      this.reviewing = false
      this.known = new Set(this.store().proposalIds())
      this.d.refresh()
    }
  }

  private async ask(p: ProposalView): Promise<'approve' | 'reject' | 'later'> {
    const what = p.kind === 'propose-job' ? '定期の作業' : 'ひな形'
    const action = p.remove ? 'を消す' : p.current !== null ? 'を書き換える' : 'を足す'
    const detail = [
      `理由: ${p.reason || '（書かれていません）'}`,
      `受け付けた日時: ${new Date(p.created).toLocaleString('ja-JP')}（${p.id}）`,
      ...(p.current !== null ? ['', '---- 今の中身 ----', p.current.trim()] : []),
      ...(p.next !== null ? ['', '---- 承認すると書く中身 ----', p.next.trim()] : []),
    ].join('\n')
    const { response } = await dialog.showMessageBox({
      type: 'question',
      title: '大家の案',
      message: `${what} ${p.name}${action}案`,
      detail,
      buttons: ['承認する', '断る', 'あとで'],
      defaultId: 2,
      cancelId: 2,
      noLink: true,
    })
    return response === 0 ? 'approve' : response === 1 ? 'reject' : 'later'
  }

  /** 受付セッションの設定を変え、今ある受付セッションにも当てる */
  async setDesk(d: DeskConfig): Promise<void> {
    const desk = writeDeskConfig(oyaPaths(this.d.dataDir), d)
    this.d.log(`大家の受付の設定を変えました（プロファイル ${desk.profile}、起動するもの ${desk.command}、判定ルール ${desk.agent}）`)
    await this.d.updateDesk()
  }

  setPassphrase(passphrase: string): void {
    setOyaPassphrase(oyaPaths(this.d.dataDir), passphrase)
    this.d.log('大家の合言葉を書きました')
  }
}
