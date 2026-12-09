import { describe, expect, it, vi } from 'vitest'
import { CognitoError, login, NewPasswordRequired, setNewPassword, TokenKeeper, type FetchLike } from '../src/shared/remote/cognito'

const cfg = { region: 'ap-northeast-1', clientId: 'cid' }

function fakeFetch(responses: { status?: number; body: unknown }[]) {
  const calls: { url: string; target: string; body: Record<string, unknown> }[] = []
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, target: init.headers['X-Amz-Target'], body: JSON.parse(init.body) })
    const r = responses.shift()!
    const status = r.status ?? 200
    return { ok: status < 300, status, json: async () => r.body }
  }
  return { fn, calls }
}

describe('Cognito のログイン', () => {
  it('USER_PASSWORD_AUTH でログインし、ID トークンと期限を返す', async () => {
    const { fn, calls } = fakeFetch([{ body: { AuthenticationResult: { IdToken: 'id', RefreshToken: 'rt', ExpiresIn: 3600 } } }])
    const t = await login(cfg, fn, 'me', 'pw', 1000)
    expect(t).toEqual({ idToken: 'id', refreshToken: 'rt', expiresAt: 1000 + 3600_000 })
    expect(calls[0].url).toBe('https://cognito-idp.ap-northeast-1.amazonaws.com/')
    expect(calls[0].target).toBe('AWSCognitoIdentityProviderService.InitiateAuth')
    expect(calls[0].body).toEqual({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: 'cid', AuthParameters: { USERNAME: 'me', PASSWORD: 'pw' } })
  })

  it('初回は NewPasswordRequired を投げ、新しいパスワードで終える', async () => {
    const { fn, calls } = fakeFetch([
      { body: { ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: 'sess' } },
      { body: { AuthenticationResult: { IdToken: 'id2', RefreshToken: 'rt2', ExpiresIn: 60 } } },
    ])
    const err = await login(cfg, fn, 'me', 'tmp').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NewPasswordRequired)
    const t = await setNewPassword(cfg, fn, err as NewPasswordRequired, 'NewPass1', 0)
    expect(t.idToken).toBe('id2')
    expect(calls[1].body).toEqual({
      ChallengeName: 'NEW_PASSWORD_REQUIRED',
      ClientId: 'cid',
      Session: 'sess',
      ChallengeResponses: { USERNAME: 'me', NEW_PASSWORD: 'NewPass1' },
    })
  })

  it('間違ったパスワードは、利用者に見せる文で失敗する', async () => {
    const { fn } = fakeFetch([{ status: 400, body: { __type: 'NotAuthorizedException', message: 'Incorrect username or password.' } }])
    const err = (await login(cfg, fn, 'me', 'x').catch((e: unknown) => e)) as CognitoError
    expect(err).toBeInstanceOf(CognitoError)
    expect(err.code).toBe('NotAuthorizedException')
    expect(err.message).toBe('ユーザー名かパスワードが違います')
  })
})

describe('TokenKeeper（ID トークンの更新）', () => {
  it('期限が近いときだけ更新し、同時の呼び出しは 1 回にまとめる', async () => {
    let now = 0
    const { fn, calls } = fakeFetch([{ body: { AuthenticationResult: { IdToken: 'new', ExpiresIn: 3600 } } }])
    const onRt = vi.fn()
    const k = new TokenKeeper(cfg, fn, { idToken: 'old', expiresAt: 10 * 60_000, refreshToken: 'rt' }, onRt, () => now)
    expect(await k.getToken()).toBe('old')
    now = 6 * 60_000 // 期限の 5 分前を過ぎた
    const [a, b] = await Promise.all([k.getToken(), k.getToken()])
    expect([a, b]).toEqual(['new', 'new'])
    expect(calls.length).toBe(1)
    expect(calls[0].body).toEqual({ AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: 'cid', AuthParameters: { REFRESH_TOKEN: 'rt' } })
    // 更新のトークンは変わっていないので、保存し直さない
    expect(onRt).not.toHaveBeenCalled()
    expect(k.refreshToken).toBe('rt')
  })

  it('更新のトークンが変わったら知らせる', async () => {
    const { fn } = fakeFetch([{ body: { AuthenticationResult: { IdToken: 'new', RefreshToken: 'rt2', ExpiresIn: 3600 } } }])
    const onRt = vi.fn()
    const k = new TokenKeeper(cfg, fn, { idToken: '', expiresAt: 0, refreshToken: 'rt' }, onRt, () => 0)
    await k.getToken()
    expect(onRt).toHaveBeenCalledWith('rt2')
  })
})
