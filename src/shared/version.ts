/** 版の比較（GitHub のリリースのタグ「v0.3.0」とアプリの版「0.3.0」を比べる） */

/** 「v1.2.3」「1.2.3」を [1, 2, 3] にする。読めなければ null。プレリリース（-beta など）は null（通知しない） */
export function parseVersion(text: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** latest が current より新しいか。どちらかが読めなければ false */
export function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest)
  const b = parseVersion(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

/** GitHub の「最新のリリース」API の応答から、要るものだけを取り出す */
export interface ReleaseInfo {
  /** 「0.4.0」（先頭の v は外す） */
  version: string
  /** リリースのページ */
  url: string
  /** Windows 用の zip（なければ null。再起動して更新するときに使う） */
  winZip: ReleaseAsset | null
  /** nagaya-service の rpm（なければ null。rpm で入れた nagaya-service を更新するときに使う） */
  serviceRpm: ReleaseAsset | null
  /** nagaya-service の deb（なければ null。deb で入れた nagaya-service を更新するときに使う） */
  serviceDeb: ReleaseAsset | null
}

export interface ReleaseAsset {
  name: string
  /** ダウンロードの URL（このリポジトリのリリースのものだけ） */
  url: string
  size: number
  /** SHA-256（16進の小文字。GitHub が出していなければ null） */
  sha256: string | null
  /** 手元のファイル（試すための zip。NAGAYA_UPDATE_ZIP）。あれば、ダウンロードせずにこれを使う */
  localPath?: string
}

const DOWNLOAD_PREFIX = 'https://github.com/perorin0418/nagaya/releases/download/'

/** リリースの添付から、名前が name のものを探す（このリポジトリのリリースからのダウンロードで、大きさのあるものだけ） */
export function findAsset(assets: unknown, name: string): ReleaseAsset | null {
  if (!Array.isArray(assets)) return null
  for (const a of assets) {
    if (!a || typeof a !== 'object') continue
    const r = a as Record<string, unknown>
    if (r.name !== name || typeof r.browser_download_url !== 'string') continue
    if (!r.browser_download_url.startsWith(DOWNLOAD_PREFIX)) continue
    if (typeof r.size !== 'number' || !(r.size > 0)) continue
    const m = typeof r.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(r.digest) : null
    return { name, url: r.browser_download_url, size: r.size, sha256: m ? m[1].toLowerCase() : null }
  }
  return null
}

/** リリースの添付から、その版の Windows 用の zip（nagaya-tray-<版>-win-x64.zip）を探す */
export function findWinZip(assets: unknown, version: string): ReleaseAsset | null {
  return findAsset(assets, `nagaya-tray-${version}-win-x64.zip`)
}

/** nagaya-service を作る Linux の CPU（Node の process.arch の名前） */
export type LinuxArch = 'x64' | 'arm64'

/** CPU ごとの、rpm と deb での呼び名 */
const PACKAGE_ARCH: Record<LinuxArch, { rpm: string; deb: string }> = {
  x64: { rpm: 'x86_64', deb: 'amd64' },
  arm64: { rpm: 'aarch64', deb: 'arm64' },
}

/** nagaya-service の rpm・deb の名前（scripts/build-service-packages.mjs が作るもの） */
export function servicePackageName(kind: 'rpm' | 'deb', version: string, arch: LinuxArch = 'x64'): string {
  const a = PACKAGE_ARCH[arch]
  return kind === 'rpm' ? `nagaya-service-${version}-1.${a.rpm}.rpm` : `nagaya-service_${version}-1_${a.deb}.deb`
}

/** rpm・deb の名前から版を読む（その CPU 用の名前でなければ null） */
export function parseServicePackageName(name: string, arch: LinuxArch = 'x64'): { kind: 'rpm' | 'deb'; version: string } | null {
  const a = PACKAGE_ARCH[arch]
  const rpm = new RegExp(`^nagaya-service-(\\d+\\.\\d+\\.\\d+)-1\\.${a.rpm}\\.rpm$`).exec(name)
  if (rpm) return { kind: 'rpm', version: rpm[1] }
  const deb = new RegExp(`^nagaya-service_(\\d+\\.\\d+\\.\\d+)-1_${a.deb}\\.deb$`).exec(name)
  return deb ? { kind: 'deb', version: deb[1] } : null
}

/** arch は nagaya-service の rpm・deb を選ぶときの CPU（Windows 版は x64 のまま） */
export function parseRelease(json: unknown, arch: LinuxArch = 'x64'): ReleaseInfo | null {
  if (!json || typeof json !== 'object') return null
  const r = json as Record<string, unknown>
  if (r.draft === true || r.prerelease === true) return null
  if (typeof r.tag_name !== 'string' || typeof r.html_url !== 'string') return null
  if (!parseVersion(r.tag_name)) return null
  if (!/^https:\/\/github\.com\//.test(r.html_url)) return null
  const version = r.tag_name.trim().replace(/^v/, '')
  return {
    version,
    url: r.html_url,
    winZip: findWinZip(r.assets, version),
    serviceRpm: findAsset(r.assets, servicePackageName('rpm', version, arch)),
    serviceDeb: findAsset(r.assets, servicePackageName('deb', version, arch)),
  }
}
