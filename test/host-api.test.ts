import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostApi, type HostApiDeps } from '../src/main/host/api'

function setup() {
  const updateAndRestart = vi.fn(async () => ({ version: '0.9.0' }))
  const deps = {
    store: {},
    rules: {},
    terminals: {},
    forgetTab: vi.fn(),
    info: () => ({ platform: 'win32', defaultShell: 'powershell.exe', version: '0.8.0' }),
    setKeepScreen: vi.fn(),
    updateStatus: async () => ({ current: '0.8.0', latest: null, blocker: '最新の版です', progress: null }),
    updateAndRestart,
  } as unknown as HostApiDeps
  return { api: new HostApi(deps), updateAndRestart }
}

describe('HostApi（ブラウザから呼べる機能）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('更新の状態と、更新して再起動を呼べる', async () => {
    const t = setup()
    await expect(t.api.call('updateStatus', [])).resolves.toMatchObject({ blocker: '最新の版です' })
    await expect(t.api.call('updateAndRestart', [])).resolves.toEqual({ version: '0.9.0' })
    expect(t.updateAndRestart).toHaveBeenCalledTimes(1)
  })

  it('知らない機能はエラーにする（Object の持ち物も呼ばせない）', async () => {
    const t = setup()
    await expect(t.api.call('nope', [])).rejects.toThrow('知らない機能です: nope')
    await expect(t.api.call('toString', [])).rejects.toThrow('知らない機能です')
  })
})
