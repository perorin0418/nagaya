/**
 * rpm・deb で入れた nagaya-service を、ブラウザの「アップデートして再起動」で更新する。
 *
 * 中継機はユーザーの権限で動き、/usr/bin/nagaya-service を書き換えられない。そこで root の側と次のように分ける。
 *   1. 中継機（ユーザー）: 依頼のファイル（inbox/request）を置く。中身は依頼の ID だけ
 *   2. systemd の nagaya-service-update.path が気づき、nagaya-service-update.service（root）で
 *      `nagaya-service update-apply` を動かす
 *   3. root の側: 依頼の中身は信用しない（ID だけ読む）。GitHub の最新のリリースを自分で確かめ、
 *      入っている版より新しければ、rpm・deb をダウンロードして大きさと SHA-256 を確かめ、rpm -U・dpkg -i で入れる。
 *      結果を result.json に書く
 *   4. 中継機: result.json に自分の依頼の ID が出るのを待つ。入れられたら終了コード 75 で終わり、
 *      systemd（Restart=on-failure）が新しい版で起動し直す
 *
 * 置き場（rpm・deb の postinstall が作る）:
 *   /var/lib/nagaya-service/update/        root だけが書ける（0755）。result.json を置く
 *   /var/lib/nagaya-service/update/inbox/  誰でも置けるが、一覧は見られず、他人のものは消せない（1733）
 * 依頼の置き場は誰でも書けるので、root の側はシンボリックリンクをたどらず、結果も依頼の置き場には書かない。
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, closeSync, constants, createWriteStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isNewer, parseRelease, parseServicePackageName, type LinuxArch, type ReleaseAsset, type ReleaseInfo } from '@shared/version'
import { logger } from '../main/log'

export const UPDATE_DIR = '/var/lib/nagaya-service/update'
export const INBOX_DIR = join(UPDATE_DIR, 'inbox')
export const REQUEST_FILE = join(INBOX_DIR, 'request')
export const RESULT_FILE = join(UPDATE_DIR, 'result.json')
/** rpm・deb が入れる実行ファイル */
export const PACKAGED_EXE = '/usr/bin/nagaya-service'
/** rpm・deb が入れる、依頼を見張るユニット */
export const UPDATE_PATH_UNIT = '/usr/lib/systemd/system/nagaya-service-update.path'
/** ダウンロードした rpm・deb を置く場所（root だけ） */
const CACHE_DIR = '/var/cache/nagaya-service'
/** 更新して終わるときの終了コード（systemd の Restart=on-failure で起動し直してもらう。2 は起動し直さない決まり） */
export const EXIT_FOR_UPDATE = 75

const LATEST_URL = 'https://api.github.com/repos/perorin0418/nagaya/releases/latest'
/** 依頼してから結果を待つ長さ（ダウンロードと入れ直しの分） */
const WAIT_RESULT_MS = 10 * 60_000
const POLL_MS = 2000

export type PackageKind = 'rpm' | 'deb'

/** 依頼の ID（16 バイトの 16 進） */
const ID_RE = /^[0-9a-f]{32}$/

export interface UpdateResult {
  id: string
  ok: boolean
  /** 入れた版（ok のとき）か、確かめた最新の版 */
  version: string | null
  message: string
}

/** 依頼のファイルの中身から ID を取り出す（読めなければ null） */
export function parseRequest(text: string): string | null {
  try {
    const v = JSON.parse(text) as unknown
    if (!v || typeof v !== 'object') return null
    const id = (v as Record<string, unknown>).id
    return typeof id === 'string' && ID_RE.test(id) ? id : null
  } catch {
    return null
  }
}

/** result.json の中身を読む（読めなければ null） */
export function parseResult(text: string): UpdateResult | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown>
    if (!v || typeof v !== 'object') return null
    if (typeof v.id !== 'string' || typeof v.ok !== 'boolean' || typeof v.message !== 'string') return null
    return { id: v.id, ok: v.ok, version: typeof v.version === 'string' ? v.version : null, message: v.message }
  } catch {
    return null
  }
}

/** そのリリースの、入れ方に合う添付（SHA-256 のないものは使わない。試すための手元のパッケージは除く） */
export function pickPackage(release: ReleaseInfo, kind: PackageKind): ReleaseAsset | null {
  const asset = kind === 'rpm' ? release.serviceRpm : release.serviceDeb
  return asset && (asset.sha256 || asset.localPath) ? asset : null
}

/**
 * 試すためのパッケージ（環境変数 NAGAYA_UPDATE_PACKAGE）。あれば、GitHub ではなく、それを最新のリリースとして扱う。
 * 名前は、x64 なら nagaya-service-<版>-1.x86_64.rpm か nagaya-service_<版>-1_amd64.deb、
 * arm64 なら nagaya-service-<版>-1.aarch64.rpm か nagaya-service_<版>-1_arm64.deb（版はそこから読む）。docs/release.md
 * 中継機（ユーザー）と、更新のユニット（root）の両方に、systemctl edit で同じ値を入れる
 */
export function localPackageRelease(path = process.env.NAGAYA_UPDATE_PACKAGE, arch = linuxArch()): ReleaseInfo | null {
  if (!path) return null
  const name = basename(path)
  const m = parseServicePackageName(name, arch)
  if (!m || !existsSync(path)) {
    logger('update').warn(`NAGAYA_UPDATE_PACKAGE が使えません（名前がこの CPU（${arch}）用の nagaya-service の rpm・deb でないか、ファイルがありません）: ${path}`)
    return null
  }
  const asset: ReleaseAsset = { name, url: path, size: statSync(path).size, sha256: null, localPath: path }
  const rpm = m.kind === 'rpm'
  return { version: m.version, url: path, winZip: null, serviceRpm: rpm ? asset : null, serviceDeb: rpm ? null : asset }
}

/** 動いている CPU（rpm・deb を選ぶのに使う。x64 と arm64 のほかは x64 として扱う） */
export function linuxArch(): LinuxArch {
  return process.arch === 'arm64' ? 'arm64' : 'x64'
}

/** 最新のリリース（試すためのパッケージがあれば、それ） */
export async function latestRelease(): Promise<ReleaseInfo | null> {
  return localPackageRelease() ?? (await fetchLatestRelease())
}

/** nagaya-service を rpm・deb のどちらで入れたか（どちらでもなければ null） */
export function packageKind(): PackageKind | null {
  if (existsSync('/var/lib/dpkg/info/nagaya-service.list')) return 'deb'
  try {
    execFileSync('rpm', ['-q', 'nagaya-service'], { stdio: 'ignore', timeout: 10_000 })
    return 'rpm'
  } catch {
    return null
  }
}

/** GitHub の最新のリリース（下書き・プレリリースは null） */
export async function fetchLatestRelease(): Promise<ReleaseInfo | null> {
  const res = await fetch(LATEST_URL, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'nagaya' },
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`GitHub が ${res.status} を返しました`)
  return parseRelease(await res.json(), linuxArch())
}

// ---- 中継機（ユーザー）の側 ----

export interface ServiceUpdaterOptions {
  version: string
  log(msg: string): void
  /** 新しい版が入ったら呼ぶ（中継機を終わらせて、systemd に起動し直してもらう） */
  onInstalled(version: string): void
}

/** 新しい版を確かめ直す間隔（ブラウザのメニューを開くたびに GitHub に聞かないように） */
const RECHECK_MS = 5 * 60_000

export class ServiceUpdater {
  private latest: ReleaseInfo | null = null
  private lastCheck = 0
  /** 依頼して結果を待っているあいだの ID */
  private pending: string | null = null

  constructor(private readonly o: ServiceUpdaterOptions) {}

  /** 更新できない理由（更新できる環境なら null。新しい版があるかは見ない） */
  environmentBlocker(): string | null {
    if (process.platform !== 'linux') return 'Linux の版だけが対応しています'
    if (process.execPath !== PACKAGED_EXE) return 'rpm・deb で入れた版だけが対応しています（新しい版のファイルに置き換えてください）'
    if (!existsSync(UPDATE_PATH_UNIT)) return '更新のユニットがありません（新しい版の rpm・deb を手で入れてください）'
    if (!process.env.INVOCATION_ID) return 'systemd で動かしていないため、起動し直せません'
    try {
      accessSync(INBOX_DIR, constants.W_OK)
    } catch {
      return `更新の依頼を置けません（${INBOX_DIR}）`
    }
    if (!packageKind()) return 'rpm・deb で入れたことを確かめられません'
    return null
  }

  private blocker(): string | null {
    if (this.pending) return '更新しています'
    const env = this.environmentBlocker()
    if (env) return env
    if (!this.latest || !isNewer(this.latest.version, this.o.version)) return '最新の版です'
    const kind = packageKind()
    if (!kind || !pickPackage(this.latest, kind)) return `このリリースには ${kind ?? 'rpm・deb'} がありません`
    return null
  }

  async status(): Promise<{ current: string; latest: string | null; blocker: string | null; progress: number | null }> {
    if (!this.pending && Date.now() - this.lastCheck > RECHECK_MS) {
      this.lastCheck = Date.now()
      try {
        this.latest = await latestRelease()
      } catch (e) {
        // オフラインなど。前に確かめた結果を使う
        logger('update').warn('更新を確かめられません', e)
      }
    }
    const latest = this.latest && isNewer(this.latest.version, this.o.version) ? this.latest.version : null
    return { current: this.o.version, latest, blocker: this.blocker(), progress: this.pending ? 0 : null }
  }

  /** 依頼を置いて、結果を待ち始める（置けたら返す） */
  async request(): Promise<{ version: string }> {
    await this.status()
    const blocker = this.blocker()
    if (blocker) throw new Error(`更新できません（${blocker}）`)
    const version = this.latest!.version
    const id = randomBytes(16).toString('hex')
    try {
      // 他の人の依頼が残っていれば、置けない（消すのは root の側）
      writeFileSync(REQUEST_FILE, JSON.stringify({ id }), { flag: 'wx', mode: 0o644 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('ほかの更新の依頼を処理しています。しばらくしてから試してください')
      throw new Error(`更新の依頼を置けませんでした（${(e as Error).message}）`)
    }
    this.pending = id
    this.o.log(`${version} への更新を依頼しました（nagaya-service-update.service が入れ直します）`)
    this.wait(id)
    return { version }
  }

  private wait(id: string): void {
    const started = Date.now()
    const timer = setInterval(() => {
      let r: UpdateResult | null = null
      try {
        r = parseResult(readFileSync(RESULT_FILE, 'utf8'))
      } catch {
        // まだない
      }
      if (r && r.id === id) {
        clearInterval(timer)
        this.pending = null
        if (r.ok && r.version) {
          this.o.log(`${r.version} を入れました。起動し直します`)
          this.o.onInstalled(r.version)
        } else {
          this.o.log(`更新できませんでした: ${r.message}（ログ: journalctl -u nagaya-service-update）`)
        }
        return
      }
      if (Date.now() - started > WAIT_RESULT_MS) {
        clearInterval(timer)
        this.pending = null
        // 受け取られないまま残っていれば、自分の依頼を消す（残ると、次の依頼を誰も置けない）
        try {
          if (parseRequest(readFileSync(REQUEST_FILE, 'utf8')) === id) unlinkSync(REQUEST_FILE)
        } catch {
          // もうない・自分のものではない
        }
        this.o.log('更新の結果が返ってきませんでした（nagaya-service-update.path が動いているか、journalctl -u nagaya-service-update で確かめてください）')
      }
    }, POLL_MS)
    timer.unref()
  }
}

// ---- root の側（nagaya-service update-apply） ----

/** 依頼のファイルを読んで消す（シンボリックリンク・大きなファイルは読まない）。ID が読めなければ null */
function takeRequest(): string | null {
  let fd: number
  try {
    fd = openSync(REQUEST_FILE, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    try {
      unlinkSync(REQUEST_FILE)
    } catch {
      // ない
    }
    return null
  }
  let id: string | null = null
  try {
    const st = fstatSync(fd)
    if (st.isFile() && st.size <= 1024) {
      const buf = Buffer.alloc(st.size)
      readSync(fd, buf, 0, st.size, 0)
      id = parseRequest(buf.toString('utf8'))
    }
  } finally {
    closeSync(fd)
    unlinkSync(REQUEST_FILE)
  }
  return id
}

function writeResult(r: UpdateResult): void {
  // root だけが書ける置き場に、一時ファイルから置き換える
  const tmp = `${RESULT_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(r), { mode: 0o644 })
  renameSync(tmp, RESULT_FILE)
}

async function download(asset: ReleaseAsset): Promise<string> {
  mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 })
  const file = join(CACHE_DIR, asset.name)
  rmSync(file, { force: true })
  const res = await fetch(asset.url, { headers: { 'User-Agent': 'nagaya' }, cache: 'no-store', signal: AbortSignal.timeout(5 * 60_000) })
  if (!res.ok || !res.body) throw new Error(`ダウンロードできませんでした（${res.status}）`)
  const hash = createHash('sha256')
  let received = 0
  const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>)
  body.on('data', (chunk: Buffer) => {
    hash.update(chunk)
    received += chunk.length
  })
  await pipeline(body, createWriteStream(file, { mode: 0o600 }))
  if (received !== asset.size) throw new Error(`大きさが合いません（${received} / ${asset.size} バイト）`)
  if (hash.digest('hex') !== asset.sha256) throw new Error('SHA-256 が合いません（ダウンロードが壊れています）')
  return file
}

/** root で動かす: 依頼を受けて、新しい版の rpm・deb を入れる */
export async function applyUpdate(current: string, log: (msg: string) => void): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error('update-apply は root で動かします（nagaya-service-update.service から）')
  const id = takeRequest()
  if (!id) {
    log('更新の依頼が読めませんでした（無視します）')
    return
  }
  const done = (ok: boolean, version: string | null, message: string): void => {
    log(message)
    writeResult({ id, ok, version, message })
  }
  try {
    const kind = packageKind()
    if (!kind) return done(false, null, 'nagaya-service を rpm・deb で入れたことを確かめられません')
    const release = await latestRelease()
    if (!release || !isNewer(release.version, current)) return done(false, release?.version ?? null, `最新の版です（${current}）`)
    const asset = pickPackage(release, kind)
    if (!asset) return done(false, release.version, `${release.version} のリリースに、SHA-256 の付いた ${kind} がありません`)
    let file: string
    if (asset.localPath) {
      log(`試すためのパッケージを使います（NAGAYA_UPDATE_PACKAGE）: ${asset.localPath}`)
      file = asset.localPath
    } else {
      log(`${asset.name} をダウンロードします（${asset.url}、${asset.size} バイト、SHA-256 ${asset.sha256}）`)
      file = await download(asset)
    }
    const [cmd, args] = kind === 'rpm' ? ['rpm', ['-U', '--nosignature', file]] : ['dpkg', ['-i', file]]
    log(`入れます: ${cmd} ${args.join(' ')}`)
    try {
      const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60_000 })
      if (out.trim()) log(`${cmd} の出力:\n${out.trim()}`)
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      throw new Error(`${cmd} が失敗しました（終了コード ${err.status ?? '不明'}）: ${(err.stderr || err.stdout || (e as Error).message).trim()}`)
    } finally {
      if (!asset.localPath) rmSync(file, { force: true })
    }
    done(true, release.version, `${release.version} を入れました`)
  } catch (e) {
    logger('update').error('更新できませんでした', e)
    done(false, null, `更新できませんでした: ${(e as Error).message}`)
  }
}
