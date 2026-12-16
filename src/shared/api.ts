import type {
  AgentState,
  FontSetting,
  Layout,
  NewSessionInput,
  NewTabInput,
  PaneNode,
  PcView,
  PtyExit,
  RemoteLoginInput,
  RemoteStatus,
  RulesPayload,
  SavedScreen,
  SessionConfig,
  SessionGroup,
  SessionMeta,
  Settings,
  SplitDir,
  TabConfig,
} from './types'

/** セッションの右クリックメニューで選ばれた操作（削除は確認済み） */
export type SessionMenuAction =
  | { type: 'edit' }
  | { type: 'duplicate' }
  | { type: 'new-tab' }
  | { type: 'restart' }
  | { type: 'delete' }
  | { type: 'move'; groupId: string | null }
  | { type: 'move-new-group' }
  | null

/** タブの右クリックメニューで選ばれた操作（閉じるは確認済み） */
export type TabMenuAction = { type: 'edit' } | { type: 'duplicate' } | { type: 'restart' } | { type: 'close' } | null

/** 端末の右クリックメニューで選ばれた操作 */
export type TerminalMenuAction =
  | { type: 'copy' }
  | { type: 'paste' }
  /** 選択範囲を解説して読み上げる（ブラウザ版） */
  | { type: 'speak' }
  | { type: 'split'; dir: SplitDir }
  | { type: 'unsplit' }
  | null

/** PC（中継機）の右クリックメニューで選ばれた操作 */
export type PcMenuAction = { type: 'new-session' } | { type: 'new-group' } | { type: 'update' } | { type: 'oya-desk' } | { type: 'oya-desk-settings' } | null

/** グループの右クリックメニューで選ばれた操作（削除は確認済み） */
export type GroupMenuAction = { type: 'new-session' } | { type: 'rename' } | { type: 'delete' } | null

export type MenuAction =
  | 'new-session'
  | 'new-group'
  | 'toggle-explain'
  | 'save-screen'
  | 'next-session'
  | 'prev-session'
  | 'new-tab'
  | 'next-tab'
  | 'prev-tab'
  | 'font-settings'
  | 'toggle-dashboard'
  | 'toggle-board'
  | 'remote-settings'

export interface AppInfo {
  platform: string
  defaultShell: string
  version: string
}

/** preload が renderer に公開する API（window.nagaya） */
export interface OyaThread {
  id: string
  title: string
  created: number
  updated: number
  last: string
  busy: boolean
}

export interface OyaMessage {
  id: string
  from: 'user' | 'oya'
  text: string
  at: number
  status?: 'pending' | 'running' | 'answered' | 'error'
  req?: string
}

export interface NagayaApi {
  info(): Promise<AppInfo>

  getLayout(): Promise<Layout & { selectedId: string | null }>
  createSession(input: NewSessionInput): Promise<{ session: SessionConfig; layout: Layout }>
  /** 名前とグループを変える */
  updateSession(id: string, meta: SessionMeta): Promise<Layout>
  /** タブごと写したセッションを作る */
  duplicateSession(id: string, meta: SessionMeta): Promise<{ session: SessionConfig; layout: Layout }>
  removeSession(id: string): Promise<Layout>
  /** セッションを groupId のグループの beforeId の前へ（null ならグループの最後） */
  moveSession(id: string, groupId: string | null, beforeId: string | null): Promise<Layout>
  /** サイドバーの右クリックメニューを出し、選ばれた操作を返す */
  sessionMenu(id: string): Promise<SessionMenuAction>

  /** タブを足す（afterId のタブの後ろ。null なら最後） */
  addTab(sessionId: string, input: NewTabInput, afterId: string | null): Promise<{ tab: TabConfig; layout: Layout }>
  updateTab(cfg: TabConfig): Promise<Layout>
  /** タブを閉じる（プロセスも終わる。最後の1枚は閉じない） */
  removeTab(id: string): Promise<Layout>
  tabMenu(id: string): Promise<TabMenuAction>

  /** タブ targetId を dir の向きに分割し、新しいタブを右（下）に置く（タブの並びでは targetId の後ろ） */
  splitTab(
    sessionId: string,
    input: NewTabInput,
    targetId: string,
    dir: SplitDir,
  ): Promise<{ tab: TabConfig; layout: Layout }>
  /** タブを分割から外す（タブは残る） */
  unsplitTab(id: string): Promise<Layout>
  /** 分割の配置を置き換える（区切りを動かしたとき） */
  setSplits(sessionId: string, splits: PaneNode[]): Promise<Layout>
  /** 端末の右クリックメニュー（hasSelection: 選択があるか） */
  terminalMenu(id: string, hasSelection: boolean): Promise<TerminalMenuAction>

  /** グループを作る（pcId はブラウザ版で、作る PC） */
  createGroup(name: string, pcId?: string | null): Promise<{ group: SessionGroup; layout: Layout }>
  renameGroup(id: string, name: string): Promise<Layout>
  removeGroup(id: string): Promise<Layout>
  setGroupCollapsed(id: string, collapsed: boolean): Promise<Layout>
  moveGroup(id: string, beforeId: string | null): Promise<Layout>
  groupMenu(id: string): Promise<GroupMenuAction>

  /** タブ（id）の端末を起動する。reconnect が true なら再接続のコマンドで起動する */
  ptyStart(id: string, cols: number, rows: number, reconnect?: boolean): Promise<{ ok: boolean; error?: string }>
  ptyWrite(id: string, data: string): void
  ptyResize(id: string, cols: number, rows: number): void
  ptyKill(id: string): void
  onPtyData(cb: (id: string, data: string) => void): () => void
  onPtyExit(cb: (e: PtyExit) => void): () => void

  getRules(): Promise<RulesPayload>
  reloadRules(): Promise<RulesPayload>
  openRulesFolder(): Promise<void>
  onRulesChanged(cb: (p: RulesPayload) => void): () => void

  getSettings(): Promise<Settings>
  setFont(font: FontSetting): Promise<void>
  onSettingsChanged(cb: (s: Settings) => void): () => void

  /** タブの確定した状態を main に知らせる（通知・タイトル用） */
  reportState(tabId: string, state: AgentState): void
  /**
   * 選択中のセッションと、表示しているタブを main に知らせる（通知を出すかの判断・保存用）。
   * visibleIds は画面に出ているタブ（分割していればその全部）
   */
  reportSelected(sessionId: string | null, tabId: string | null, visibleIds: string[]): void
  /** 通知のクリックなどで main からセッション（とタブ）の選択を求められたとき */
  onSelectSession(cb: (sessionId: string, tabId: string | null) => void): () => void
  /** メニューの「新しいセッション」など */
  onMenu(cb: (action: MenuAction) => void): () => void

  clipboardRead(): Promise<string>
  clipboardWrite(text: string): void
  /** 画面のテキストをファイルに保存する（保存ダイアログを出す） */
  saveScreen(defaultName: string, text: string): Promise<string | null>
  /** 前回の終了のときに残した、タブの表示（残していなければ null） */
  loadSavedScreen(id: string): Promise<SavedScreen | null>
  /** 終了する前に、タブごとの表示を集める（cb が返したものをメインが残す） */
  onCollectScreens(cb: () => { id: string; data: string }[]): () => void

  // ---- 別ウィンドウ（メインのウィンドウの側） ----
  /** タブが別ウィンドウで開かれた（表示を送り始める） */
  onPopoutOpened(cb: (id: string) => void): () => void
  /** 別ウィンドウが閉じた（メインのウィンドウに戻す） */
  onPopoutClosed(cb: (id: string) => void): () => void
  /** 別ウィンドウで打った文字 */
  onPopoutInput(cb: (id: string, data: string) => void): () => void
  /** 別ウィンドウの端末の大きさが変わった */
  onPopoutResize(cb: (id: string, cols: number, rows: number) => void): () => void
  /** 別ウィンドウが前面に来た・離れた */
  onPopoutFocus(cb: (id: string, focused: boolean) => void): () => void
  /** 端末に書いたものを別ウィンドウへ送る（snapshot は開いた時点の表示。cols・rows はその大きさ） */
  popoutRelay(id: string, msg: PopoutMessage): void
  /** 別ウィンドウを閉じる（メインのウィンドウに戻す） */
  popoutClose(id: string): void
  /** 別ウィンドウを前に出す */
  popoutShow(id: string): void

  // ---- 別ウィンドウ（別ウィンドウの側） ----
  popoutReady(): void
  popoutInput(data: string): void
  popoutResize(cols: number, rows: number): void
  popoutMenu(hasSelection: boolean): Promise<PopoutMenuAction>
  onPopoutData(cb: (msg: PopoutMessage) => void): () => void

  // ---- ブラウザ版だけのもの ----
  /** ほかのブラウザでセッション一覧が変わったとき */
  onLayoutChanged(cb: (layout: Layout) => void): () => void
  /** 大家のチャット（docs/oya.md の「チャット画面」）。pcId は受付セッションのある PC */
  oyaChatThreads?(pcId: string): Promise<OyaThread[]>
  oyaChatMessages?(pcId: string, thread: string): Promise<OyaMessage[]>
  /** thread が null なら、新しいスレッドを作る。書いたスレッドの id を返す */
  oyaChatPost?(pcId: string, thread: string | null, text: string): Promise<{ thread: string }>
  oyaChatRemoveThread?(pcId: string, thread: string): Promise<void>
  onOyaChat?(cb: (pcId: string) => void): () => void
  /** ≡ のメニュー（PC 版のメニューバーの代わり）を出す */
  showAppMenu(): void
  /** 宅配ボックスの窓を出す（サイトに宅配ボックスがないとき・PC 版では無い） */
  openBox?: () => void
  /** 音声入力の欄を、サイドバーの置き場に付ける。返す関数で外す（PC 版では無い） */
  mountVoice?: (host: HTMLElement) => () => void
  /** サイドバーに出す PC（中継機）の一覧 */
  pcs(): PcView[]
  onPcsChanged(cb: (pcs: PcView[]) => void): () => void
  /** PC の右クリックメニュー */
  pcMenu(pcId: string): Promise<PcMenuAction>
  setPcCollapsed(pcId: string, collapsed: boolean): void
  /** 端末の中のプロセスを起動し直す（画面を消して最初から） */
  restartTab(id: string): Promise<void>
  /** 判定の詳細（今の画面で判定し直したもの） */
  explain(id: string): Promise<import('./detect').DetectResult | null>
  /** 終了したときの画面を次の起動でも出すか */
  setKeepScreen(keep: boolean): Promise<void>
  /** テーマを変える（このブラウザだけ） */
  setTheme(theme: import('./types').ThemeSetting): void
}

/** リモート接続の設定の窓（PC の nagaya のトレイから開く）に公開する API（window.nagayaSettings） */
export interface SettingsApi {
  getRemoteStatus(): Promise<RemoteStatus>
  /** サイトの設定を読み、ログインしてつなぐ（失敗したら error に理由） */
  remoteLogin(input: RemoteLoginInput): Promise<{ status: RemoteStatus; error?: string }>
  remoteLogout(): Promise<RemoteStatus>
  setRemoteEnabled(enabled: boolean): Promise<RemoteStatus>
  /** 暗号化の合言葉を変える（ブラウザ側はすべて入れ直しになる） */
  setPassphrase(passphrase: string): Promise<{ status: RemoteStatus; error?: string }>
  /** サイトをブラウザで開く */
  openSite(): void
  /** ローカル接続を開く・閉じる、ポートを変える（失敗したら error に理由） */
  setLocal(opts: { enabled: boolean; port?: number }): Promise<{ status: RemoteStatus; error?: string }>
  /** ローカル接続の URL をブラウザで開く */
  openLocal(url: string): void
  onRemoteStatus(cb: (s: RemoteStatus) => void): () => void
  /** 大家（docs/oya.md）の状態。enabled: oya/ があるか（大家デーモンがあれば起動のときに作る）、hasPassphrase: 大家の合言葉を決めてあるか、pending: 承認を待つ案の数 */
  getOyaStatus(): Promise<{ enabled: boolean; hasPassphrase: boolean; pending: number; desk: { profile: string; command: string; agent: string } }>
  /** 受付セッションのプロファイル・起動するもの・判定ルールを変える（今ある受付セッションも起動し直す。失敗したら error に理由） */
  setOyaDesk(d: { profile: string; command: string; agent: string }): Promise<{ error?: string }>
  /** 大家の合言葉を決める（失敗したら error に理由） */
  setOyaPassphrase(passphrase: string): Promise<{ error?: string }>
  /** 承認を待つ案を確かめる窓を出す */
  reviewOya(): void
}


/** メインのウィンドウから別ウィンドウへ送るもの */
export type PopoutMessage =
  | { type: 'snapshot'; data: string; cols: number; rows: number }
  | { type: 'data'; data: string }

/** 別ウィンドウの右クリックメニューで選ばれた操作 */
export type PopoutMenuAction = 'copy' | 'paste' | 'return' | null
