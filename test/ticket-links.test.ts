import { Terminal as Headless } from '@xterm/headless'
import type { ILink, Terminal } from '@xterm/xterm'
import { describe, expect, it } from 'vitest'
import { formatTicket, newTicket } from '../src/shared/box/crypto'
import { TicketLinkProvider } from '../src/renderer/src/ticketLinks'

/** 端末に書いて、y 行目（1 から）のリンクを取る */
async function linksAt(cols: number, text: string, y: number, handler: ((t: string) => void) | null = () => undefined): Promise<ILink[]> {
  const term = new Headless({ cols, rows: 10, allowProposedApi: true })
  await new Promise<void>((r) => term.write(text, r))
  // 使うのは buffer だけなので、headless の端末で足りる
  const provider = new TicketLinkProvider(term as unknown as Terminal, () => handler)
  return new Promise((r) => provider.provideLinks(y, (links) => r(links ?? [])))
}

describe('端末の引換券のリンク', () => {
  const ticket = formatTicket(newTicket())

  it('引換券の位置にリンクを作り、クリックで処理に渡す', async () => {
    let got = ''
    const links = await linksAt(80, `引換券: ${ticket}\r\n`, 1, (t) => (got = t))
    expect(links).toHaveLength(1)
    // 「引換券: 」は全角 3 文字（6 マス）と「: 」（2 マス）なので、9 マス目から
    expect(links[0].range).toEqual({ start: { x: 9, y: 1 }, end: { x: 9 + ticket.length - 1, y: 1 } })
    links[0].activate({} as MouseEvent, links[0].text)
    expect(got).toBe(ticket)
  })

  it('端末の幅で折り返された引換券も、どちらの行からも見つかる', async () => {
    // 「ticket: 」の 8 文字と引換券の 33 文字で 41 文字。30 桁の端末では 2 行に折り返す
    const text = `ticket: ${ticket}\r\n`
    for (const y of [1, 2]) {
      const links = await linksAt(30, text, y)
      expect(links.map((l) => l.text)).toEqual([ticket])
      expect(links[0].range.start).toEqual({ x: 9, y: 1 })
      expect(links[0].range.end).toEqual({ x: 11, y: 2 })
    }
  })

  it('宅配ボックスが使えないときは、リンクにしない', async () => {
    expect(await linksAt(80, `${ticket}\r\n`, 1, null)).toEqual([])
  })

  it('引換券のない行には、リンクを作らない', async () => {
    expect(await linksAt(80, `hello\r\n${ticket}\r\n`, 1)).toEqual([])
  })
})
