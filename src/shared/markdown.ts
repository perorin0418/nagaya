/**
 * チャットの返事（Markdown）を、描画に依存しない木に分ける。HTML の文字列は作らない（描くのは renderer/src/Markdown.tsx）。
 * 返事に書かれた HTML のタグは、ただの文字として扱う。
 *
 * 対応するもの: 見出し・段落・箇条書き（入れ子・番号付き）・引用・コードブロック・表・区切り線、
 * 太字・斜体・取り消し線・インラインコード・リンク（http と https だけ）・URL の自動リンク、
 * reply-accent mod の目印（{{key|語句}}・{{warn|語句}}・{{ok|語句}}・{{note|語句}}）。
 */

export type AccentTag = 'key' | 'warn' | 'ok' | 'note'

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'strong'; children: Inline[] }
  | { t: 'em'; children: Inline[] }
  | { t: 'del'; children: Inline[] }
  | { t: 'link'; href: string; children: Inline[] }
  | { t: 'accent'; tag: AccentTag; children: Inline[] }
  | { t: 'br' }

export type Align = 'left' | 'center' | 'right' | null

export type Block =
  | { t: 'heading'; level: number; children: Inline[] }
  | { t: 'para'; children: Inline[] }
  | { t: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { t: 'quote'; children: Block[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: 'hr' }

// ---- ブロック ----

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}> ?/
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*))?$/
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

const isBlank = (l: string): boolean => l.trim() === ''

/** タブを空白 4 つに直す（字下げの深さを数えやすくする） */
const untab = (l: string): string => l.replace(/\t/g, '    ')

/** 表の行を、エスケープされていない | で区切る（インラインコードの中の | では区切らない） */
function splitRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  let inCode = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|'
      i++
    } else if (c === '`') {
      inCode = !inCode
      cur += c
    } else if (c === '{' && !inCode && accentAt(s, i)) {
      // 目印（{{key|…}}）の中の | では区切らない
      const m = accentAt(s, i)!
      cur += m
      i += m.length - 1
    } else if (c === '|' && !inCode) {
      cells.push(cur.trim())
      cur = ''
    } else cur += c
  }
  cells.push(cur.trim())
  return cells
}

function isTableStart(lines: string[], i: number): boolean {
  const head = lines[i]
  const sep = lines[i + 1]
  return head !== undefined && sep !== undefined && head.includes('|') && sep.includes('-') && TABLE_SEP.test(sep) && (sep.includes('|') || head.trim().startsWith('|'))
}

/** 段落を途中で終わらせる行か（新しいブロックの始まり） */
function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i]!
  return FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || LIST_ITEM.test(l) || isTableStart(lines, i)
}

export function parseMarkdown(text: string): Block[] {
  return parseBlocks(text.replace(/\r\n?/g, '\n').split('\n').map(untab))
}

function parseBlocks(lines: string[]): Block[] {
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (isBlank(line)) {
      i++
      continue
    }

    const fence = FENCE.exec(line)
    if (fence) {
      const mark = fence[1]!
      const indent = line.length - line.trimStart().length
      const body: string[] = []
      i++
      while (i < lines.length) {
        const l = lines[i]!
        if (l.trimStart().startsWith(mark[0]!.repeat(mark.length)) && l.trim().replace(/[`~]/g, '') === '') {
          i++
          break
        }
        // 開きの字下げぶんだけ、中の行の字下げを外す
        body.push(l.slice(Math.min(indent, l.length - l.trimStart().length)))
        i++
      }
      out.push({ t: 'code', lang: fence[2] ?? '', text: body.join('\n') })
      continue
    }

    const heading = HEADING.exec(line)
    if (heading) {
      out.push({ t: 'heading', level: heading[1]!.length, children: parseInline(heading[2] ?? '') })
      i++
      continue
    }

    if (HR.test(line)) {
      out.push({ t: 'hr' })
      i++
      continue
    }

    if (QUOTE.test(line)) {
      const body: string[] = []
      while (i < lines.length && !isBlank(lines[i]!)) {
        const l = lines[i]!
        if (QUOTE.test(l)) body.push(l.replace(QUOTE, ''))
        else if (body.length && !startsBlock(lines, i)) body.push(l) // 続きの行（> を省いたもの）
        else break
        i++
      }
      out.push({ t: 'quote', children: parseBlocks(body) })
      continue
    }

    if (isTableStart(lines, i)) {
      const head = splitRow(line)
      const align: Align[] = splitRow(lines[i + 1]!).map((c) => {
        const l = c.startsWith(':')
        const r = c.endsWith(':')
        return l && r ? 'center' : r ? 'right' : l ? 'left' : null
      })
      i += 2
      const rows: Inline[][][] = []
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes('|')) {
        const cells = splitRow(lines[i]!)
        rows.push(head.map((_, k) => parseInline(cells[k] ?? '')))
        i++
      }
      out.push({ t: 'table', align: head.map((_, k) => align[k] ?? null), head: head.map((c) => parseInline(c)), rows })
      continue
    }

    const item = LIST_ITEM.exec(line)
    if (item) {
      i = parseList(lines, i, out)
      continue
    }

    // 段落。行の折り返しは、そのまま改行にする（チャットでは、書いた人が改行した位置で折る）
    const para: string[] = [line.trim()]
    i++
    while (i < lines.length && !isBlank(lines[i]!) && !startsBlock(lines, i)) {
      para.push(lines[i]!.trim())
      i++
    }
    out.push({ t: 'para', children: joinLines(para) })
  }
  return out
}

/** 箇条書きを読む。読み終えた次の行の位置を返す */
function parseList(lines: string[], from: number, out: Block[]): number {
  const first = LIST_ITEM.exec(lines[from]!)!
  const base = first[1]!.length
  const ordered = /\d/.test(first[2]!)
  const kind = (m: RegExpExecArray): string => (/\d/.test(m[2]!) ? m[2]!.slice(-1) : m[2]!)
  const firstKind = kind(first)
  const items: Block[][] = []
  let i = from
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i]!)
    if (!m || m[1]!.length !== base || kind(m) !== firstKind) break
    // 中身の字下げ（記号のあとの文字の位置）。続きの行と入れ子は、これより深く字下げされている
    const content = base + m[2]!.length + 1
    const body: string[] = [m[3] ?? '']
    i++
    let blankRun = 0
    while (i < lines.length) {
      const l = lines[i]!
      if (isBlank(l)) {
        blankRun++
        body.push('')
        i++
        continue
      }
      const indent = l.length - l.trimStart().length
      if (indent > base) {
        body.push(l.slice(Math.min(indent, content)))
      } else if (blankRun === 0 && !startsBlock(lines, i)) {
        body.push(l.trim()) // 字下げしていない続きの行
      } else break
      blankRun = 0
      i++
    }
    // 末尾の空行は、項目の外のもの
    while (body.length && isBlank(body[body.length - 1]!)) {
      body.pop()
      i--
    }
    while (i < lines.length && isBlank(lines[i]!)) i++
    items.push(parseBlocks(body))
  }
  out.push({ t: 'list', ordered, start: ordered ? parseInt(first[2]!, 10) : 1, items })
  return i
}

function joinLines(lines: string[]): Inline[] {
  const out: Inline[] = []
  lines.forEach((l, k) => {
    if (k > 0) out.push({ t: 'br' })
    out.push(...parseInline(l))
  })
  return out
}

// ---- インライン ----

const ACCENT = /\{\{(key|warn|ok|note)\|([^{}\n]+?)\}\}/y

/** s の at の位置から始まる目印の全体（無ければ null） */
function accentAt(s: string, at: number): string | null {
  ACCENT.lastIndex = at
  return ACCENT.exec(s)?.[0] ?? null
}
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/y
const BARE_URL = /https?:\/\/[^\s<>"'`、。「」（）]+/y
const ESCAPABLE = /[!-/:-@[-`{-~]/

export function safeHref(href: string): string | null {
  const h = href.trim()
  return /^https?:\/\//i.test(h) ? h : null
}

/** 閉じの区切りを探す。インラインコードの中は飛ばす */
function findClose(s: string, delim: string, from: number): number {
  for (let j = from; j < s.length; j++) {
    const c = s[j]!
    if (c === '\\') {
      j++
      continue
    }
    if (c === '`') {
      const run = /^`+/.exec(s.slice(j))![0]
      const end = s.indexOf(run, j + run.length)
      if (end >= 0) {
        j = end + run.length - 1
        continue
      }
    }
    if (s.startsWith(delim, j)) {
      // 1 文字の区切り（* や _）は、2 文字の区切り（** や __）の一部では閉じない
      if (delim.length === 1 && (s[j + 1] === delim || s[j - 1] === delim)) continue
      return j
    }
  }
  return -1
}

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9]/.test(c)

export function parseInline(s: string): Inline[] {
  const out: Inline[] = []
  let buf = ''
  const flush = (): void => {
    if (buf) out.push({ t: 'text', text: buf })
    buf = ''
  }
  const push = (node: Inline): void => {
    flush()
    out.push(node)
  }

  let i = 0
  while (i < s.length) {
    const c = s[i]!

    if (c === '\\' && i + 1 < s.length && ESCAPABLE.test(s[i + 1]!)) {
      buf += s[i + 1]
      i += 2
      continue
    }

    if (c === '`') {
      const run = /^`+/.exec(s.slice(i))![0]
      const end = s.indexOf(run, i + run.length)
      if (end >= 0 && s[end + run.length] !== '`') {
        let code = s.slice(i + run.length, end)
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ')) code = code.slice(1, -1)
        push({ t: 'code', text: code })
        i = end + run.length
      } else {
        buf += run
        i += run.length
      }
      continue
    }

    if (c === '{') {
      ACCENT.lastIndex = i
      const m = ACCENT.exec(s)
      if (m) {
        push({ t: 'accent', tag: m[1] as AccentTag, children: parseInline(m[2]!) })
        i += m[0].length
        continue
      }
    }

    if (c === '[') {
      const link = readLink(s, i)
      if (link) {
        flush()
        out.push(...link.nodes)
        i = link.end
        continue
      }
    }

    if (c === '<') {
      AUTOLINK.lastIndex = i
      const m = AUTOLINK.exec(s)
      if (m) {
        push({ t: 'link', href: m[1]!, children: [{ t: 'text', text: m[1]! }] })
        i += m[0].length
        continue
      }
    }

    if (c === 'h' && !isWordChar(s[i - 1])) {
      BARE_URL.lastIndex = i
      const m = BARE_URL.exec(s)
      if (m) {
        // 文末の句読点や閉じ括弧は URL に含めない
        const url = m[0].replace(/[.,;:!?)\]}]+$/, '')
        push({ t: 'link', href: url, children: [{ t: 'text', text: url }] })
        i += url.length
        continue
      }
    }

    const two = s.slice(i, i + 2)
    if (two === '**' || two === '__' || two === '~~') {
      const end = findClose(s, two, i + 2)
      const inner = end >= 0 ? s.slice(i + 2, end) : ''
      const okEdge = inner.trim() !== '' && !/^\s/.test(inner) && !/\s$/.test(inner)
      const okUnderscore = two !== '__' || (!isWordChar(s[i - 1]) && !isWordChar(s[end + 2]))
      if (end >= 0 && okEdge && okUnderscore) {
        push({ t: two === '~~' ? 'del' : 'strong', children: parseInline(inner) })
        i = end + 2
        continue
      }
      buf += two
      i += 2
      continue
    }

    if (c === '*' || c === '_') {
      const end = findClose(s, c, i + 1)
      const inner = end >= 0 ? s.slice(i + 1, end) : ''
      const okEdge = inner.trim() !== '' && !/^\s/.test(inner) && !/\s$/.test(inner)
      // snake_case の _ は斜体にしない
      const okUnderscore = c !== '_' || (!isWordChar(s[i - 1]) && !isWordChar(s[end + 1]))
      if (end >= 0 && okEdge && okUnderscore) {
        push({ t: 'em', children: parseInline(inner) })
        i = end + 1
        continue
      }
    }

    buf += c
    i++
  }
  flush()
  return out
}

/** [文字](URL) を読む。URL が http・https でなければ、リンクにせず文字として残す */
function readLink(s: string, from: number): { nodes: Inline[]; end: number } | null {
  let depth = 0
  let j = from
  for (; j < s.length; j++) {
    const c = s[j]!
    if (c === '\\') {
      j++
      continue
    }
    if (c === '[') depth++
    else if (c === ']') {
      depth--
      if (depth === 0) break
    }
  }
  if (j >= s.length || s[j + 1] !== '(') return null
  const close = s.indexOf(')', j + 2)
  if (close < 0) return null
  const target = s.slice(j + 2, close).trim()
  const href = target.split(/\s+/)[0]!.replace(/^<|>$/g, '')
  const label = parseInline(s.slice(from + 1, j))
  const safe = safeHref(href)
  return { nodes: safe ? [{ t: 'link', href: safe, children: label }] : label, end: close + 1 }
}
