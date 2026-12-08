/**
 * サイト（ブラウザ用の画面を置いた CloudFront）の config.json。
 * 配置のスクリプトが CloudFormation の出力から作って置く。PC の nagaya もこれを読んで、つなぎ先を知る
 */
export interface SiteConfig {
  region: string
  userPoolId: string
  clientId: string
  /** AppSync Events の HTTP のドメイン */
  httpHost: string
  /** AppSync Events のリアルタイムのドメイン */
  realtimeHost: string
}

const HOST = /^[A-Za-z0-9.-]+$/
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/

export function parseSiteConfig(v: unknown): SiteConfig | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  const s = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '')
  const cfg: SiteConfig = {
    region: s('region'),
    userPoolId: s('userPoolId'),
    clientId: s('clientId'),
    httpHost: s('httpHost'),
    realtimeHost: s('realtimeHost'),
  }
  if (!REGION.test(cfg.region) || !cfg.userPoolId || !cfg.clientId) return null
  if (!HOST.test(cfg.httpHost) || !HOST.test(cfg.realtimeHost)) return null
  return cfg
}

/** サイトの URL から config.json の URL を作る */
export function siteConfigUrl(siteUrl: string): string {
  return `${siteUrl.replace(/\/+$/, '')}/config.json`
}
