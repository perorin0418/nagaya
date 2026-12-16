/**
 * チャットの返事を Markdown として描く。木は @shared/markdown が作り、ここでは React の要素にするだけ。
 * innerHTML は使わないので、返事に HTML が書かれていても、文字として出る。
 */
import { useMemo, type ReactNode } from 'react'
import { parseMarkdown, type Block, type Inline } from '@shared/markdown'

/** リンクはアプリの画面の中では開かず、ブラウザの新しいタブで開く */
function openLink(href: string): void {
  window.open(href, '_blank', 'noopener')
}

function inlines(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, k) => {
    switch (n.t) {
      case 'text':
        return n.text
      case 'br':
        return <br key={k} />
      case 'code':
        return <code key={k}>{n.text}</code>
      case 'strong':
        return <strong key={k}>{inlines(n.children)}</strong>
      case 'em':
        return <em key={k}>{inlines(n.children)}</em>
      case 'del':
        return <del key={k}>{inlines(n.children)}</del>
      case 'accent':
        return (
          <span key={k} className={`md-accent ${n.tag}`}>
            {inlines(n.children)}
          </span>
        )
      case 'link':
        return (
          <a
            key={k}
            href={n.href}
            target="_blank"
            rel="noopener noreferrer"
            title={n.href}
            onClick={(e) => {
              e.preventDefault()
              openLink(n.href)
            }}
          >
            {inlines(n.children)}
          </a>
        )
    }
  })
}

function blocks(nodes: Block[]): ReactNode[] {
  return nodes.map((b, k) => {
    switch (b.t) {
      case 'heading': {
        const H = `h${Math.min(b.level + 2, 6)}` as 'h3' // 吹き出しの中なので、h3 から始める
        return <H key={k}>{inlines(b.children)}</H>
      }
      case 'para':
        return <p key={k}>{inlines(b.children)}</p>
      case 'hr':
        return <hr key={k} />
      case 'code':
        return (
          <pre key={k} data-lang={b.lang || undefined}>
            <code>{b.text}</code>
          </pre>
        )
      case 'quote':
        return <blockquote key={k}>{blocks(b.children)}</blockquote>
      case 'list': {
        const items = b.items.map((it, j) => <li key={j}>{blocks(it)}</li>)
        return b.ordered ? (
          <ol key={k} start={b.start === 1 ? undefined : b.start}>
            {items}
          </ol>
        ) : (
          <ul key={k}>{items}</ul>
        )
      }
      case 'table':
        return (
          <div key={k} className="md-table">
            <table>
              <thead>
                <tr>
                  {b.head.map((c, j) => (
                    <th key={j} style={b.align[j] ? { textAlign: b.align[j]! } : undefined}>
                      {inlines(c)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, i) => (
                  <tr key={i}>
                    {r.map((c, j) => (
                      <td key={j} style={b.align[j] ? { textAlign: b.align[j]! } : undefined}>
                        {inlines(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
    }
  })
}

export function Markdown({ text }: { text: string }) {
  // 入力欄に打つたびに一覧が描き直されるので、読み取りは本文が変わったときだけにする
  const tree = useMemo(() => parseMarkdown(text), [text])
  return <div className="md">{blocks(tree)}</div>
}
