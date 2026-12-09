/**
 * Cognito のユーザープールへのログイン（PC の nagaya とブラウザの両方で使う）。
 * SDK を使わず、Cognito の API（InitiateAuth・RespondToAuthChallenge）を直接呼ぶ。
 * アプリのクライアントはシークレットなし・USER_PASSWORD_AUTH と REFRESH_TOKEN_AUTH を許可したもの。
 */

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface CognitoConfig {
  region: string
  clientId: string
}

export interface Tokens {
  idToken: string
  /** ID トークンの期限（ミリ秒の時刻） */
  expiresAt: number
  /** 更新のトークン（返ってこなければ前のまま使う） */
  refreshToken?: string
}

/** 初回ログインなどで、新しいパスワードを決める必要がある */
export class NewPasswordRequired extends Error {
  constructor(
    readonly session: string,
    readonly username: string,
  ) {
    super('新しいパスワードを決めてください')
  }
}

export class CognitoError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** Cognito のエラーを、利用者に見せる文にする */
function describe(code: string, message: string): string {
  switch (code) {
    case 'NotAuthorizedException':
      return /refresh token/i.test(message) ? 'ログインの期限が切れました。ログインし直してください' : 'ユーザー名かパスワードが違います'
    case 'UserNotFoundException':
      return 'ユーザー名かパスワードが違います'
    case 'PasswordResetRequiredException':
      return 'パスワードのリセットが必要です'
    case 'InvalidPasswordException':
      return `パスワードが条件を満たしていません（${message}）`
    case 'TooManyRequestsException':
    case 'LimitExceededException':
      return '試行が多すぎます。しばらく待ってからやり直してください'
    default:
      return message || code
  }
}

async function call(cfg: CognitoConfig, fetchFn: FetchLike, target: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetchFn(`https://cognito-idp.${cfg.region}.amazonaws.com/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `AWSCognitoIdentityProviderService.${target}`,
    },
    body: JSON.stringify(body),
  })
  const json = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
  if (!res.ok) {
    const code = String(json.__type ?? `HTTP ${res.status}`).replace(/^.*#/, '')
    throw new CognitoError(code, describe(code, String(json.message ?? json.Message ?? '')))
  }
  return json
}

function tokensFrom(json: Record<string, unknown>, now: number): Tokens {
  const r = (json.AuthenticationResult ?? {}) as Record<string, unknown>
  if (typeof r.IdToken !== 'string') throw new CognitoError('NoToken', 'ログインの結果にトークンがありません')
  const expiresIn = typeof r.ExpiresIn === 'number' ? r.ExpiresIn : 3600
  return {
    idToken: r.IdToken,
    expiresAt: now + expiresIn * 1000,
    refreshToken: typeof r.RefreshToken === 'string' ? r.RefreshToken : undefined,
  }
}

/** ユーザー名とパスワードでログインする。新しいパスワードが要るときは NewPasswordRequired を投げる */
export async function login(
  cfg: CognitoConfig,
  fetchFn: FetchLike,
  username: string,
  password: string,
  now = Date.now(),
): Promise<Tokens> {
  const json = await call(cfg, fetchFn, 'InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: cfg.clientId,
    AuthParameters: { USERNAME: username, PASSWORD: password },
  })
  if (json.ChallengeName === 'NEW_PASSWORD_REQUIRED' && typeof json.Session === 'string') {
    throw new NewPasswordRequired(json.Session, username)
  }
  if (typeof json.ChallengeName === 'string') {
    throw new CognitoError(json.ChallengeName, `この方法ではログインできません（${json.ChallengeName}）`)
  }
  return tokensFrom(json, now)
}

/** 新しいパスワードを決めて、ログインを終える */
export async function setNewPassword(
  cfg: CognitoConfig,
  fetchFn: FetchLike,
  challenge: NewPasswordRequired,
  newPassword: string,
  now = Date.now(),
): Promise<Tokens> {
  const json = await call(cfg, fetchFn, 'RespondToAuthChallenge', {
    ChallengeName: 'NEW_PASSWORD_REQUIRED',
    ClientId: cfg.clientId,
    Session: challenge.session,
    ChallengeResponses: { USERNAME: challenge.username, NEW_PASSWORD: newPassword },
  })
  return tokensFrom(json, now)
}

/** 更新のトークンで、新しい ID トークンをもらう */
export async function refresh(cfg: CognitoConfig, fetchFn: FetchLike, refreshToken: string, now = Date.now()): Promise<Tokens> {
  const json = await call(cfg, fetchFn, 'InitiateAuth', {
    AuthFlow: 'REFRESH_TOKEN_AUTH',
    ClientId: cfg.clientId,
    AuthParameters: { REFRESH_TOKEN: refreshToken },
  })
  const t = tokensFrom(json, now)
  return { ...t, refreshToken: t.refreshToken ?? refreshToken }
}

/** ID トークンの期限の、どれだけ前に更新するか */
const REFRESH_MARGIN_MS = 5 * 60_000

/**
 * ID トークンを持ち、期限が近づいたら更新する。
 * 更新のトークンが変わったら onRefreshToken で知らせる（保存し直すため）
 */
export class TokenKeeper {
  private refreshing: Promise<string> | null = null

  constructor(
    private readonly cfg: CognitoConfig,
    private readonly fetchFn: FetchLike,
    private tokens: Tokens,
    private readonly onRefreshToken?: (refreshToken: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  get refreshToken(): string | undefined {
    return this.tokens.refreshToken
  }

  async getToken(): Promise<string> {
    if (this.tokens.idToken && this.tokens.expiresAt - REFRESH_MARGIN_MS > this.now()) return this.tokens.idToken
    if (this.refreshing) return this.refreshing
    const rt = this.tokens.refreshToken
    if (!rt) throw new CognitoError('NoRefreshToken', 'ログインし直してください')
    this.refreshing = refresh(this.cfg, this.fetchFn, rt, this.now())
      .then((t) => {
        const changed = t.refreshToken !== this.tokens.refreshToken
        this.tokens = t
        if (changed && t.refreshToken) this.onRefreshToken?.(t.refreshToken)
        return t.idToken
      })
      .finally(() => {
        this.refreshing = null
      })
    return this.refreshing
  }
}
