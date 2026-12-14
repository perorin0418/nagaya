/**
 * 端末に出た宅配ボックスの引換券を、クリックできるリンクにする。
 * クリックすると、宅配ボックスの窓を引換券を入れた状態で開く（受け取りの確認まで進む）。
 *
 * 端末の幅で折り返された引換券（xterm の折り返し。isWrapped の行）も 1 つにつないで探す。
 * Claude Code が自分で改行を入れて折り返したものは、別の行なのでつながらない。
 */
import type { IBufferCellPosition, ILink, ILinkProvider, Terminal } from '@xterm/xterm'
import { findTickets } from '@shared/box/crypto'

/** 引換券をクリックしたときの処理（宅配ボックスの窓を開く） */
export type TicketHandler = (ticket: string) => void

export class TicketLinkProvider implements ILinkProvider {
  constructor(
    private readonly term: Terminal,
    /** その時点の処理（宅配ボックスが使えないときは null で、リンクにしない） */
    private readonly handler: () => TicketHandler | null,
  ) {}

  provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
    if (!this.handler()) return callback(undefined)
    const buf = this.term.buffer.active
    // y は 1 から数える。折り返しでつながった行のまとまり（論理行）を集める
    let first = y - 1
    while (first > 0 && buf.getLine(first)?.isWrapped) first--
    let last = y - 1
    while (buf.getLine(last + 1)?.isWrapped) last++

    // 文字ごとに、画面のどのマス（x・y は 1 から）にあるかを覚える（全角は 2 マス）
    let text = ''
    const cells: IBufferCellPosition[] = []
    const cell = buf.getNullCell()
    for (let row = first; row <= last; row++) {
      const line = buf.getLine(row)
      if (!line) break
      for (let x = 0; x < line.length; x++) {
        line.getCell(x, cell)
        if (cell.getWidth() === 0) continue // 全角の右半分
        const chars = cell.getChars() || ' '
        for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row + 1 })
        text += chars
      }
    }

    const links: ILink[] = []
    for (const { index, ticket } of findTickets(text)) {
      const start = cells[index]
      const end = cells[index + ticket.length - 1]
      // この行にかかるものだけを返す
      if (!start || !end || end.y < y || start.y > y) continue
      links.push({
        range: { start, end },
        text: ticket,
        decorations: { underline: true, pointerCursor: true },
        activate: () => this.handler()?.(ticket),
      })
    }
    callback(links.length ? links : undefined)
  }
}
