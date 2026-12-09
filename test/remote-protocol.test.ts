import { describe, expect, it } from 'vitest'
import {
  asDownMessage,
  asUpMessage,
  byteLength,
  downChannel,
  isValidSegment,
  MAX_EVENT_BYTES,
  outputMessages,
  snapshotMessages,
  splitByBytes,
  TabStream,
  upChannel,
  type OutputMessage,
} from '../src/shared/remote/protocol'
import { parseSiteConfig, siteConfigUrl } from '../src/shared/remote/site'

describe('チャンネルの名前', () => {
  it('PC の ID からチャンネルを作る', () => {
    expect(upChannel('pc-0a1b2c')).toBe('/nagaya/pc-0a1b2c/up')
    expect(downChannel('pc-0a1b2c')).toBe('/nagaya/pc-0a1b2c/down')
  })

  it('区切りに使える形だけ通す', () => {
    expect(isValidSegment('pc-0a1b2c3d4e5f')).toBe(true)
    expect(isValidSegment('-pc')).toBe(false)
    expect(isValidSegment('pc-')).toBe(false)
    expect(isValidSegment('pc_1')).toBe(false)
    expect(isValidSegment('a'.repeat(50))).toBe(true)
    expect(isValidSegment('a'.repeat(51))).toBe(false)
  })
})

describe('splitByBytes（大きなものを分ける）', () => {
  it('UTF-8 のバイト数で分け、つなげると元に戻る', () => {
    const s = 'あいうえおabc😀def'.repeat(50)
    const parts = splitByBytes(s, 16)
    expect(parts.join('')).toBe(s)
    for (const p of parts) expect(byteLength(p)).toBeLessThanOrEqual(16)
  })

  it('サロゲートペア（絵文字）の途中では切らない', () => {
    const parts = splitByBytes('😀😀😀', 5)
    expect(parts).toEqual(['😀', '😀', '😀'])
  })

  it('空文字列は 1 つの空の断片', () => {
    expect(splitByBytes('', 10)).toEqual([''])
  })

  it('画面は 1 件の上限に収まるように分ける（エスケープで増える分も見込む）', () => {
    const data = '\x1b[31m赤\x1b[0m'.repeat(20000)
    const msgs = snapshotMessages('t1', 3, data, 120, 40)
    expect(msgs.length).toBeGreaterThan(1)
    expect(msgs.every((m) => m.parts === msgs.length && m.gen === 3)).toBe(true)
    expect(msgs.map((m) => m.d).join('')).toBe(data)
    for (const m of msgs) expect(byteLength(JSON.stringify(m))).toBeLessThanOrEqual(MAX_EVENT_BYTES)
  })

  it('出力は連番を振って分ける', () => {
    const msgs = outputMessages('t1', 1, 5, 'x'.repeat(100_000))
    expect(msgs.map((m) => m.s)).toEqual(msgs.map((_, i) => 5 + i))
  })
})

describe('受け取ったものの確かめ', () => {
  it('形の違うものは null', () => {
    expect(asUpMessage({ t: 'in', c: 'b', tab: 't', d: 'x' })).toBeNull() // 連番がない
    expect(asUpMessage({ t: 'size', c: 'b', tab: 't', cols: 1, rows: 10 })).toBeNull() // 小さすぎる
    expect(asUpMessage({ t: 'unknown', c: 'b' })).toBeNull()
    expect(asDownMessage({ t: 'out', tab: 't', gen: 1, s: 'x', d: '' })).toBeNull()
  })

  it('知らない状態は unknown、知らない接続の状態は exited にする', () => {
    expect(asDownMessage({ t: 'tab', tab: 't', state: 'weird', conn: '?' })).toEqual({ t: 'tab', tab: 't', state: 'unknown', conn: 'exited' })
  })

  it('セッション一覧は、形が違えば受け付けない', () => {
    const ok = { groups: [{ id: 'g', name: 'G', collapsed: false }], sessions: [{ id: 's', name: 'S', groupId: 'g', tabs: [], splits: [] }] }
    expect(asDownMessage({ t: 'layout', layout: ok })).toEqual({ t: 'layout', layout: ok })
    expect(asDownMessage({ t: 'layout', layout: { groups: [], sessions: [{ id: 's' }] } })).toBeNull()
  })

  it('見るタブの一覧と、機能の呼び出しを読む', () => {
    expect(asUpMessage({ t: 'watch', c: 'b', tabs: ['a', 1, 'b'], resync: ['a'] })).toEqual({ t: 'watch', c: 'b', tabs: ['a', 'b'], resync: ['a'] })
    expect(asUpMessage({ t: 'rpc', c: 'b', id: '1', m: 'getLayout' })).toEqual({ t: 'rpc', c: 'b', id: '1', m: 'getLayout', a: [] })
    expect(asDownMessage({ t: 'rpc-r', c: 'b', id: '1', ok: false, e: 'x' })).toEqual({ t: 'rpc-r', c: 'b', id: '1', ok: false, r: undefined, e: 'x' })
  })
})

describe('TabStream（画面と出力を順に組み立てる）', () => {
  const out = (gen: number, s: number, d: string): OutputMessage => ({ t: 'out', tab: 't', gen, s, d })

  it('画面がそろってから、溜めておいた出力を順に出す', () => {
    const st = new TabStream()
    const [a, b] = snapshotMessages('t', 1, 'x'.repeat(40_000), 80, 24)
    expect(st.push(out(1, 1, 'B'))).toEqual([])
    expect(st.push(b)).toEqual([])
    expect(st.push(out(1, 0, 'A'))).toEqual([])
    expect(st.healthy).toBe(false)
    const actions = st.push(a)
    expect(actions[0]).toMatchObject({ type: 'reset', cols: 80, rows: 24 })
    expect(actions.slice(1)).toEqual([
      { type: 'write', data: 'A' },
      { type: 'write', data: 'B' },
    ])
    expect(st.healthy).toBe(true)
  })

  it('入れ替わって届いた出力も連番の順に出し、重複は捨てる', () => {
    const st = new TabStream()
    st.push(snapshotMessages('t', 1, '', 80, 24)[0])
    expect(st.push(out(1, 1, 'b'))).toEqual([])
    expect(st.push(out(1, 0, 'a'))).toEqual([
      { type: 'write', data: 'a' },
      { type: 'write', data: 'b' },
    ])
    expect(st.push(out(1, 0, 'a'))).toEqual([])
  })

  it('大きさの変化も連番の位置で出す', () => {
    const st = new TabStream()
    st.push(snapshotMessages('t', 1, '', 80, 24)[0])
    expect(st.push({ t: 'resize', tab: 't', gen: 1, s: 0, cols: 100, rows: 30 })).toEqual([{ type: 'resize', cols: 100, rows: 30 }])
  })

  it('古い画面の出力と、連番 -1（捨ててよいもの）は出さない', () => {
    const st = new TabStream()
    st.push(snapshotMessages('t', 2, '', 80, 24)[0])
    expect(st.push(out(1, 0, 'old'))).toEqual([])
    expect(st.push(out(2, -1, 'stale'))).toEqual([])
    expect(st.healthy).toBe(true)
  })

  it('「ここまで送った」の印より手前を受け取れていなければ、送り直しを求める', () => {
    const st = new TabStream()
    st.push(snapshotMessages('t', 1, '', 80, 24)[0])
    st.push(out(1, 0, 'a'))
    expect(st.checkMark(1, 1)).toBe(false)
    expect(st.checkMark(1, 2)).toBe(true)
    // 送り直しを待っているあいだは、もう求めない
    expect(st.checkMark(1, 3)).toBe(false)
  })

  it('連番が飛んだまま溜まりすぎたら、送り直しを求める', () => {
    const st = new TabStream(3)
    st.push(snapshotMessages('t', 1, '', 80, 24)[0])
    st.push(out(1, 1, 'x'))
    st.push(out(1, 2, 'x'))
    st.push(out(1, 3, 'x'))
    expect(st.push(out(1, 4, 'x'))).toEqual([{ type: 'resync' }])
    expect(st.healthy).toBe(false)
    // 新しい画面が来たら元に戻る
    const a = st.push(snapshotMessages('t', 2, 'new', 80, 24)[0])
    expect(a).toEqual([{ type: 'reset', data: 'new', cols: 80, rows: 24 }])
    expect(st.healthy).toBe(true)
  })
})

describe('サイトの config.json', () => {
  const ok = {
    region: 'ap-northeast-1',
    userPoolId: 'ap-northeast-1_abc',
    clientId: 'client',
    httpHost: 'abc.appsync-api.ap-northeast-1.amazonaws.com',
    realtimeHost: 'abc.appsync-realtime-api.ap-northeast-1.amazonaws.com',
  }

  it('正しい形なら読む', () => {
    expect(parseSiteConfig(ok)).toEqual(ok)
  })

  it('ホストに URL の記号が入っていたら受け付けない', () => {
    expect(parseSiteConfig({ ...ok, realtimeHost: 'evil.example/x?' })).toBeNull()
    expect(parseSiteConfig({ ...ok, region: 'tokyo' })).toBeNull()
  })

  it('URL の最後のスラッシュは除く', () => {
    expect(siteConfigUrl('https://x.cloudfront.net/')).toBe('https://x.cloudfront.net/config.json')
  })
})
