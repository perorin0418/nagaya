import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown } from '@shared/markdown'

describe('parseInline', () => {
  it('太字・斜体・取り消し線・インラインコード', () => {
    expect(parseInline('a **b** *c* ~~d~~ `e`')).toEqual([
      { t: 'text', text: 'a ' },
      { t: 'strong', children: [{ t: 'text', text: 'b' }] },
      { t: 'text', text: ' ' },
      { t: 'em', children: [{ t: 'text', text: 'c' }] },
      { t: 'text', text: ' ' },
      { t: 'del', children: [{ t: 'text', text: 'd' }] },
      { t: 'text', text: ' ' },
      { t: 'code', text: 'e' },
    ])
  })

  it('reply-accent mod の目印を 4 種類とも読む', () => {
    expect(parseInline('{{key|A}}{{warn|B}}{{ok|C}}{{note|D}}')).toEqual([
      { t: 'accent', tag: 'key', children: [{ t: 'text', text: 'A' }] },
      { t: 'accent', tag: 'warn', children: [{ t: 'text', text: 'B' }] },
      { t: 'accent', tag: 'ok', children: [{ t: 'text', text: 'C' }] },
      { t: 'accent', tag: 'note', children: [{ t: 'text', text: 'D' }] },
    ])
  })

  it('太字の中の目印も読む', () => {
    expect(parseInline('**{{note|使えない}}**')).toEqual([
      { t: 'strong', children: [{ t: 'accent', tag: 'note', children: [{ t: 'text', text: '使えない' }] }] },
    ])
  })

  it('知らない種類の目印・インラインコードの中の目印は、文字のまま', () => {
    expect(parseInline('{{foo|x}}')).toEqual([{ t: 'text', text: '{{foo|x}}' }])
    expect(parseInline('`{{key|x}}`')).toEqual([{ t: 'code', text: '{{key|x}}' }])
  })

  it('インラインコードの中の * は強調にしない', () => {
    expect(parseInline('`*/30 * * * *`')).toEqual([{ t: 'code', text: '*/30 * * * *' }])
  })

  it('snake_case の _ は斜体にしない', () => {
    expect(parseInline('koya_profile と skill_name')).toEqual([{ t: 'text', text: 'koya_profile と skill_name' }])
  })

  it('リンクは http・https だけ。ほかは文字にする', () => {
    expect(parseInline('[a](https://example.com)')).toEqual([
      { t: 'link', href: 'https://example.com', children: [{ t: 'text', text: 'a' }] },
    ])
    expect(parseInline('[a](javascript:alert(1))')).toEqual([{ t: 'text', text: 'a' }, { t: 'text', text: ')' }])
  })

  it('URL を自動でリンクにし、文末の句読点は含めない', () => {
    expect(parseInline('見て https://example.com/x.')).toEqual([
      { t: 'text', text: '見て ' },
      { t: 'link', href: 'https://example.com/x', children: [{ t: 'text', text: 'https://example.com/x' }] },
      { t: 'text', text: '.' },
    ])
  })

  it('HTML のタグは文字のまま', () => {
    expect(parseInline('<b>x</b>')).toEqual([{ t: 'text', text: '<b>x</b>' }])
  })

  it('エスケープした記号は文字にする', () => {
    expect(parseInline('\\*a\\*')).toEqual([{ t: 'text', text: '*a*' }])
  })
})

describe('parseMarkdown', () => {
  it('見出し・段落（行の折り返しは改行）・区切り線', () => {
    expect(parseMarkdown('# 題\n\n1 行目\n2 行目\n\n---')).toEqual([
      { t: 'heading', level: 1, children: [{ t: 'text', text: '題' }] },
      { t: 'para', children: [{ t: 'text', text: '1 行目' }, { t: 'br' }, { t: 'text', text: '2 行目' }] },
      { t: 'hr' },
    ])
  })

  it('番号付きの箇条書きと、入れ子の箇条書き', () => {
    const r = parseMarkdown('1. **A**: a\n2. B\n   - b1\n   - b2\n\n後')
    expect(r).toEqual([
      {
        t: 'list',
        ordered: true,
        start: 1,
        items: [
          [{ t: 'para', children: [{ t: 'strong', children: [{ t: 'text', text: 'A' }] }, { t: 'text', text: ': a' }] }],
          [
            { t: 'para', children: [{ t: 'text', text: 'B' }] },
            {
              t: 'list',
              ordered: false,
              start: 1,
              items: [[{ t: 'para', children: [{ t: 'text', text: 'b1' }] }], [{ t: 'para', children: [{ t: 'text', text: 'b2' }] }]],
            },
          ],
        ],
      },
      { t: 'para', children: [{ t: 'text', text: '後' }] },
    ])
  })

  it('番号が 3 から始まる箇条書き', () => {
    expect(parseMarkdown('3. c\n4. d')[0]).toMatchObject({ t: 'list', ordered: true, start: 3 })
  })

  it('コードブロックの中は読み取らない', () => {
    expect(parseMarkdown('```sh\n**x** {{key|y}}\n\n# z\n```')).toEqual([{ t: 'code', lang: 'sh', text: '**x** {{key|y}}\n\n# z' }])
  })

  it('引用', () => {
    expect(parseMarkdown('> a\n> b')).toEqual([
      { t: 'quote', children: [{ t: 'para', children: [{ t: 'text', text: 'a' }, { t: 'br' }, { t: 'text', text: 'b' }] }] },
    ])
  })

  it('表（寄せと、セルの中の目印・コードの中の |）', () => {
    expect(parseMarkdown('| a | b |\n|:--|--:|\n| {{ok|x}} | `p|q` |')).toEqual([
      {
        t: 'table',
        align: ['left', 'right'],
        head: [[{ t: 'text', text: 'a' }], [{ t: 'text', text: 'b' }]],
        rows: [[[{ t: 'accent', tag: 'ok', children: [{ t: 'text', text: 'x' }] }], [{ t: 'code', text: 'p|q' }]]],
      },
    ])
  })

  it('大家の返事の例を、段落・番号付きの箇条書き・段落に分ける', () => {
    const text = [
      '今は{{note|使えるひな形が 1 つも無い}}ので、案を出します。',
      'ひな形の案を書く前に、次の 2 点を教えてください。',
      '',
      '1. **メールの取得元**: Outlook（Exchange）、Gmail、IMAP のどれですか。',
      '2. **動かす時間帯**: 平日の業務時間だけ（例: `*/30 8-19 * * 1-5`）ですか。',
      '',
      '補足: cairn の wiki 検索は{{warn|権限が無く実行できませんでした}}。',
    ].join('\n')
    expect(parseMarkdown(text).map((b) => b.t)).toEqual(['para', 'list', 'para'])
  })
})
